// R24 hardening and deploy plumbing: login rate limiting (time moved by rewriting the
// events' timestamps), sliding sessions, sign out everywhere, password change, admin reset
// links, invites with a show and role, ownership transfer / leaving, health, the owner's
// JSON export, the weekly D1 backup, and security headers.
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { CreateResetLinkResponse } from "../../src/shared/account";
import type {
  CreateInviteResponse,
  MembersResponse,
  ShowResponse,
  ShowsResponse,
} from "../../src/shared/api";
import type { ServerMessage } from "../../src/shared/ws";
import { SESSION_TTL_MS } from "../../src/worker/auth/cookie";
import {
  loginLimits,
  rateLimitIp,
  recordFailure,
  retryAfter,
} from "../../src/worker/auth/rate-limit";
import { getDb, schema } from "../../src/worker/db/d1/client";
import { BACKUP_PREFIX, backupD1, type ShowExport } from "../../src/worker/routes/backup";
import { transferOwnership } from "../../src/worker/routes/shows";
import {
  contentSecurityPolicy,
  inlineScriptHashes,
  redactTokens,
  serveAsset,
} from "../../src/worker/security";
import {
  ADMIN,
  api,
  collect,
  createShow,
  isType,
  loginAdmin,
  newUser,
  post,
  sessionCookie,
  WS_HEADERS,
} from "./helpers";

const PASSWORD = "long-enough-pw";

function login(email: string, password: string, ip = "198.51.100.1") {
  return api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
    headers: { "CF-Connecting-IP": ip },
  });
}

async function openSocket(showId: string, cookie: string) {
  const res = await api(`/api/shows/${showId}/ws`, { cookie, headers: WS_HEADERS });
  expect(res.status).toBe(101);
  const s = collect(res.webSocket as WebSocket);
  await s.next(isType("hello"));
  return s;
}

/** Move a key's rate-limit events `ms` into the past. */
async function age(keyLike: string, ms: number) {
  await env.DB.prepare("UPDATE rate_limit_events SET at = at - ?1 WHERE key = ?2")
    .bind(ms, keyLike)
    .run();
}

describe("rate limiting", () => {
  it("slides: 10 a minute, 50 an hour, per key", async () => {
    const db = env.DB;
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < 10; i++) await recordFailure(db, ["k:a"], t0 + i * 1000);
    expect(await retryAfter(db, ["k:a"], t0 + 10_000)).toBe(50); // the first leaves at t0+60s
    expect(await retryAfter(db, ["k:b"], t0 + 10_000)).toBe(0);
    expect(await retryAfter(db, ["k:a"], t0 + 60_001)).toBe(0);
    // 50 an hour, spread so no minute holds 10.
    for (let i = 10; i < 50; i++) await recordFailure(db, ["k:a"], t0 + i * 61_000);
    const later = t0 + 50 * 61_000;
    expect(await retryAfter(db, ["k:a"], later)).toBeGreaterThan(0);
    expect(await retryAfter(db, ["k:a"], t0 + 3_600_001 + 10 * 61_000)).toBe(0);
  });

  it("locks an email from one IP after 10 failures (429 + Retry-After); other IPs still sign in", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Locked");
    const ipA = "198.51.100.10";
    for (let i = 0; i < 10; i++) {
      const res = await login(user.email, "wrong-password!", ipA);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Wrong email or password" });
    }
    const blocked = await login(user.email, PASSWORD, ipA);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(((await blocked.json()) as { error: string }).error).toMatch(/Too many attempts/);
    // The right password from another IP still works (no lockout from elsewhere).
    expect((await login(user.email, PASSWORD, "198.51.100.11")).status).toBe(200);
    // A minute later IP A has room again.
    await age(`login:emailip:${user.email}|${ipA}`, 61_000);
    expect((await login(user.email, PASSWORD, ipA)).status).toBe(200);
  });

  it("a burst of guesses sent at once can't slip past the limit", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Burst");
    const ip = "198.51.100.12";
    const statuses = await Promise.all(
      Array.from({ length: 25 }, () => login(user.email, "wrong-password!", ip)),
    ).then((all) => all.map((r) => r.status));
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
    // The same for guesses at the current password of an open session.
    const guess = () =>
      post(
        "/api/auth/password",
        { currentPassword: "wrong-password!", newPassword: "another-long-pw" },
        user.cookie,
      );
    const changes = await Promise.all(Array.from({ length: 25 }, guess));
    expect(changes.filter((r) => r.status === 400).length).toBeLessThanOrEqual(10);
  });

  it("successful sign-ins never count, not even toward the IP's limit", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Office");
    const ip = "198.51.100.13";
    for (let i = 0; i < 12; i++) expect((await login(user.email, PASSWORD, ip)).status).toBe(200);
    const left = await env.DB.prepare(
      "SELECT count(*) AS n FROM rate_limit_events WHERE key IN (?1, ?2)",
    )
      .bind(`login:ip:${ip}`, `login:email:${user.email}`)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("keys IPv6 by /64", () => {
    expect(rateLimitIp("2001:db8:0:12::1")).toBe("2001:db8:0:12::/64");
    expect(rateLimitIp("2001:DB8:0000:0012:abcd:1:2:3")).toBe("2001:db8:0:12::/64");
    expect(rateLimitIp("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIp("198.51.100.7")).toBe("198.51.100.7");
    expect(rateLimitIp("::ffff:198.51.100.7")).toBe("::ffff:198.51.100.7");
    expect(rateLimitIp("unknown")).toBe("unknown");
  });

  it("per email alone: 100 failures an hour (from anywhere) lock it", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Spread");
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      await recordFailure(env.DB, loginLimits(user.email, `203.0.113.${i % 250}`), now - i);
    }
    expect((await login(user.email, PASSWORD, "198.51.100.60")).status).toBe(429);
  });

  it("per IP alone: 50 failures an hour across emails lock the IP", async () => {
    const ip = "198.51.100.200";
    const now = Date.now();
    for (let i = 0; i < 50; i++) {
      await recordFailure(env.DB, loginLimits(`guess${i}@test.local`, ip), now - i);
    }
    expect((await login(ADMIN.email, ADMIN.password, ip)).status).toBe(429);
    expect((await login(ADMIN.email, ADMIN.password, "198.51.100.201")).status).toBe(200);
  });

  it("rate-limits bad invite tokens per IP", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.150" };
    for (let i = 0; i < 10; i++) {
      expect((await api(`/api/invites/bad-${i}`, { headers })).status).toBe(404);
    }
    expect((await api("/api/invites/bad-x", { headers })).status).toBe(429);
    const accept = await api("/api/invites/bad-y/accept", {
      method: "POST",
      body: JSON.stringify({ name: "X", password: PASSWORD }),
      headers,
    });
    expect(accept.status).toBe(429);
  });
});

