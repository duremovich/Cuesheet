// Invite-only sign-up. An invite is a one-time link for an email that sets up an account
// and joins a show (`show_id` + `role`) or a team (`team_id` + `team_role`), or neither (an
// admin's plain sign-up). Who may invite where follows decision 4 (src/worker/access.ts):
// admins anyone anywhere; otherwise whoever may add people to that show or team, up to
// their own role. `POST /invites` answers the same 200 whether or not the email has an
// account (no account oracle; the invite's own page tells whoever holds the link). An email
// that has an account by the time the invite is opened accepts it signed in as that account
// (`joinExisting`); an invite is only used up when it gives access. The
// one-step "add people" routes (POST /shows/:id/people, /teams/:id/people) use the
// helpers below and email the invite when email is configured (src/worker/email.ts).
//
// Invites are revoked (`revoked_at`), never deleted, by their inviter, the show's owner or
// the team's owner/admins; a reissue revokes the old row and makes a new one (the id is
// the token's hash, so a new token is a new row). An invite never outlives its inviter's
// rights: reissuing it (as its inviter) and accepting it re-check that the inviter could
// still make it (`inviterMayGrant`). Leaving or being removed from a show or team ends the
// invites you made into it (removed: also those sent to you; and into the team's shows you can no longer open); a show
// leaving a team ends those of whoever lost access; a show transfer ends the old owner's.
// Non-admins may create 30 invites an hour, 100 a day (`inviteLimits`). Bad tokens are
// rate-limited per IP (auth/rate-limit.ts).
import { and, desc, eq, exists, gt, inArray, isNull, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Context } from "hono";
import { Hono } from "hono";
import {
  type CreateInviteResponse,
  GRANTABLE_ROLES,
  GRANTABLE_TEAM_ROLES,
  type InviteInfoResponse,
  type MeResponse,
  MIN_PASSWORD_LENGTH,
  type PendingInviteDTO,
  type ReissueInviteResponse,
  type Role,
  type TeamRole,
} from "../../shared/api";
import {
  canGrant,
  canInviteToShow,
  canInviteToTeam,
  canManageShowMember,
  canManageTeamMember,
  isTeamManager,
  outranks,
  refreshAccess,
  showAccess,
  teamRoleOf,
  teamShowIds,
} from "../access";
import { randomToken, sha256Hex } from "../auth/bytes";
import { serializeSessionCookie } from "../auth/cookie";
import { rememberDevice } from "../auth/device";
import { requireAuth, sessionOf } from "../auth/middleware";
import { hashPassword } from "../auth/password";
import { clientIp, inviteLimits, recordFailure, retryAfter, tooMany } from "../auth/rate-limit";
import { cleanName, createSession, isPlausibleEmail, normalizeEmail } from "../auth/session";
import { type D1Db, schema } from "../db/d1/client";
import { appOrigin, inviteEmail, sendEmail } from "../email";
import type { AppEnv } from "../types";
import { isHttps, readJsonObject, str } from "./util";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Expired invites stay in the pending lists (to reissue) this long. */
const LISTED_AFTER_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
const BAD_INVITE = "This invite link is invalid or has been used";
const HAS_ACCOUNT = "That email already has an account. Sign in to accept this invite.";

const inv = schema.invites;

/** A sign-up invite that can still be accepted. */
function openInvite(id: string) {
  return and(
    eq(inv.id, id),
    eq(inv.kind, "signup"),
    isNull(inv.acceptedAt),
    isNull(inv.revokedAt),
    gt(inv.expiresAt, Date.now()),
  );
}

/** A sign-up invite still pending (not accepted, not revoked), expired or not. */
function pendingInvite(id: string) {
  return and(eq(inv.id, id), eq(inv.kind, "signup"), isNull(inv.acceptedAt), isNull(inv.revokedAt));
}

export type InviteRole = "editor" | "commenter" | "viewer";

export function isInviteRole(r: unknown): r is InviteRole {
  return typeof r === "string" && (GRANTABLE_ROLES as readonly string[]).includes(r);
}

