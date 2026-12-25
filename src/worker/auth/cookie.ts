// Session and device cookies: parse and serialize. Pure functions so they can be unit-tested in Node.

export const SESSION_COOKIE = "cs_session";
/** Marks a browser that has been signed in before (auth/device.ts). */
export const DEVICE_COOKIE = "cs_device";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Parse a Cookie header into a map. Malformed pairs are skipped; first occurrence wins. */
export function parseCookies(header: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || out.has(name)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    try {
      out.set(name, decodeURIComponent(value));
    } catch {
      // Invalid percent-encoding: ignore this cookie rather than failing the request.
    }
  }
  return out;
}

/** The session token from a Cookie header, or null if absent or obviously malformed. */
export function readSessionToken(header: string | null | undefined): string | null {
  return readToken(header, SESSION_COOKIE);
}

/** The same for the device token. */
export function readDeviceToken(header: string | null | undefined): string | null {
  return readToken(header, DEVICE_COOKIE);
}

function readToken(header: string | null | undefined, name: string): string | null {
  const token = parseCookies(header).get(name);
  if (!token || !/^[A-Za-z0-9_-]{20,128}$/.test(token)) return null;
  return token;
}

export interface CookieOptions {
  /** Add `Secure`. True for https origins; false for http://localhost in dev. */
  secure: boolean;
  /** Lifetime in ms; 0 clears the cookie. */
  maxAgeMs?: number;
}

export function serializeSessionCookie(token: string, opts: CookieOptions): string {
  return serialize(SESSION_COOKIE, token, "/", opts.maxAgeMs ?? SESSION_TTL_MS, opts.secure);
}

/** Only the API needs it. */
export function serializeDeviceCookie(
  token: string,
  opts: Pick<CookieOptions, "secure">,
  maxAgeMs: number,
): string {
  return serialize(DEVICE_COOKIE, token, "/api", maxAgeMs, opts.secure);
}

function serialize(
  name: string,
  token: string,
  path: string,
  maxAgeMs: number,
  secure: boolean,
): string {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    `Path=${path}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(opts: Pick<CookieOptions, "secure">): string {
  return serializeSessionCookie("", { secure: opts.secure, maxAgeMs: 0 });
}