describe("known devices", () => {
  /** The cs_device cookie a response sets, if any. */
  const deviceOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .find((h) => h.startsWith("cs_device="))
      ?.split(";")[0];
  const loginFrom = (email: string, password: string, ip: string, cookie?: string) =>
    api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
      headers: { "CF-Connecting-IP": ip },
      ...(cookie ? { cookie } : {}),
    });
  /** Someone runs the account's limit up from many addresses. */
  const attack = async (email: string) => {
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      await recordFailure(env.DB, loginLimits(email, `203.0.113.${i}`), now - i);
    }
  };
  const devices = async (userId: string) =>
    (
      await env.DB.prepare("SELECT id, expires_at FROM known_devices WHERE user_id = ?1")
        .bind(userId)
        .all<{ id: string; expires_at: number }>()
    ).results;

  it("the owner still signs in from a known browser while the account is locked; strangers don't", async () => {
    const user = await newUser(await loginAdmin(), "Known");
    const first = await loginFrom(user.email, PASSWORD, "192.0.2.1");
    const device = deviceOf(first) as string;
    const header = first.headers.getSetCookie().find((h) => h.startsWith("cs_device="));
    expect(header).toMatch(/Path=\/api; HttpOnly; SameSite=Lax; Max-Age=31536000/);
    // Signing out doesn't make the browser a stranger.
    const session = sessionCookie(first);
    const out = await post("/api/auth/logout", {}, `${session}; ${device}`);
    expect(deviceOf(out)).toBeUndefined();

    await attack(user.email);
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.2")).status).toBe(429);
    const made = `cs_device=${"x".repeat(43)}`;
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.2", made)).status).toBe(429);
    expect((await loginFrom(user.email, "wrong-password!", "192.0.2.3", device)).status).toBe(401);
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.3", device)).status).toBe(200);
  });

  it("a device is known only to the accounts that signed in on it", async () => {
    const admin = await loginAdmin();
    const [a, b] = [await newUser(admin, "A"), await newUser(admin, "B")];
    const device = deviceOf(await loginFrom(a.email, PASSWORD, "192.0.2.10")) as string;
    await attack(b.email);
    expect((await loginFrom(b.email, PASSWORD, "192.0.2.10", device)).status).toBe(429);
    // Once B has signed in there, it's known to both, under the one cookie.
    await env.DB.prepare("DELETE FROM rate_limit_events WHERE key = ?1")
      .bind(`login:email:${b.email}`)
      .run();
    const shared = await loginFrom(b.email, PASSWORD, "192.0.2.10", device);
    expect(deviceOf(shared)).toBe(device);
    await attack(a.email);
    await attack(b.email);
    for (const u of [a, b]) {
      expect((await loginFrom(u.email, PASSWORD, "192.0.2.11", device)).status).toBe(200);
    }
  });

  it("a known device has a limit of its own, from any address, also for a burst", async () => {
    const user = await newUser(await loginAdmin(), "Stolen");
    const device = deviceOf(await loginFrom(user.email, PASSWORD, "192.0.2.20")) as string;
    const tries = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        loginFrom(user.email, "wrong-password!", `192.0.2.${30 + i}`, device),
      ),
    );
    expect(tries.filter((r) => r.status === 401).length).toBeLessThanOrEqual(10);
    // (A burst refuses more than it must, and what's refused isn't counted: fill it up.)
    for (let i = 0; i < 10; i++) {
      await loginFrom(user.email, "wrong-password!", `192.0.2.${100 + i}`, device);
    }
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.60", device)).status).toBe(429);
    // Its failures don't count against the account elsewhere.
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.61")).status).toBe(200);
  });

  it("a browser already signed in becomes known on its next page load, once", async () => {
    const user = await newUser(await loginAdmin(), "Earlier");
    await env.DB.prepare("DELETE FROM known_devices WHERE user_id = ?1").bind(user.id).run();
    // Several tabs opening at once agree on one device.
    const loads = await Promise.all(
      Array.from({ length: 4 }, () => api("/api/me", { cookie: user.cookie })),
    );
    expect(new Set(loads.map(deviceOf)).size).toBe(1);
    expect(await devices(user.id)).toHaveLength(1);
    const device = deviceOf(loads[0] as Response) as string;
    // Seen today: nothing to write or send. A few days later its year starts again.
    const both = `${user.cookie}; ${device}`;
    expect(deviceOf(await api("/api/me", { cookie: both }))).toBeUndefined();
    const week = 7 * 24 * 60 * 60 * 1000;
    const before = (await devices(user.id))[0]?.expires_at ?? 0;
    await env.DB.prepare("UPDATE known_devices SET expires_at = ?1 WHERE user_id = ?2")
      .bind(before - week, user.id)
      .run();
    expect(deviceOf(await api("/api/me", { cookie: both }))).toBe(device);
    expect((await devices(user.id))[0]?.expires_at).toBeGreaterThanOrEqual(before);
    expect(deviceOf(await api("/api/me"))).toBeUndefined();

    // Unseen for a year: a stranger again.
    await env.DB.prepare("UPDATE known_devices SET expires_at = 1 WHERE user_id = ?1")
      .bind(user.id)
      .run();
    await attack(user.email);
    expect((await loginFrom(user.email, PASSWORD, "192.0.2.70", device)).status).toBe(429);
  });

  it("sign out everywhere and a new password forget the other devices, a reset all of them", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Forget");
    const signIn = async (password = PASSWORD) => {
      const res = await loginFrom(user.email, password, "192.0.2.80");
      return { device: deviceOf(res) as string, session: sessionCookie(res) };
    };
    const known = async (device: string, password: string) =>
      (await loginFrom(user.email, password, "192.0.2.81", device)).status === 200;

    let [here, there] = [await signIn(), await signIn()];
    await post("/api/auth/logout-all", {}, `${here.session}; ${here.device}`);
    await attack(user.email);
    expect(await known(here.device, PASSWORD)).toBe(true);
    expect(await known(there.device, PASSWORD)).toBe(false);

    await env.DB.prepare("DELETE FROM rate_limit_events").run();
    [here, there] = [await signIn(), await signIn()];
    const next = "a-new-long-password";
    const changed = await post(
      "/api/auth/password",
      { currentPassword: PASSWORD, newPassword: next },
      `${here.session}; ${here.device}`,
    );
    expect(changed.status).toBe(200);
    await attack(user.email);
    expect(await known(here.device, next)).toBe(true);
    expect(await known(there.device, next)).toBe(false);

    const link = (await (
      await post("/api/admin/password-resets", { email: user.email }, admin)
    ).json()) as CreateResetLinkResponse;
    const last = "yet-another-password";
    const reset = await post(`/api/password-resets/${link.path.split("/").at(-1)}`, {
      password: last,
    });
    expect(reset.status).toBe(200);
    await attack(user.email);
    expect(await known(here.device, last)).toBe(false);
    expect(await known(deviceOf(reset) as string, last)).toBe(true);
  });
});