export function isTeamInviteRole(r: unknown): r is TeamRole {
  return typeof r === "string" && (GRANTABLE_TEAM_ROLES as readonly string[]).includes(r);
}

export interface NewInvite {
  email: string;
  invitedBy: string;
  show?: { id: string; role: InviteRole };
  team?: { id: string; role: TeamRole };
}

export interface MadeInvite {
  id: string;
  path: string;
  expiresAt: number;
}

/** Insert a sign-up invite; the token only exists in the returned path. */
export async function createInvite(db: D1Db, invite: NewInvite): Promise<MadeInvite> {
  const token = randomToken();
  const id = await sha256Hex(token);
  const expiresAt = Date.now() + INVITE_TTL_MS;
  await db.insert(inv).values({
    id,
    email: invite.email,
    invitedBy: invite.invitedBy,
    expiresAt,
    kind: "signup",
    showId: invite.show?.id ?? null,
    role: invite.show?.role ?? null,
    teamId: invite.team?.id ?? null,
    teamRole: invite.team?.role ?? null,
  });
  return { id, path: `/invite/${token}`, expiresAt };
}

/**
 * Non-admins: 429 when over the per-inviter limit, else null. Call `countInvite` after
 * each invite made.
 */
export async function inviteLimited<E extends AppEnv>(c: Context<E>): Promise<Response | null> {
  if (c.var.user.isAdmin) return null;
  const wait = await retryAfter(c.env.DB, [inviteLimits(c.var.user.id)], Date.now());
  return wait > 0 ? tooMany(c, wait, "invites") : null;
}

export async function countInvite<E extends AppEnv>(c: Context<E>): Promise<void> {
  if (c.var.user.isAdmin) return;
  await recordFailure(c.env.DB, [inviteLimits(c.var.user.id)], Date.now());
}

/** Email an invite (when email is configured); true when it went out. */
export async function emailInvite<E extends AppEnv>(
  c: Context<E>,
  to: string,
  target: { kind: "show" | "team"; name: string; role: string },
  made: MadeInvite,
): Promise<boolean> {
  return sendEmail(
    c.env,
    inviteEmail({
      to,
      inviterName: c.var.user.name,
      inviterEmail: c.var.user.email,
      inviteId: made.id,
      targetName: target.name,
      targetKind: target.kind,
      role: target.role,
      link: `${appOrigin(c.env, c.req.url)}${made.path}`,
      expiresAt: made.expiresAt,
    }),
  );
}

/**
 * End (revoke) the open invites `userId` made into a show or a team. `removed`: someone took
 * them out of it, so the ones sent to them end too (they could rejoin with one).
 */
export async function endInvites(
  db: D1Db,
  target: { showId: string } | { teamId: string },
  userId: string,
  opts: { removed?: boolean } = {},
): Promise<void> {
  const made = eq(inv.invitedBy, userId);
  const { users } = schema;
  const theirs = db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  await db
    .update(inv)
    .set({ revokedAt: Date.now() })
    .where(
      and(
        "showId" in target ? eq(inv.showId, target.showId) : eq(inv.teamId, target.teamId),
        opts.removed ? or(made, inArray(inv.email, theirs)) : made,
        eq(inv.kind, "signup"),
        isNull(inv.acceptedAt),
        isNull(inv.revokedAt),
      ),
    );
}

const inviter = alias(schema.users, "inviter");

/**
 * The pending invites into a show or team (PendingInviteDTO), newest first: all of them,
 * or (`invitedBy`) one person's. Expired ones for 30 days after expiry.
 */
