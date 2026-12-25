// Invites opened by someone whose email already has an account: accepted signed in as that
// account and no other, used up only when they give access, never lowering a role.
import { describe, expect, it } from "vitest";
import type {
  CreateInviteResponse,
  InviteInfoResponse,
  MembersResponse,
  TeamDTO,
  TeamMembersResponse,
} from "../../src/shared/api";
import { api, createShow, loginAdmin, newUser, post, sessionCookie } from "./helpers";

const PASSWORD = "long-enough-pw";
let seq = 0;
const freshEmail = () => `inv${Date.now().toString(36)}${seq++}@test.local`;

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  const text = await r.text();
  expect(r.status, text).toBe(status);
  return JSON.parse(text) as T;
}

/** An invite's token. */
async function invite(cookie: string, body: object): Promise<string> {
  const made = await json<CreateInviteResponse>(post("/api/invites", body, cookie));
  return made.path.split("/").at(-1) as string;
}
const accept = (token: string, cookie?: string, body: object = {}) =>
  post(`/api/invites/${token}/accept`, body, cookie);
const info = (token: string) => api(`/api/invites/${token}`);
const signUp = (token: string) => accept(token, undefined, { name: "Joiner", password: PASSWORD });

async function member(showId: string, cookie: string, email: string) {
  const path = `/api/shows/${showId}/members`;
  const { members } = await json<MembersResponse>(api(path, { cookie }));
  return members.find((m) => m.email === email);
}