describe("sessions", () => {
  it("slide: a session used after a day gets 30 fresh days and a fresh cookie", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Slider");
    let res = await api("/api/shows", { cookie: user.cookie });
    expect(res.headers.get("Set-Cookie")).toBeNull(); // fresh: nothing to do
    const soon = Date.now() + 10 * 24 * 60 * 60 * 1000;
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?")
      .bind(soon, user.id)
      .run();
    res = await api("/api/shows", { cookie: user.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toMatch(/Max-Age=2592000/);
    const row = await env.DB.prepare("SELECT expires_at AS e FROM sessions WHERE user_id = ?")
      .bind(user.id)
      .first<{ e: number }>();
    expect(row?.e).toBeGreaterThan(Date.now() + SESSION_TTL_MS - 60_000);
  });

  it("sign out everywhere ends every session and closes every socket", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Everywhere");
    const show = await createShow(admin, "Signout");
    await post(`/api/shows/${show.id}/members`, { email: user.email, role: "editor" }, admin);
    const second = sessionCookie(await login(user.email, PASSWORD));
    const a = await openSocket(show.id, user.cookie);
    const b = await openSocket(show.id, second);
    const adminSocket = await openSocket(show.id, admin);

    const res = await post("/api/auth/logout-all", {}, user.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(await a.closedWith()).toBe(4003);
    expect(await b.closedWith()).toBe(4003);
    for (const cookie of [user.cookie, second]) {
      expect((await api("/api/shows", { cookie })).status).toBe(401);
    }
    // Other users are untouched.
    expect((await api("/api/shows", { cookie: admin })).status).toBe(200);
    expect(adminSocket.ws.readyState).toBe(WebSocket.OPEN);
    adminSocket.ws.close();
    expect((await post("/api/auth/logout-all", {})).status).toBe(401);
  });

  it("password change: checks the current one, ≥ 10 characters, signs out the other sessions", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Changer");
    const show = await createShow(admin, "Pw");
    await post(`/api/shows/${show.id}/members`, { email: user.email, role: "viewer" }, admin);
    const other = sessionCookie(await login(user.email, PASSWORD));
    const mine = await openSocket(show.id, user.cookie);
    const theirs = await openSocket(show.id, other);

    const change = (currentPassword: string, newPassword: string) =>
      post("/api/auth/password", { currentPassword, newPassword }, user.cookie);
    expect((await change(PASSWORD, "short")).status).toBe(400);
    const wrong = await change("not-my-password", "a-new-long-password");
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: "The current password is wrong" });
    const ok = await change(PASSWORD, "a-new-long-password");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, sessionsEnded: 1 });

    expect(await theirs.closedWith()).toBe(4003);
    expect((await api("/api/shows", { cookie: other })).status).toBe(401);
    expect((await api("/api/shows", { cookie: user.cookie })).status).toBe(200);
    expect(mine.ws.readyState).toBe(WebSocket.OPEN);
    mine.ws.close();
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, "a-new-long-password")).status).toBe(200);
  });

  it("admin reset links: admins only, one-time, set the password and sign out everywhere", async () => {
    const admin = await loginAdmin();
    const user = await newUser(admin, "Forgetful");
    expect(
      (await post("/api/admin/password-resets", { email: user.email }, user.cookie)).status,
    ).toBe(403);
    expect(
      (await post("/api/admin/password-resets", { email: "ghost@test.local" }, admin)).status,
    ).toBe(404);
    const made = await post("/api/admin/password-resets", { email: user.email }, admin);
    expect(made.status).toBe(201);
    const reset = (await made.json()) as CreateResetLinkResponse;
    expect(reset.path).toMatch(/^\/reset\/[A-Za-z0-9_-]{40,}$/);
    const token = reset.path.split("/").at(-1) as string;
    // A reset link isn't an invite.
    expect((await api(`/api/invites/${token}`)).status).toBe(404);
    expect(await (await api(`/api/password-resets/${token}`)).json()).toEqual({
      email: user.email,
    });
    expect((await post(`/api/password-resets/${token}`, { password: "short" })).status).toBe(400);
    const done = await post(`/api/password-resets/${token}`, { password: "brand-new-password" });
    expect(done.status).toBe(200);
    const fresh = sessionCookie(done);
    expect((await api("/api/shows", { cookie: user.cookie })).status).toBe(401);
    expect((await api("/api/shows", { cookie: fresh })).status).toBe(200);
    expect(
      (await post(`/api/password-resets/${token}`, { password: "again-and-again" })).status,
    ).toBe(404);
    expect((await login(user.email, "brand-new-password")).status).toBe(200);
  });
});