export async function pendingInvites(
  db: D1Db,
  target: { showId: string } | { teamId: string },
  invitedBy?: string,
): Promise<PendingInviteDTO[]> {
  const now = Date.now();
  const rows = await db
    .select({
      id: inv.id,
      email: inv.email,
      role: inv.role,
      teamRole: inv.teamRole,
      createdAt: inv.createdAt,
      expiresAt: inv.expiresAt,
      inviterId: inviter.id,
      inviterName: inviter.name,
    })
    .from(inv)
    .leftJoin(inviter, eq(inviter.id, inv.invitedBy))
    .where(
      and(
        "showId" in target ? eq(inv.showId, target.showId) : eq(inv.teamId, target.teamId),
        eq(inv.kind, "signup"),
        isNull(inv.acceptedAt),
        isNull(inv.revokedAt),
        gt(inv.expiresAt, now - LISTED_AFTER_EXPIRY_MS),
        invitedBy ? eq(inv.invitedBy, invitedBy) : undefined,
      ),
    )
    .orderBy(desc(inv.createdAt));
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    role: ("showId" in target ? r.role : r.teamRole) ?? "editor",
    invitedBy: r.inviterId ? { id: r.inviterId, name: r.inviterName ?? "" } : null,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    expired: r.expiresAt <= now,
  }));
}

type InviteRow = typeof inv.$inferSelect;

/**
 * Whether the caller may revoke or reissue an invite. The show's owner, and for a team
 * invite the team's owner/admins, always may. A team show's team owner/admins may revoke
 * every invite into it but reissue only what they could invite themselves. Its inviter may always revoke it, but reissue it only while
 * they could still make it (`inviterMayGrant`: same target, same role). `hidden` when the
 * caller can't see the show or team at all (404).
 */
async function inviteControl<E extends AppEnv>(
  c: Context<E>,
  invite: InviteRow,
  action: "revoke" | "reissue",
): Promise<"allowed" | "forbidden" | "hidden"> {
  const me = c.var.user.id;
  const mine = invite.invitedBy === me;
  const asInviter = async () =>
    action === "revoke" || (await inviterMayGrant(c.var.db, invite, c.var.user.isAdmin));
  if (invite.showId) {
    const access = await showAccess(c.var.db, invite.showId, me);
    const role = access?.role;
    if (role === "owner") return "allowed";
    // The show's team owner/admins may revoke any invite into it, but reissue (which hands
    // them the link) only one they could make themselves: never under an owner-only policy.
    if (access && isTeamManager(access.teamRole)) {
      if (action === "revoke") return "allowed";
      if (
        role &&
        canInviteToShow(role, access.show.invitePolicy) &&
        canGrant(role, invite.role ?? "editor")
      ) {
        return "allowed";
      }
    }
    if (mine && (await asInviter())) return "allowed";
    return role ? "forbidden" : "hidden";
  }
  if (invite.teamId) {
    const role = await teamRoleOf(c.var.db, invite.teamId, me);
    if (isTeamManager(role)) return "allowed";
    if (mine && (await asInviter())) return "allowed";
    return role ? "forbidden" : "hidden";
  }
  // A plain sign-up (admins only).
  if (mine && (await asInviter())) return "allowed";
  return mine ? "forbidden" : "hidden";
}

/** The pending invite named in the path, if the caller may do `action` to it; else the error. */
async function managedInvite<E extends AppEnv>(
  c: Context<E>,
  action: "revoke" | "reissue",
): Promise<InviteRow | Response> {
  const invite = await c.var.db
    .select()
    .from(inv)
    .where(pendingInvite(c.req.param("id") ?? ""))
    .get();
  const control = invite ? await inviteControl(c, invite, action) : "hidden";
  if (!invite || control === "hidden") return c.json({ error: "Invite not found" }, 404);
  if (control === "forbidden") {
    return c.json(
      {
        error:
          action === "revoke"
            ? "Only whoever sent it or a manager can do that"
            : "Only a manager, or whoever sent it while they may still invite, can do that",
      },
      403,
    );
  }
  return invite;
}

/** The show or team an invite joins (for its email); null for none or gone. */
async function targetOf(db: D1Db, invite: InviteRow) {
  if (invite.showId) {
    const show = await db
      .select({ name: schema.shows.name })
      .from(schema.shows)
      .where(eq(schema.shows.id, invite.showId))
      .get();
    return show ? { kind: "show" as const, name: show.name, role: invite.role ?? "editor" } : null;
  }
  if (invite.teamId) {
    const team = await db
      .select({ name: schema.teams.name })
      .from(schema.teams)
      .where(eq(schema.teams.id, invite.teamId))
      .get();
    return team
      ? { kind: "team" as const, name: team.name, role: invite.teamRole ?? "editor" }
      : null;
  }
  return null;
}

