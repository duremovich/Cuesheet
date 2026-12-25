// Known devices (R24): a browser that has been signed in to an account isn't held to that
// account's limit on failed sign-ins from everywhere (`loginLimits`), so someone who runs
// it up on purpose can't lock the owner out of their usual browsers. It proves nothing
// else: signing in still takes the password, and a known device has a limit of its own.
//
// The cookie `cs_device` holds a random-looking token (one per browser, however many
// accounts use it); D1 `known_devices` holds its SHA-256 per account. Signing out keeps
// both. "Sign out everywhere" and a password change forget the account's other devices, a
// password reset all of them.
import { and, eq, gt, ne } from "drizzle-orm";
import type { Context } from "hono";
import type { D1Db } from "../db/d1/client";
import { schema } from "../db/d1/client";
import { isHttps } from "../routes/util";
import type { AppEnv } from "../types";
import { sha256Hex } from "./bytes";
import { readDeviceToken, serializeDeviceCookie } from "./cookie";

/** A device is forgotten this long after it was last seen (Chrome keeps cookies ≤ 400 days). */
export const DEVICE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/** `expires_at` moves on at most this often. */
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

const d = schema.knownDevices;

/** The id of the browser's device token (its hash), or null without one. */
export async function deviceId(c: Context<AppEnv>): Promise<string | null> {
  const token = readDeviceToken(c.req.header("Cookie"));
  return token ? await sha256Hex(token) : null;
}

/** The browser's device id if it's known to the account with this email, else null. */
export async function knownDevice(
  c: Context<AppEnv>,
  email: string,
  now: number,
): Promise<string | null> {
  const id = await deviceId(c);
  if (!id) return null;
  const row = await c.var.db
    .select({ id: d.id })
    .from(d)
    .innerJoin(schema.users, eq(schema.users.id, d.userId))
    .where(and(eq(d.id, id), eq(schema.users.email, email), gt(d.expiresAt, now)))
    .get();
  return row?.id ?? null;
}

/**
 * Make this browser, signed in with `sessionToken`, a known device of `userId` (nothing to
 * do when it was seen within a day). A token no account knows is replaced, never adopted.
 * A new one is derived from the session's, so requests at the same moment agree on it.
 */
export async function rememberDevice(
  c: Context<AppEnv>,
  userId: string,
  sessionToken: string,
  now = Date.now(),
): Promise<void> {
  const db = c.var.db;
  let token = readDeviceToken(c.req.header("Cookie"));
  if (token) {
    const rows = await db
      .select({ userId: d.userId, expiresAt: d.expiresAt })
      .from(d)
      .where(and(eq(d.id, await sha256Hex(token)), gt(d.expiresAt, now)));
    const mine = rows.find((r) => r.userId === userId);
    if (mine && mine.expiresAt - now > DEVICE_TTL_MS - REFRESH_AFTER_MS) return;
    if (rows.length === 0) token = null;
  }
  token ??= await sha256Hex(`device:${sessionToken}`);
  const expiresAt = now + DEVICE_TTL_MS;
  await db
    .insert(d)
    .values({ id: await sha256Hex(token), userId, createdAt: now, expiresAt })
    .onConflictDoUpdate({ target: [d.id, d.userId], set: { expiresAt } });
  c.header("Set-Cookie", serializeDeviceCookie(token, { secure: isHttps(c) }, DEVICE_TTL_MS), {
    append: true,
  });
}

/** Forget the account's devices, all or all but `keepId`. */
export async function forgetDevices(
  db: D1Db,
  userId: string,
  keepId: string | null = null,
): Promise<void> {
  await db
    .delete(d)
    .where(keepId ? and(eq(d.userId, userId), ne(d.id, keepId)) : eq(d.userId, userId));
}