describe("accepting an invite with an existing account", () => {
  it("two invites before signing up: the second is accepted signed in, not lost", async () => {
    const admin = await loginAdmin();
    const owner = await newUser(admin, "Inv Owner");
    const a = await createShow(owner.cookie, "Inv A");
    const b = await createShow(owner.cookie, "Inv B");
    const email = freshEmail();
    const first = await invite(owner.cookie, { email, showId: a.id, role: "viewer" });
    const second = await invite(owner.cookie, { email, showId: b.id, role: "commenter" });
    expect(await json<InviteInfoResponse>(info(second))).not.toHaveProperty("hasAccount");

    const joined = await signUp(first);
    expect(joined.status).toBe(201);
    const cookie = sessionCookie(joined);

    // Signed out, or with a new password: told to sign in, and the invite is still good.
    const refused = await signUp(second);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Sign in");
    // Another account can't take it.
    const other = await newUser(admin, "Inv Other");
    expect((await accept(second, other.cookie)).status).toBe(403);
    expect((await api(`/api/shows/${b.id}`, { cookie: other.cookie })).status).toBe(404);
    expect(await json<InviteInfoResponse>(info(second))).toMatchObject({
      email,
      hasAccount: true,
      showName: "Inv B",
    });

    expect((await accept(second, cookie)).status).toBe(200);
    expect(await member(b.id, owner.cookie, email)).toMatchObject({
      role: "commenter",
      invitedBy: { id: owner.id },
    });
    // Once only.
    expect((await info(second)).status).toBe(404);
    expect((await accept(second, cookie)).status).toBe(404);
  });

  it("raises a role only when the inviter may change it, and never lowers one", async () => {
    const admin = await loginAdmin();
    const owner = await newUser(admin, "Raise Owner");
    const editor = await newUser(admin, "Raise Editor");
    const me = await newUser(admin, "Raise Me");
    const show = await createShow(owner.cookie, "Raise");
    const add = (email: string, role: string) =>
      post(`/api/shows/${show.id}/members`, { email, role }, owner.cookie);
    expect((await add(editor.email, "editor")).status).toBe(201);
    expect((await add(me.email, "viewer")).status).toBe(201);
    const target = { email: me.email, showId: show.id };
    const role = async () => (await member(show.id, owner.cookie, me.email))?.role;

    // The editor didn't add me, so can't change my role this way either.
    const theirs = await invite(editor.cookie, { ...target, role: "editor" });
    expect((await accept(theirs, me.cookie)).status).toBe(409);
    expect(await role()).toBe("viewer");
    expect((await info(theirs)).status).toBe(200);

    const raise = await invite(owner.cookie, { ...target, role: "editor" });
    const lower = await invite(owner.cookie, { ...target, role: "viewer" });
    expect((await accept(raise, me.cookie)).status).toBe(200);
    expect(await role()).toBe("editor");
    expect((await accept(lower, me.cookie)).status).toBe(200);
    expect(await role()).toBe("editor");
  });

  it("the inviter's rights are checked again, and the show's owner stays the owner", async () => {
    const admin = await loginAdmin();
    const owner = await newUser(admin, "Again Owner");
    const editor = await newUser(admin, "Again Editor");
    const me = await newUser(admin, "Again Me");
    const show = await createShow(owner.cookie, "Again");
    await post(
      `/api/shows/${show.id}/members`,
      { email: editor.email, role: "editor" },
      owner.cookie,
    );
    const token = await invite(editor.cookie, { email: me.email, showId: show.id, role: "viewer" });
    const toOwner = await invite(admin, { email: owner.email, showId: show.id, role: "viewer" });
    const policy = { method: "PATCH", cookie: owner.cookie, body: '{"invitePolicy":"owner"}' };
    expect((await api(`/api/shows/${show.id}`, policy)).status).toBe(200);
    expect((await accept(token, me.cookie)).status).toBe(404);
    expect(await member(show.id, owner.cookie, me.email)).toBeUndefined();

    expect((await accept(toOwner, owner.cookie)).status).toBe(200);
    expect((await member(show.id, owner.cookie, owner.email))?.role).toBe("owner");
  });

  it("someone removed can't rejoin with an open invite sent to them", async () => {
    const admin = await loginAdmin();
    const owner = await newUser(admin, "Gone Owner");
    const me = await newUser(admin, "Gone Me");
    const other = await newUser(admin, "Gone Other");
    const show = await createShow(owner.cookie, "Gone");
    const { team } = await json<{ team: TeamDTO }>(
      post("/api/teams", { name: "Gone" }, owner.cookie),
      201,
    );
    for (const [path, target] of [
      [`/api/shows/${show.id}/members`, { showId: show.id, role: "viewer" }],
      [`/api/teams/${team.id}/members`, { teamId: team.id, teamRole: "viewer" }],
    ] as const) {
      expect((await post(path, { email: me.email, role: "viewer" }, owner.cookie)).status).toBe(
        201,
      );
      const mine = await invite(owner.cookie, { ...target, email: me.email });
      const theirs = await invite(owner.cookie, { ...target, email: other.email });
      const removed = await api(`${path}/${me.id}`, { method: "DELETE", cookie: owner.cookie });
      expect(removed.status).toBe(200);
      expect((await accept(mine, me.cookie)).status).toBe(404);
      // Other people's stay; a new one lets them back in.
      expect((await info(theirs)).status).toBe(200);
      const again = await invite(owner.cookie, { ...target, email: me.email });
      expect((await accept(again, me.cookie)).status).toBe(200);
    }
  });

  it("team invites too; a plain sign-up invite gives an account nothing, so stays", async () => {
    const admin = await loginAdmin();
    const owner = await newUser(admin, "Team Owner");
    const me = await newUser(admin, "Team Me");
    const { team } = await json<{ team: TeamDTO }>(
      post("/api/teams", { name: "Inv crew" }, owner.cookie),
      201,
    );
    const token = await invite(owner.cookie, {
      email: me.email,
      teamId: team.id,
      teamRole: "commenter",
    });
    expect((await accept(token)).status).toBe(409);
    expect((await accept(token, me.cookie)).status).toBe(200);
    const list = await json<TeamMembersResponse>(
      api(`/api/teams/${team.id}/members`, { cookie: owner.cookie }),
    );
    expect(list.members.find((m) => m.userId === me.id)?.role).toBe("commenter");

    const plain = await invite(admin, { email: me.email });
    expect((await accept(plain, me.cookie)).status).toBe(409);
    expect((await info(plain)).status).toBe(200);
  });

  it("two people opening one link at once make one account", async () => {
    const admin = await loginAdmin();
    const token = await invite(admin, { email: freshEmail() });
    const statuses = (await Promise.all([signUp(token), signUp(token)])).map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
  });
});