/** May (non-admin) `userId` invite into this show / team with this role (decision 4)? */
async function mayInvite(
  db: D1Db,
  userId: string,
  target: { showId: string; role: InviteRole } | { teamId: string; role: TeamRole },
): Promise<boolean> {
  if ("showId" in target) {
    const access = await showAccess(db, target.showId, userId);
    return (
      !!access?.role &&
      canInviteToShow(access.role, access.show.invitePolicy) &&
      canGrant(access.role, target.role)
    );
  }
  const row = await db
    .select({ role: schema.teamMemberships.role, policy: schema.teams.invitePolicy })
    .from(schema.teamMemberships)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.teamMemberships.teamId))
    .where(
      and(
        eq(schema.teamMemberships.teamId, target.teamId),
        eq(schema.teamMemberships.userId, userId),
      ),
    )
    .get();
  return !!row && canInviteToTeam(row.role, row.policy) && canGrant(row.role, target.role);
}

/**
 * Could the invite's inviter still make it now (same target, same role)? Admins always;
 * a plain sign-up (no target) only an admin. Checked on reissue (by the inviter) and on
 * accept, so an invite never outlives its inviter's rights (a demotion, a removal, the
 * invite policy switched to owner). `inviterIsAdmin`: when the caller already knows.
 */
export async function inviterMayGrant(
  db: D1Db,
  invite: Pick<InviteRow, "invitedBy" | "showId" | "role" | "teamId" | "teamRole">,
  inviterIsAdmin?: boolean,
): Promise<boolean> {
  const admin =
    inviterIsAdmin ??
    (
      await db
        .select({ isAdmin: schema.users.isAdmin })
        .from(schema.users)
        .where(eq(schema.users.id, invite.invitedBy))
        .get()
    )?.isAdmin ??
    false;
  if (admin) return true;
  if (invite.showId) {
    return mayInvite(db, invite.invitedBy, {
      showId: invite.showId,
      role: invite.role ?? "editor",
    });
  }
  if (invite.teamId) {
    const role = invite.teamRole && invite.teamRole !== "owner" ? invite.teamRole : "editor";
    return mayInvite(db, invite.invitedBy, { teamId: invite.teamId, role });
  }
  return false;
}

async function accountOf(db: D1Db, email: string) {
  const row = await db
    .select({ id: schema.users.id, email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.email, normalizeEmail(email)))
    .get();
  return row ?? null;
}

/** Where an invite leads and as what (null: a plain sign-up). Never `owner`. */
function joinTarget(invite: InviteRow) {
  if (invite.showId) {
    const table = schema.memberships;
    return { table, on: table.showId, id: invite.showId, role: invite.role ?? "editor" } as const;
  }
  if (!invite.teamId) return null;
  const table = schema.teamMemberships;
  const role: TeamRole =
    invite.teamRole && invite.teamRole !== "owner" ? invite.teamRole : "editor";
  return { table, on: table.teamId, id: invite.teamId, role } as const;
}

/**
 * Statement adding `userId` to the invite's show or team, with the inviter as `invited_by`
 * (so they manage the new member): only while the invite is open, and the show or team and
 * the account exist. Run it in one batch with the claim, before it.
 */