describe("invites and members", () => {
  it("invites carry a show and role; show owners may invite to their show", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "Invited");
    const res = await post(
      "/api/invites",
      { email: "joiner@test.local", showId: show.id, role: "commenter" },
      admin,
    );
    expect(res.status).toBe(200);
    const token = ((await res.json()) as CreateInviteResponse).path.split("/").at(-1) as string;
    expect(await (await api(`/api/invites/${token}`)).json()).toEqual({
      email: "joiner@test.local",
      showName: "Invited",
      role: "commenter",
    });
    const accepted = await post(`/api/invites/${token}/accept`, {
      name: "Joiner",
      password: PASSWORD,
    });
    expect(accepted.status).toBe(201);
    const joiner = sessionCookie(accepted);
    const info = (await (
      await api(`/api/shows/${show.id}`, { cookie: joiner })
    ).json()) as ShowResponse;
    expect(info.role).toBe("commenter");

    // An owner who isn't an admin: their own show only.
    const owner = await newUser(admin, "Owner");
    const own = await createShow(owner.cookie, "Mine");
    expect(
      (await post("/api/invites", { email: "a@test.local", showId: own.id }, owner.cookie)).status,
    ).toBe(200);
    expect((await post("/api/invites", { email: "b@test.local" }, owner.cookie)).status).toBe(403);
    expect(
      (await post("/api/invites", { email: "c@test.local", showId: show.id }, owner.cookie)).status,
    ).toBe(403);
    expect(
      (
        await post(
          "/api/invites",
          { email: "d@test.local", showId: own.id, role: "owner" },
          owner.cookie,
        )
      ).status,
    ).toBe(400);
  });

  it("transfers ownership (owner only) and lets non-owners leave", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "Handover");
    const editor = await newUser(admin, "Next owner");
    const viewer = await newUser(admin, "Leaver");
    for (const [u, role] of [
      [editor, "editor"],
      [viewer, "viewer"],
    ] as const) {
      await post(`/api/shows/${show.id}/members`, { email: u.email, role }, admin);
    }
    expect((await post(`/api/shows/${show.id}/leave`, {}, admin)).status).toBe(400);
    expect(
      (await post(`/api/shows/${show.id}/transfer`, { userId: viewer.id }, editor.cookie)).status,
    ).toBe(403);
    expect((await post(`/api/shows/${show.id}/transfer`, { userId: "nobody" }, admin)).status).toBe(
      404,
    );
    // An invite the old owner made into this show…
    const pending = await post(
      "/api/invites",
      { email: `pending${Date.now()}@test.local`, showId: show.id, role: "viewer" },
      admin,
    );
    const pendingToken = ((await pending.json()) as CreateInviteResponse).path.split("/").at(-1);
    const socket = await openSocket(show.id, editor.cookie);
    expect(
      (await post(`/api/shows/${show.id}/transfer`, { userId: editor.id }, admin)).status,
    ).toBe(200);
    expect(await socket.next(isType("role"))).toEqual({ type: "role", role: "owner" });
    // …ends with the transfer.
    expect((await api(`/api/invites/${pendingToken}`)).status).toBe(404);
    socket.ws.close();
    const members = (await (
      await api(`/api/shows/${show.id}/members`, { cookie: admin })
    ).json()) as MembersResponse;
    const roles = Object.fromEntries(members.members.map((m) => [m.name, m.role]));
    expect(roles).toMatchObject({ Admin: "editor", "Next owner": "owner", Leaver: "viewer" });

    const leaving = await openSocket(show.id, viewer.cookie);
    expect((await post(`/api/shows/${show.id}/leave`, {}, viewer.cookie)).status).toBe(200);
    expect(await leaving.closedWith()).toBe(4003);
    expect((await api(`/api/shows/${show.id}`, { cookie: viewer.cookie })).status).toBe(404);
  });

  it("hands a show from the account that made it to another member, by email or id", async () => {
    // An agent account creates the show and gives it to a person (by email: agents know emails).
    const admin = await loginAdmin();
    const agent = await newUser(admin, "Agent");
    const person = await newUser(admin, "Person");
    const outsider = await newUser(admin, "Outsider");
    const show = await createShow(agent.cookie, "Agent made");
    const transfer = (body: unknown, cookie: string) =>
      post(`/api/shows/${show.id}/transfer`, body, cookie);
    const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

    // Not a member yet (no such member, by id or email, or no account at all): 404.
    let res = await transfer({ email: person.email }, agent.cookie);
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatch(/not a member/i);
    expect((await transfer({ userId: outsider.id }, agent.cookie)).status).toBe(404);
    expect((await transfer({ email: "nobody@test.local" }, agent.cookie)).status).toBe(404);
    // Nobody named, or yourself: 400.
    expect((await transfer({}, agent.cookie)).status).toBe(400);
    res = await transfer({ userId: agent.id }, agent.cookie);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatch(/already the owner/i);
    expect((await transfer({ email: agent.email.toUpperCase() }, agent.cookie)).status).toBe(400);

    await post(
      `/api/shows/${show.id}/members`,
      { email: person.email, role: "viewer" },
      agent.cookie,
    );
    // A non-owner can't, even to themselves: 403.
    res = await transfer({ userId: person.id }, person.cookie);
    expect(res.status).toBe(403);

    const agentSocket = await openSocket(show.id, agent.cookie);
    const personSocket = await openSocket(show.id, person.cookie);
    res = await transfer({ email: ` ${person.email.toUpperCase()} ` }, agent.cookie);
    expect(res.status).toBe(200);
    // Both sides' open tabs follow (the DO also drops the viewer's read-only flag).
    expect(await personSocket.next(isType("role"))).toEqual({ type: "role", role: "owner" });
    expect(await agentSocket.next(isType("role"))).toEqual({ type: "role", role: "editor" });
    agentSocket.ws.close();
    personSocket.ws.close();

    // Exactly one owner; every place that reads the role agrees.
    const members = (await (
      await api(`/api/shows/${show.id}/members`, { cookie: person.cookie })
    ).json()) as MembersResponse;
    expect(members.members.filter((m) => m.role === "owner").map((m) => m.userId)).toEqual([
      person.id,
    ]);
    expect(members.members.find((m) => m.userId === agent.id)?.role).toBe("editor");
    const roleIn = async (cookie: string) =>
      ((await (await api(`/api/shows/${show.id}`, { cookie })).json()) as ShowResponse).role;
    expect(await roleIn(person.cookie)).toBe("owner");
    expect(await roleIn(agent.cookie)).toBe("editor");
    const listed = (await (
      await api("/api/shows", { cookie: agent.cookie })
    ).json()) as ShowsResponse;
    expect(listed.shows.find((s) => s.id === show.id)?.role).toBe("editor");

    // The old owner lost the owner-only routes; the new owner has them.
    expect((await transfer({ userId: person.id }, agent.cookie)).status).toBe(403);
    // (Adding members isn't owner-only any more: editors may, unless the invite policy says
    // owner; see people.test.ts. The policy itself is the owner's.)
    expect(
      (
        await api(`/api/shows/${show.id}`, {
          method: "PATCH",
          body: JSON.stringify({ invitePolicy: "owner" }),
          cookie: agent.cookie,
        })
      ).status,
    ).toBe(403);
    expect((await api(`/api/shows/${show.id}/export.json`, { cookie: agent.cookie })).status).toBe(
      403,
    );
    expect((await api(`/api/shows/${show.id}/export.json`, { cookie: person.cookie })).status).toBe(
      200,
    );
    // …and can hand it back (by id).
    expect((await transfer({ userId: agent.id }, person.cookie)).status).toBe(200);
    expect(await roleIn(agent.cookie)).toBe("owner");
    expect(await roleIn(person.cookie)).toBe("editor");
  });

  it("a transfer from a stale owner, or to someone just removed, changes nothing", async () => {
    // Two requests from the same owner can both pass the role check before either writes;
    // the swap itself re-checks, so the loser is a no-op (the route answers 409).
    const admin = await loginAdmin();
    const show = await createShow(admin, "Race");
    const a = await newUser(admin, "Race A");
    const b = await newUser(admin, "Race B");
    for (const u of [a, b]) {
      await post(`/api/shows/${show.id}/members`, { email: u.email, role: "editor" }, admin);
    }
    const me = (
      (await (await api("/api/me", { cookie: admin })).json()) as { user: { id: string } }
    ).user.id;
    const db = getDb(env);
    const owners = async () =>
      (
        await db
          .select({ userId: schema.memberships.userId, role: schema.memberships.role })
          .from(schema.memberships)
          .where(eq(schema.memberships.showId, show.id))
      )
        .filter((m) => m.role === "owner")
        .map((m) => m.userId);
    expect(await transferOwnership(db, show.id, me, a.id)).toBe(true);
    expect(await transferOwnership(db, show.id, me, b.id)).toBe(false);
    expect(await owners()).toEqual([a.id]);
    expect(await transferOwnership(db, show.id, a.id, "gone")).toBe(false);
    expect(await owners()).toEqual([a.id]);
  });

  it("presence: names who's here, viewers and share visitors read-only; guests get no names", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "Presence");
    const viewer = await newUser(admin, "Watcher");
    await post(`/api/shows/${show.id}/members`, { email: viewer.email, role: "viewer" }, admin);
    const mine = await openSocket(show.id, admin);
    const theirs = await openSocket(show.id, viewer.cookie);
    const admins = await api("/api/me", { cookie: admin });
    const me = ((await admins.json()) as { user: { id: string } }).user.id;
    expect(await mine.next(isType("presence"))).toEqual({
      type: "presence",
      clients: 2,
      people: 2,
      readOnly: 1,
      users: [
        { id: me, name: "Admin", readOnly: false, connections: 1 },
        { id: viewer.id, name: "Watcher", readOnly: true, connections: 1 },
      ],
    });
    // A share link's visitor: listed as a guest; it sees counts, never names.
    const link = (await (
      await post(`/api/shows/${show.id}/share-links`, { kind: "view", table: "cues" }, admin)
    ).json()) as { link: { id: string }; path: string };
    const token = link.path.split("/").at(-1) as string;
    const guest = await openSocket(show.id, `cs_share=${token}`);
    const seen = await mine.next(
      (m): m is ServerMessage => m.type === "presence" && m.clients === 3,
    );
    expect(seen).toMatchObject({
      people: 3,
      readOnly: 2,
      users: [
        { id: me },
        { id: viewer.id },
        { id: `share:${link.link.id}`, name: "Guest (read-only)", readOnly: true },
      ],
    });
    guest.ws.close();
    await mine.next((m): m is ServerMessage => m.type === "presence" && m.clients === 2);
    await api(`/api/shows/${show.id}/members/${viewer.id}`, {
      method: "PATCH",
      body: JSON.stringify({ role: "editor" }),
      cookie: admin,
    });
    expect(
      await mine.next((m): m is ServerMessage => m.type === "presence" && m.readOnly === 0),
    ).toBeTruthy();
    mine.ws.close();
    theirs.ws.close();
  });
});

