import { readFileSync } from "node:fs";
import path from "node:path";
import { type Browser, expect, type Locator, type Page } from "@playwright/test";
import { newId } from "../src/shared/ids";

export const ADMIN = {
  email: process.env.E2E_ADMIN_EMAIL ?? "",
  password: process.env.E2E_ADMIN_PASSWORD ?? "",
};

/** The e2e server's origin (playwright.config.ts). */
export const ORIGIN = process.env.E2E_ORIGIN ?? "http://localhost:4317";

/**
 * A record id the server accepts (lowercase UUIDv7), for ops sent through the API. The app's
 * own generator: strictly increasing within a millisecond, so ids made in a row sort in that
 * order. Rows created in one mutate share `created_at` and tie-break on id (notes sort by
 * `created_at, id`), so `ids[12]` is the 13th row. (A random tail used to shuffle them.)
 */
export function recordId(): string {
  return newId();
}

/**
 * Unique per test run so tests can share one server without colliding. No "x": fonts draw
 * "2x5" as "2×5", which then reads differently in a printed PDF.
 */
export function uniqueName(prefix: string): string {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix} ${id.replaceAll("x", "w")}`;
}

/** Signs in through the login form and waits for the show list. */
export async function login(page: Page, email = ADMIN.email, password = ADMIN.password) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole("heading", { name: "Shows" })).toBeVisible();
}

/** The show id in a /shows/<id>/<tab> URL. */
export function showIdFromUrl(url: string): string {
  const id = /\/shows\/([^/?#]+)/.exec(new URL(url).pathname)?.[1];
  if (!id) throw new Error(`no show id in ${url}`);
  return id;
}

/**
 * Waits until the show workspace has loaded its store (the first snapshot is in), so
 * what the test reads next is the show's data, not the loading state.
 */
export async function waitForShowReady(page: Page) {
  await expect(page.getByTestId("show-workspace")).toHaveAttribute("data-store-status", "ready");
}

/** Opens a show (optionally a tab path and query, e.g. `/content?view=…`) and waits for it. */
export async function openShow(page: Page, showId: string, path = "") {
  await page.goto(`/shows/${showId}${path}`);
  await waitForShowReady(page);
}

/** Creates a show from the show list (signed in, on `/`) and waits for its workspace. */
export async function createShow(page: Page, name: string): Promise<string> {
  await page.getByLabel("Show name").fill(name);
  await page.getByRole("button", { name: "New show" }).click();
  await page.waitForURL(/\/shows\/[^/]+/);
  await waitForShowReady(page);
  await expect(page.getByTestId("show-name")).toHaveText(name);
  return showIdFromUrl(page.url());
}

// ---- API shortcuts (faster than the UI for setting up data) ----

/** Signs the page's browser context in through the API (sets the session cookie). */
export async function apiLogin(page: Page, email = ADMIN.email, password = ADMIN.password) {
  const res = await page.request.post("/api/auth/login", { data: { email, password } });
  expect(res.status()).toBe(200);
}

export async function apiCreateShow(page: Page, name: string): Promise<string> {
  const res = await page.request.post("/api/shows", { data: { name } });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { show: { id: string } }).show.id;
}

export const EXAMPLE_FILES = [
  "Breakdown-Grid view.csv",
  "Personnel-Grid view.csv",
  "Content-Grid view.csv",
  "Cue List-Video Cue List View.csv",
  "Notes-NOTES.csv",
];

/** Imports example CSVs (default: all five core tables) like `pnpm seed:example`. */
export async function importExamples(page: Page, showId: string, files = EXAMPLE_FILES) {
  const form = new FormData();
  for (const f of files) {
    const text = readFileSync(path.join("examples", f), "utf8");
    form.append("files", new Blob([text], { type: "text/csv" }), f);
  }
  const res = await page.request.post(`/api/shows/${showId}/import/airtable`, {
    multipart: form,
    // Browsers send Origin on multipart posts; the CSRF check wants it.
    headers: { Origin: ORIGIN },
  });
  expect(res.status(), await res.text()).toBe(200);
}

export interface SnapshotCue {
  id: string;
  number: string | null;
  scene_id: string | null;
  description: string | null;
  is_section: boolean;
}

export async function snapshot(page: Page, showId: string) {
  const res = await page.request.get(`/api/shows/${showId}/snapshot`);
  expect(res.status()).toBe(200);
  return (await res.json()) as {
    tables: {
      cues: SnapshotCue[];
      scenes: { id: string; number: string | null; name: string | null }[];
      content: { id: string; name: string | null; scene_id: string | null }[];
      views: { id: string; name: string | null; config: Record<string, unknown> }[];
    };
  };
}

/** A new user, invited through `admin`'s session and added to the show with `role`. */
export async function addMember(browser: Browser, admin: Page, showId: string, role: string) {
  const email = `${uniqueName(role).replace(/\s+/g, "-")}@cuesheet.test`;
  const invite = await admin.request.post("/api/invites", { data: { email } });
  const { path: invitePath } = (await invite.json()) as { path: string };
  const page = await (await browser.newContext()).newPage();
  const token = invitePath.split("/").at(-1);
  const accepted = await page.request.post(`/api/invites/${token}/accept`, {
    data: { name: `Test ${role}`, password: "a-long-password" },
  });
  expect(accepted.status()).toBe(201);
  const { user } = (await accepted.json()) as { user: { id: string } };
  const added = await admin.request.post(`/api/shows/${showId}/members`, {
    data: { email, role },
  });
  expect(added.status()).toBe(201);
  return { page, userId: user.id };
}

/**
 * A new account (unique name and email) made through an invite from `admin`'s session, in
 * no show or team; `page` is its own browser context, signed in.
 */
export async function newUser(browser: Browser, admin: Page, label: string) {
  const name = uniqueName(label);
  const email = `${name.replace(/\s+/g, "-")}@cuesheet.test`.toLowerCase();
  const invite = await admin.request.post("/api/invites", { data: { email } });
  expect(invite.status()).toBe(200);
  const { path: invitePath } = (await invite.json()) as { path: string };
  const page = await (await browser.newContext()).newPage();
  const accepted = await page.request.post(`/api/invites/${invitePath.split("/").at(-1)}/accept`, {
    data: { name, password: "a-long-password" },
  });
  expect(accepted.status()).toBe(201);
  const { user } = (await accepted.json()) as { user: { id: string } };
  return { page, name, email, userId: user.id };
}

/** Collects console errors and uncaught exceptions of a page (assert it's empty at the end). */
export function trackErrors(page: Page, into: string[] = []): string[] {
  page.on("console", (m) => {
    if (m.type() === "error") into.push(`${m.text()} (${m.location().url})`);
  });
  page.on("pageerror", (e) => into.push(e.message));
  return into;
}

/**
 * Sets a grid's scrollTop (`scroller` is its `grid-scroll`) and waits until the grid has laid
 * out where it settled; returns that offset. Not always `top`: auto-height rows rendered
 * there for the first time get measured, and the virtualizer shifts scrollTop by however
 * much the rows above came out shorter or taller than estimated, to keep the view still.
 * Row heights depend on the fonts (wider on the Linux CI runner than on Windows), so
 * never assume the offset you asked for. Settled = scrollTop and `data-scroll-offset` (what
 * the grid last laid out) agree, read together.
 */
export async function scrollGrid(scroller: Locator, top: number): Promise<number> {
  await scroller.evaluate((el, t) => {
    el.scrollTop = t;
  }, top);
  let settled = -1;
  await expect
    .poll(async () => {
      settled = await scroller.evaluate((el) => {
        const at = Math.round(el.scrollTop);
        return at === Number(el.dataset.scrollOffset) ? at : -1;
      });
      return settled;
    })
    .toBeGreaterThanOrEqual(0);
  return settled;
}