function joinStatement(
  db: D1Db,
  invite: InviteRow,
  target: NonNullable<ReturnType<typeof joinTarget>>,
  userId: string,
) {
  const { users, shows, teams, memberships, teamMemberships } = schema;
  const user = eq(users.id, userId);
  const createdAt = sql<number>`${Date.now()}`;
  // Every column, in the table's order (drizzle's insert … select needs both).
  return target.table === memberships
    ? db
        .insert(memberships)
        .select(
          db
            .select({
              showId: shows.id,
              userId: users.id,
              role: sql<Role>`${target.role}`.as("role"),
              createdAt: createdAt.as("created_at"),
              invitedBy: inv.invitedBy,
            })
            .from(inv)
            .innerJoin(shows, eq(shows.id, inv.showId))
            .innerJoin(users, user)
            .where(openInvite(invite.id)),
        )
        .onConflictDoNothing()
    : db
        .insert(teamMemberships)
        .select(
          db
            .select({
              teamId: teams.id,
              userId: users.id,
              role: sql<TeamRole>`${target.role}`.as("role"),
              invitedBy: inv.invitedBy,
              createdAt: createdAt.as("created_at"),
            })
            .from(inv)
            .innerJoin(teams, eq(teams.id, inv.teamId))
            .innerJoin(users, user)
            .where(openInvite(invite.id)),
        )
        .onConflictDoNothing();
}

/**
 * The signed-in owner of the invited email accepts: they join with the invite's role. Someone
 * already there keeps a role at least as high; a lower one is raised only when the inviter
 * may change this member today (as in the Members list), else 409. The membership and the
 * claim are one batch, so the invite is used up exactly when it gives access.
 */
async function joinExisting(
  c: Context<AppEnv>,
  invite: InviteRow,
  userId: string,
): Promise<Response | null> {
  const db = c.var.db;
  const target = joinTarget(invite);
  if (!target) return c.json({ error: "You already have an account" }, 409);
  const { table } = target;
  const mine = and(eq(target.on, target.id), eq(table.userId, userId));
  const current = await db
    .select({ role: table.role, invitedBy: table.invitedBy })
    .from(table)
    .where(mine)
    .get();
  const raise = !!current && outranks(target.role, current.role);
  if (current && raise && !(await inviterMayManage(db, invite, current))) {
    return c.json(
      { error: "You're already a member. Ask someone who manages members to change your role." },
      409,
    );
  }
  const role = current && !raise ? current.role : target.role;
  const open = exists(db.select({ id: inv.id }).from(inv).where(openInvite(invite.id)));
  const join = !current
    ? joinStatement(db, invite, target, userId)
    : db
        .update(table)
        .set({ role })
        .where(
          and(
            mine,
            sql`${table.role} = ${current.role}`,
            sql`${table.invitedBy} is ${current.invitedBy}`,
            open,
          ),
        );
  const [, claimed] = await db.batch([
    join,
    db
      .update(inv)
      .set({ acceptedAt: Date.now() })
      .where(
        and(
          openInvite(invite.id),
          exists(
            db
              .select({ userId: table.userId })
              .from(table)
              .where(and(mine, sql`${table.role} = ${role}`)),
          ),
        ),
      )
      .returning({ id: inv.id }),
  ]);
  // The show or team is gone, or the invite or the membership changed meanwhile.
  if (claimed.length === 0) return c.json({ error: BAD_INVITE }, 404);
  await refreshAccess(c.env, db, {
    showIds: invite.showId ? [invite.showId] : await teamShowIds(db, target.id),
    userIds: [userId],
  });
  return null;
}

/** May the invite's inviter change this member of its show or team now? Admins always. */
async function inviterMayManage(
  db: D1Db,
  invite: InviteRow,
  member: { role: Role | TeamRole; invitedBy: string | null },
): Promise<boolean> {
  const id = invite.invitedBy;
  const users = schema.users;
  const admin = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, id))
    .get();
  if (admin?.isAdmin) return member.role !== "owner";
  if (invite.showId) {
    const access = await showAccess(db, invite.showId, id);
    if (!access?.role) return false;
    const actor = { id, role: access.role, teamRole: access.teamRole };
    return canManageShowMember(actor, access.show.invitePolicy, member);
  }
  if (!invite.teamId) return false;
  const role = await teamRoleOf(db, invite.teamId, id);
  const team = await db
    .select({ policy: schema.teams.invitePolicy })
    .from(schema.teams)
    .where(eq(schema.teams.id, invite.teamId))
    .get();
  return !!role && !!team && canManageTeamMember({ id, role }, team.policy, member);
}