describe("health, export, backups, headers", () => {
  it("GET /api/health checks D1 and a Durable Object", async () => {
    const res = await api("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, d1: true, do: true });
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  });

  it("export.json: the owner gets everything; editors don't", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "Exported");
    const editor = await newUser(admin, "Ed");
    await post(`/api/shows/${show.id}/members`, { email: editor.email, role: "editor" }, admin);
    expect((await api(`/api/shows/${show.id}/export.json`, { cookie: editor.cookie })).status).toBe(
      403,
    );
    expect((await api(`/api/shows/${show.id}/export.json`)).status).toBe(401);
    const res = await api(`/api/shows/${show.id}/export.json`, { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="Exported-/);
    const out = (await res.json()) as ShowExport;
    expect(out).toMatchObject({
      format: "cuesheet-show-export",
      version: 1,
      show: { id: show.id, name: "Exported" },
    });
    expect(out.members.map((m) => m.role).sort()).toEqual(["editor", "owner"]);
    expect(out.snapshot.tables.views.length).toBeGreaterThan(0);
    expect(out.files).toEqual([]);
  });

  it("backs D1 up to R2 as gzipped JSON, without sessions, keeping the newest 13", async () => {
    await loginAdmin();
    for (let i = 0; i < 15; i++) {
      await backupD1(env, new Date(Date.UTC(2026, 0, 1 + i * 7, 3, 17)));
    }
    const listed = await env.FILES.list({ prefix: BACKUP_PREFIX });
    expect(listed.objects).toHaveLength(13);
    const newest = listed.objects
      .map((o) => o.key)
      .sort()
      .at(-1) as string;
    expect(newest).toContain("2026-04-09"); // Jan 1 + 14 weeks
    const obj = await env.FILES.get(newest);
    const json = JSON.parse(
      await new Response(
        (obj as R2ObjectBody).body.pipeThrough(new DecompressionStream("gzip")),
      ).text(),
    ) as { format: string; tables: Record<string, unknown[]> };
    expect(json.format).toBe("cuesheet-d1-backup");
    expect(json.tables.users?.length).toBeGreaterThan(0);
    expect(json.tables.sessions).toBeUndefined();
    expect(json.tables.known_devices).toBeUndefined();
    expect(json.tables.rate_limit_events).toBeUndefined();
  });

  it("pages get a CSP that allows exactly their inline scripts", async () => {
    const html = `<!doctype html><html><head><script>var a = 1;</script><script type="module" src="/assets/x.js"></script></head><body></body></html>`;
    const hashes = await inlineScriptHashes(html);
    expect(hashes).toHaveLength(1);
    const assets = {
      fetch: async () => new Response(html, { headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher;
    const res = await serveAsset(new Request("https://cuesheet.example/shows/x"), assets, {
      csp: true,
    });
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toBe(contentSecurityPolicy("cuesheet.example", hashes));
    expect(csp).toContain(hashes[0]);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(res.headers.get("Strict-Transport-Security")).toContain("max-age=");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await res.text()).toBe(html);
    // Other files: no CSP, but the base headers.
    const js = await serveAsset(
      new Request("http://localhost/robots.txt"),
      {
        fetch: async () => new Response("x", { headers: { "Content-Type": "text/plain" } }),
      } as unknown as Fetcher,
      { csp: true },
    );
    expect(js.headers.get("Content-Security-Policy")).toBeNull();
    expect(js.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(js.headers.get("Strict-Transport-Security")).toBeNull();
  });

  it("SPA fallback: app routes get index.html, a missing /assets/ file is a 404", async () => {
    // The binding as configured (`not_found_handling: "none"`): files or 404.
    const html = `<!doctype html><html><head><script>var a = 1;</script></head><body></body></html>`;
    const files: Record<string, Response> = {
      "/": new Response(html, { headers: { "Content-Type": "text/html" } }),
      "/assets/index-abc.js": new Response("x", { headers: { "Content-Type": "text/javascript" } }),
    };
    const assets = {
      fetch: async (req: Request) =>
        files[new URL(req.url).pathname]?.clone() ?? new Response(null, { status: 404 }),
    } as unknown as Fetcher;
    const get = (path: string, init?: RequestInit) =>
      serveAsset(new Request(`https://cuesheet.example${path}`, init), assets, { csp: true });

    // An old tab's chunk, removed by a deploy: 404, not the app shell.
    const gone = await get("/assets/PdfReader-ESiLCMse.js");
    expect(gone.status).toBe(404);
    expect(gone.headers.get("Content-Type")).not.toContain("text/html");
    expect(gone.headers.get("Cache-Control")).toBe("no-store");
    expect(gone.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // App routes: index.html with its CSP.
    for (const path of ["/shows/x/script", "/login", "/s/tok"]) {
      const page = await get(path);
      expect(page.status, path).toBe(200);
      expect(await page.text()).toBe(html);
      expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    }
    // Files that exist are served as they are.
    const js = await get("/assets/index-abc.js");
    expect(js.status).toBe(200);
    expect(await js.text()).toBe("x");
    // Only reads fall back to the app.
    expect((await get("/shows/x", { method: "POST" })).status).toBe(404);
  });

  it("CSP: wss only over https, ws only on local http; reports to /api/csp-report", async () => {
    expect(contentSecurityPolicy("c.example", [], true)).toContain(
      "connect-src 'self' wss://c.example;",
    );
    expect(contentSecurityPolicy("c.example", [], true)).not.toContain("ws://");
    expect(contentSecurityPolicy("localhost", [], false)).toContain(
      "connect-src 'self' ws://localhost;",
    );
    expect(contentSecurityPolicy("c.example", [])).toContain("report-uri /api/csp-report");
    const res = await api("/api/csp-report", {
      method: "POST",
      headers: { "Content-Type": "application/csp-report" },
      body: JSON.stringify({
        "csp-report": { "document-uri": "https://x/s/abcdefghijklmnopqrstuvwxyz" },
      }),
    });
    expect(res.status).toBe(204);
  });

  it("share tokens never reach log lines", () => {
    expect(redactTokens("GET https://x/s/AbC_123-xyz?person=1 and /api/share/Zz9_-q failed")).toBe(
      "GET https://x/s/[token]?person=1 and /api/share/[token] failed",
    );
    for (const p of [
      "/invite/",
      "/api/invites/",
      "/reset/",
      "/api/password-resets/",
      "/confirm-email/",
      "/api/email-changes/",
    ]) {
      expect(redactTokens(`${p}AbC_123-xyz/accept`)).toBe(`${p}[token]/accept`);
    }
    expect(redactTokens("/api/shows/abc/snapshot")).toBe("/api/shows/abc/snapshot");
  });

  it("production cookies are always Secure", async () => {
    const { isHttps } = await import("../../src/worker/routes/util");
    const ctx = (url: string, ENVIRONMENT: string) =>
      ({ req: { url }, env: { ENVIRONMENT } }) as unknown as Parameters<typeof isHttps>[0];
    expect(isHttps(ctx("http://x/api", "development"))).toBe(false);
    expect(isHttps(ctx("https://x/api", "development"))).toBe(true);
    expect(isHttps(ctx("http://x/api", "production"))).toBe(true);
  });
});