/**
 * End open invites into shows whose inviter can no longer open the show, in one UPDATE:
 * `{teamId, userId}` (they left or were removed from the team: their invites into its
 * shows) or `{showId}` (the show left its team: everyone's invites into it). Access is
 * the same as `showAccess`: a direct membership, or a membership of the show's team.
 */
export async function endInvitesWithoutAccess(
  db: D1Db,
  scope: { teamId: string; userId: string } | { showId: string },
): Promise<void> {
  const m = schema.memberships;
  const tm = schema.teamMemberships;
  const s = schema.shows;
  const hasDirect = db
    .select({ one: sql`1` })
    .from(m)
    .where(and(eq(m.showId, inv.showId), eq(m.userId, inv.invitedBy)));
  const hasTeam = db
    .select({ one: sql`1` })
    .from(s)
    .innerJoin(tm, eq(tm.teamId, s.teamId))
    .where(and(eq(s.id, inv.showId), eq(tm.userId, inv.invitedBy)));
  await db
    .update(inv)
    .set({ revokedAt: Date.now() })
    .where(
      and(
        "showId" in scope
          ? eq(inv.showId, scope.showId)
          : and(
              inArray(
                inv.showId,
                db.select({ id: s.id }).from(s).where(eq(s.teamId, scope.teamId)),
              ),
              eq(inv.invitedBy, scope.userId),
            ),
        eq(inv.kind, "signup"),
        isNull(inv.acceptedAt),
        isNull(inv.revokedAt),
        notExists(hasDirect),
        notExists(hasTeam),
      ),
    );
}

export const inviteRoutes = new Hono<AppEnv>()
  .post("/invites", requireAuth, async (c) => {
    const body = await readJsonObject(c);
    const email = normalizeEmail(str(body?.email));
    const showId = body?.showId ? str(body.showId) : null;
    const teamId = body?.teamId ? str(body.teamId) : null;
    if (showId && teamId) {
      return c.json({ error: "An invite joins a show or a team, not both" }, 400);
    }
    const role = body?.role ?? (showId ? "editor" : null);
    if (role !== null && !isInviteRole(role)) {
      return c.json({ error: `role must be one of ${GRANTABLE_ROLES.join(", ")}` }, 400);
    }
    const teamRole = teamId ? (body?.teamRole ?? "editor") : null;
    if (teamRole !== null && !isTeamInviteRole(teamRole)) {
      return c.json({ error: `teamRole must be one of ${GRANTABLE_TEAM_ROLES.join(", ")}` }, 400);
    }
    const show = showId && role ? { showId, role } : null;
    const team = teamId && teamRole ? { teamId, role: teamRole } : null;
    const db = c.var.db;
    if (!c.var.user.isAdmin) {
      const target = show ?? team;
      if (!target || !(await mayInvite(db, c.var.user.id, target))) {
        return c.json(
          { error: "Only admins, or people who may add people to that show or team, can invite" },
          403,
        );
      }
    } else if (show) {
      const row = await db
        .select({ id: schema.shows.id })
        .from(schema.shows)
        .where(eq(schema.shows.id, show.showId))
        .get();
      if (!row) return c.json({ error: "Show not found" }, 404);
    } else if (team) {
      const row = await db
        .select({ id: schema.teams.id })
        .from(schema.teams)
        .where(eq(schema.teams.id, team.teamId))
        .get();
      if (!row) return c.json({ error: "Team not found" }, 404);
    }
    if (!isPlausibleEmail(email)) return c.json({ error: "Enter a valid email address" }, 400);
    const limited = await inviteLimited(c);
    if (limited) return limited;
    // No "already has an account" answer (that would tell anyone who may invite which
    // emails have accounts): the invite is made either way; accepting it for an existing
    // account is refused then, to the invitee, who can simply sign in.
    const made = await createInvite(db, {
      email,
      invitedBy: c.var.user.id,
      ...(show ? { show: { id: show.showId, role: show.role } } : {}),
      ...(team ? { team: { id: team.teamId, role: team.role } } : {}),
    });
    await countInvite(c);
    return c.json(
      {
        id: made.id,
        email,
        path: made.path,
        expiresAt: made.expiresAt,
      } satisfies CreateInviteResponse,
      200,
    );
  })
  // Revoke (inviter, show owner, team owner/admins): the link stops working.
  .delete("/invites/:id", requireAuth, async (c) => {
    const invite = await managedInvite(c, "revoke");
    if (invite instanceof Response) return invite;
    const revoked = await c.var.db
      .update(inv)
      .set({ revokedAt: Date.now() })
      .where(pendingInvite(invite.id))
      .returning({ id: inv.id });
    if (revoked.length === 0) return c.json({ error: "Invite not found" }, 404);
    return c.json({ ok: true });
  })
  // A new link (and 7 days) for a pending invite, expired or not; the old link dies. The
  // invite keeps its inviter (and so who manages it) while they may still make it;
  // otherwise whoever reissues it (a manager) becomes its inviter, so it can be accepted.
  // Re-sends the email.
  .post("/invites/:id/reissue", requireAuth, async (c) => {
    const invite = await managedInvite(c, "reissue");
    if (invite instanceof Response) return invite;
    const limited = await inviteLimited(c);
    if (limited) return limited;
    const db = c.var.db;
    // The new invite must be acceptable: it keeps its inviter while they could still make
    // it, else the reissuer becomes its inviter, which they must be able to be (a team
    // admin can't take over an invite under the show's owner-only policy).
    const keepInviter = await inviterMayGrant(db, invite);
    if (
      !keepInviter &&
      !(await inviterMayGrant(db, { ...invite, invitedBy: c.var.user.id }, c.var.user.isAdmin))
    ) {
      return c.json(
        {
          error: "Whoever sent it can't invite there any more, and you can't either; ask the owner",
        },
        409,
      );
    }
    const revoked = await db
      .update(inv)
      .set({ revokedAt: Date.now() })
      .where(pendingInvite(invite.id))
      .returning({ id: inv.id });
    if (revoked.length === 0) return c.json({ error: "Invite not found" }, 404);
    const made = await createInvite(db, {
      email: invite.email,
      invitedBy: keepInviter ? invite.invitedBy : c.var.user.id,
      ...(invite.showId ? { show: { id: invite.showId, role: invite.role ?? "editor" } } : {}),
      ...(invite.teamId ? { team: { id: invite.teamId, role: invite.teamRole ?? "editor" } } : {}),
    });
    await countInvite(c);
    const target = await targetOf(db, invite);
    const emailed = target ? await emailInvite(c, invite.email, target, made) : false;
    return c.json({
      id: made.id,
      path: made.path,
      expiresAt: made.expiresAt,
      emailed,
    } satisfies ReissueInviteResponse);
  })
  .get("/invites/:token", async (c) => {
    const now = Date.now();
    const keys = [`invite:ip:${clientIp(c)}`];
    const wait = await retryAfter(c.env.DB, keys, now);
    if (wait > 0) return tooMany(c, wait);
    const invite = await c.var.db
      .select({
        email: inv.email,
        role: inv.role,
        showName: schema.shows.name,
        showId: inv.showId,
        invitedBy: inv.invitedBy,
        teamId: inv.teamId,
        teamRole: inv.teamRole,
        teamName: schema.teams.name,
      })
      .from(inv)
      .leftJoin(schema.shows, eq(schema.shows.id, inv.showId))
      .leftJoin(schema.teams, eq(schema.teams.id, inv.teamId))
      .where(openInvite(await sha256Hex(c.req.param("token"))))
      .get();
    if (!invite) {
      await recordFailure(c.env.DB, keys, now);
      return c.json({ error: BAD_INVITE }, 404);
    }
    // Its inviter can't make it any more: dead, but not the visitor's fault (no failure).
    if (!(await inviterMayGrant(c.var.db, invite))) return c.json({ error: BAD_INVITE }, 404);
    const account = await accountOf(c.var.db, invite.email);
    return c.json({
      email: invite.email,
      ...(account ? { hasAccount: true } : {}),
      showName: invite.showName,
      role: invite.showName ? (invite.role as Role | null) : null,
      // Team fields only on team invites (show invites keep their old shape).
      ...(invite.teamId
        ? { teamName: invite.teamName, teamRole: invite.teamName ? invite.teamRole : null }
        : {}),
    } satisfies InviteInfoResponse);
  })
  .post("/invites/:token/accept", async (c) => {
    const body = await readJsonObject(c);
    const now = Date.now();
    const keys = [`invite:ip:${clientIp(c)}`];
    const wait = await retryAfter(c.env.DB, keys, now);
    if (wait > 0) return tooMany(c, wait);
    const db = c.var.db;
    const inviteId = await sha256Hex(c.req.param("token"));
    const invite = await db.select().from(inv).where(openInvite(inviteId)).get();
    if (!invite) {
      await recordFailure(c.env.DB, keys, now);
      return c.json({ error: BAD_INVITE }, 404);
    }
    // An invite whose inviter can no longer make it (demoted, removed, the invite policy
    // switched to owner) is refused like a used one, but isn't counted as a bad token:
    // the invitee did nothing wrong. It stays pending, so a manager can reissue it.
    if (!(await inviterMayGrant(db, invite))) return c.json({ error: BAD_INVITE }, 404);

    // The email has an account (made since, or all along): only that account, signed in,
    // may accept. The link alone proves nothing about who holds it.
    const account = await accountOf(db, invite.email);
    if (account) {
      const session = await sessionOf(c);
      if (!session) return c.json({ error: HAS_ACCOUNT }, 409);
      if (session.user.id !== account.id) {
        return c.json(
          { error: `This invite is for ${account.email}. Sign in with that account.` },
          403,
        );
      }
      const refused = await joinExisting(c, invite, account.id);
      return refused ?? c.json({ user: session.user } satisfies MeResponse);
    }

    const name = cleanName(body?.name);
    const password = str(body?.password);
    if (!name) return c.json({ error: "Enter your name" }, 400);
    if (password.length < MIN_PASSWORD_LENGTH) {
      return c.json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` }, 400);
    }
    const user = { id: crypto.randomUUID(), email: normalizeEmail(invite.email), name };
    const passwordHash = await hashPassword(password);
    const users = schema.users;
    const target = joinTarget(invite);
    // The account, its membership and the claim in one batch, so a link works once and isn't
    // used up when someone else just took the email. An admin's invite into a show or team
    // gone since joins nothing.
    const created = db
      .insert(users)
      .select(
        db
          .select({
            id: sql<string>`${user.id}`.as("id"),
            email: sql<string>`${user.email}`.as("email"),
            name: sql<string>`${name}`.as("name"),
            passwordHash: sql<string>`${passwordHash}`.as("password_hash"),
            isAdmin: sql<boolean>`0`.as("is_admin"),
            createdAt: sql<number>`${now}`.as("created_at"),
            lastActiveAt: sql<null>`null`.as("last_active_at"),
          })
          .from(inv)
          .where(openInvite(inviteId)),
      )
      .onConflictDoNothing();
    const claim = db
      .update(inv)
      .set({ acceptedAt: now })
      .where(
        and(
          openInvite(inviteId),
          exists(db.select({ id: users.id }).from(users).where(eq(users.id, user.id))),
        ),
      )
      .returning({ id: inv.id });
    const claimed = target
      ? (await db.batch([created, joinStatement(db, invite, target, user.id), claim]))[2]
      : (await db.batch([created, claim]))[1];
    if (claimed.length === 0) {
      if (await accountOf(db, invite.email)) return c.json({ error: HAS_ACCOUNT }, 409);
      return c.json({ error: BAD_INVITE }, 404);
    }

    const token = await createSession(db, user.id);
    c.header("Set-Cookie", serializeSessionCookie(token, { secure: isHttps(c) }));
    await rememberDevice(c, user.id, token);
    return c.json({ user: { ...user, isAdmin: false } } satisfies MeResponse, 201);
  });
