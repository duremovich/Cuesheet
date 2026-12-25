# Notes for Claude

The project has left the spec-only phase: M0 (the application scaffold), M1a (the show
data layer: core tables, ops, sync, history, members, Airtable import), M1b (the generic
`DataGrid`), M1c (the show workspace: a grid tab per core table on the live store, ⌘K),
M2a (saved views and conditional formatting), M2b (notes panel, editable row panel with
history, tech mode, phone quick-add, the show's current session), M3a (content versions,
attachments in R2 with thumbnails, the gallery layout), M3b (surfaces, measurement /
pixel-size / formula fields with unit conversion, the surface calculator), M4a (the script
data model, text extraction and the anchoring engine; see "Script") and M4b (the script
reader UI, the calling-script print and the generic Print view; see "Script view" and
"Print layouts"), M5a (custom fields and custom tables, formula fields, shot lists,
CSV export, show templates, bulk edit; see "Custom fields and custom tables", "Shots" and
"Export, templates, bulk edit") and M5b (read-only share links, roles polish, login rate
limiting, sliding sessions, password change/reset, print presets, production deploy; see
"Share links", "Account security", "Print layouts" and "Deploy and security headers"), and
teams with delegated invites (teams owning shows, editors inviting within their role,
pending invites, optional invite email; see "Teams", decision 0010) are built. The stack is decided in
`docs/decisions/0005-cloudflare-platform.md`; don't relitigate it without a
new decision record. Build milestone by milestone; don't pull later-milestone features
(e.g. the cue grid) into an earlier one.

## Spec and examples

- The spec lives in `docs/spec/`. Keep `open-questions.md` current: add
  questions as they come up, and move answers into the relevant spec file.
- `examples/` contains real show data exported from Airtable. Treat it as
  reference for how the team structures cues and content; don't rewrite it.
- Record settled decisions in `docs/decisions/` using the template there.
- Requirements have IDs (R1, S1, L1) in `docs/spec/requirements.md`; refer to them by ID.
- The example base in `examples/` is *Some Like It Hot*; `examples/README.md` describes each CSV.

## Commands

| Command | Use |
| --- | --- |
| `pnpm dev` | App + Worker under workerd (applies local D1 migrations first) |
| `pnpm build` / `pnpm preview` | Production build / serve the built Worker locally |
| `pnpm check` | typecheck + lint + unit/worker tests. Run before every commit |
| `pnpm e2e` | Playwright headless (builds and starts its own server on :4317; `E2E_ORIGIN=http://localhost:<port>` picks another port) |
| `pnpm e2e:stress` | The e2e suite with each test 3× on 6 workers, for flake hunting (see "E2E reliability") |
| `pnpm test` | Vitest only (`--project unit`, `--project dom` or `--project worker` to narrow) |
| `pnpm format` | Biome autofix (formatting + import order) |
| `pnpm db:generate` | Drizzle SQL migrations for both D1 and the ShowDO |
| `pnpm db:migrate:local` | Apply D1 migrations to `.wrangler/state` |
| `pnpm cf-typegen` | Regenerate `src/worker/worker-configuration.d.ts` (the `Env` type) after changing `wrangler.jsonc` or `.dev.vars` keys |
| `pnpm seed:example` | With `pnpm dev` running: create "Some Like It Hot" and import `examples/*.csv` (`SEED_URL` overrides `http://localhost:5173`) |

Before finishing any task: `pnpm check && pnpm e2e`.

## Layout

- `src/shared/`: code used by both Worker and web: `api.ts` DTOs, `ws.ts` socket messages,
  `tables.ts` (core table field specs + row types), `ops.ts` (op/resolved-op/snapshot
  types), `order.ts` (order keys), `ids.ts` (UUIDv7), `views.ts` (saved view config type,
  validation, per-table defaults), `units.ts` (lengths and pixel sizes: parse/format),
  `formula/` (the formula language), `script.ts` + `script-anchor/` (script text types and
  the anchoring engine; see "Script"). No runtime dependencies except
  `fractional-indexing` in `order.ts`, which must run identically on both sides.
- `src/worker/do/ops-engine.ts`: applies op batches to the ShowDO's SQLite.
  `src/worker/import/airtable.ts`: CSVs → ops.
- `src/web/lib/show-store.ts` (+ pure `show-state.ts`): the client store for one show.
- `src/worker/`: `index.ts` (entry: `/api/*` → the Hono app, every other path → the
  assets with security headers via `security.ts`; the weekly `scheduled` backup; exports
  DO classes), `app.ts` (Hono app under `/api`), `routes/`, `auth/`, `do/ShowDO.ts`,
  `share-filter.ts` (what a share link's viewer receives), `db/d1/` (D1 schema +
  migrations), `db/do/` (ShowDO schema + migrations).
- `src/web/`: `main.tsx` (router), `pages/`, `features/` (see "Table views"), `components/`,
  `lib/` (api client, auth, theme, `useShowSocket`, show store + `show-selectors.ts`),
  `styles/` (`theme.css`, `global.css`). CSS modules per component.
- `test/worker/`: Vitest tests running inside workerd. `e2e/`: Playwright.
- Unit tests sit next to the code as `*.test.ts` and run in plain Node. React component
  tests are `*.test.tsx` and run in jsdom (the `dom` project; helpers in `src/web/test/dom.ts`,
  no testing-library).
- `src/web/pages/dev/`: developer-only pages (`/dev/grid`, `/dev/script-extract`). Registered via `devRoutes` in
  `main.tsx`; present in `pnpm dev` and in builds with `VITE_DEV_PAGES=1` (the e2e build sets
  it), and compiled out of production builds along with the example data they embed.

## Conventions

- **Where data lives.** Anything belonging to one show (scenes, cues, content, notes, ...)
  goes in that show's `ShowDO` SQLite (`src/worker/db/do/schema.ts`). Only cross-show
  things (users, sessions, teams, shows, memberships, invites) go in D1. All writes to show data go
  through the DO, which serialises them and broadcasts to connected sockets.
- **Show name source of truth.** D1 `shows.name` is authoritative. The ShowDO `meta` row is
  a cache: the Worker passes the D1 name into `ShowDO.sync(showId, name)` when a show is
  created and every time it's opened (`GET /api/shows/:id`), and the DO refreshes its copy.
  Renames (`PATCH /api/shows/:id`, owner) write D1 only and broadcast `{type:"show"}`;
  the DO copy refreshes on the next open. `current_session` follows the same pattern (see
  "Session model"). Apply it to any other show-level fields that must be listable across
  shows.
- **Passwords.** PBKDF2-HMAC-SHA256 via WebCrypto, 100,000 iterations, 16-byte salt, stored
  as `pbkdf2$<iterations>$<salt b64>$<hash b64>` (`src/worker/auth/password.ts`).
  **Hosted Cloudflare Workers cap WebCrypto PBKDF2 at 100,000 iterations** (below OWASP's
  210,000); local workerd does not enforce the cap, so tests won't catch exceeding it. Don't
  raise `DEFAULT_ITERATIONS` unless Cloudflare lifts the cap. Verify reads the parameters from
  the stored string, and login re-hashes any hash where `needsRehash()` is true, so raising
  the default later upgrades users as they sign in.
- **Rate limiting** (R24): see "Account security".
- **DO code.** `src/worker/do/ShowDO.ts`. Expose operations as RPC methods on the class
  (the Worker calls `env.SHOW.get(env.SHOW.idFromName(showId)).method()`); only WebSockets
  go through `fetch`. The Worker checks auth + membership before calling the DO; the DO
  trusts its caller. **Never forward client headers to the DO**: the socket route builds a
  fresh `Headers` (identity in `X-Cuesheet-*` plus the `X-Cuesheet-Internal` marker), and
  `ShowDO.fetch` refuses `X-Cuesheet-*` headers without the marker. Use the Hibernation API (`ctx.acceptWebSocket`, `webSocketMessage`,
  `webSocketClose`); don't keep per-socket state in memory, use
  `serializeAttachment`. New DO classes need a `migrations` entry in `wrangler.jsonc`
  (`new_sqlite_classes`) and an export from `src/worker/index.ts`.
- **Adding a table + migration.**
  1. Edit `src/worker/db/d1/schema.ts` (cross-show) or `src/worker/db/do/schema.ts` (per show).
  2. `pnpm db:generate` (optionally `pnpm exec drizzle-kit generate --config drizzle.do.config.ts --name <what>`
     for a readable file name). Commit the generated SQL, snapshot and journal; never edit
     applied migrations.
  3. D1: `pnpm db:migrate:local` (also runs on `pnpm dev`). DO: nothing; the constructor
     applies pending migrations in `blockConcurrencyWhile`.
  4. Add or extend a test in `test/worker/`.
  D1 changes that drizzle can't see (e.g. a new enum value, a data fix) go in a custom
  migration: `pnpm exec drizzle-kit generate --config drizzle.d1.config.ts --custom --name <what>`.
  **drizzle-kit drops `ON DELETE` on `ADD COLUMN`**: for a foreign key with an action on a
  column added to an existing table, the generated `ALTER TABLE … ADD … REFERENCES t(id)`
  has no clause; append it by hand (`… ON DELETE cascade;`, SQLite accepts it when the
  column's default is NULL) so the SQL, `schema.ts` and the snapshot agree (0006 does for
  `shows.team_id` restrict, `memberships.invited_by` set null, `invites.team_id` cascade).
  New tables keep theirs. D1 enforces foreign keys.
- **Adding an API route.** Add a handler in the relevant `src/worker/routes/*.ts` (or a new
  file mounted in `app.ts`). Put request/response types in `src/shared/api.ts`, add a method
  to `src/web/lib/api.ts`, and cover it in `test/worker/api.test.ts`. Protect it with
  `requireAuth` / `requireAdmin` (exported from `src/worker/auth/middleware.ts`). Routes
  under `/shows/:id` also use `requireMembership`, a middleware local to
  `src/worker/routes/shows.ts` (not exported) that loads the show + the caller's role into
  `c.var.show` / `c.var.role`; put show routes in that file, or export it if another file
  needs it. Errors are JSON `{ error }`; show-not-found and not-a-member are both 404.
  Hono's typed `c.json` recurses forever on the recursive `Json` type (custom values), so
  responses containing rows use `jsonBody()` from `routes/util.ts`, and the DO returns the
  snapshot pre-serialised (`snapshotJson()`).
  Browser clients must send JSON (the CSRF middleware rejects cross-origin form posts).
  `GET /api/me` is the one exception to "401 when signed out": it returns `{ user: null }`.
- **WebSockets.** `GET /api/shows/:id/ws` requires `Origin` to equal the request's own
  origin (403 otherwise), because upgrades bypass CORS and carry the SameSite=Lax cookie.
  Heartbeats use the exact `PING_FRAME`/`PONG_FRAME` strings from `src/shared/ws.ts`, which
  the DO answers via `setWebSocketAutoResponse` without waking from hibernation. The client
  (`useShowSocket`) retries network drops with backoff but stops with status
  `unauthorized` when the upgrade was refused (it probes `GET /api/shows/:id` to tell the two
  apart, since browsers hide the upgrade's HTTP status). A ping with no message of any kind
  after it for 15 s (`PONG_TIMEOUT_MS`) means a dead connection: it's let go at once (its close
  event can take minutes) and replaced; a check that itself ran late (sleep, a hidden tab's
  throttled timers) pings once more first.
- **Client API errors.** `src/web/lib/api.ts` throws `ApiError`, and `UnauthorizedError` for
  401. Signed-in pages pass caught errors to `useApiErrorHandler()` (`lib/auth.tsx`): a 401
  signs the client out, so `RequireAuth` redirects to `/login?next=<current path>`. Post-login
  `next` values go through `lib/safeNext.ts`.
- **Show data: the op model** (decision 0006). Every write to show data is a batch of ops
  (`src/shared/ops.ts`): `create {table, id, fields, after?, before?}`, `update {table, id,
  fields}`, `delete`, `move {table, id, after?, before?}`, `link`/`unlink {table, id, field,
  targetId, position?}`, and `meta {fields: {default_unit}}` for show-level settings kept in
  the DO's `meta` row (editors; resolves to itself, logged in `changes` as table `meta`,
  record `show`; in the snapshot as `meta`; typed `AnyOp`/`AnyResolvedOp`, while `Op`/
  `ResolvedOp` stay row ops). Link `field`s are the `LINKS` entries in `shared/tables.ts`:
  `cues.content`, `cues.assignees`, `notes.cues`, `notes.content`, `notes.assignees`,
  `scenes.surfaces`, `content.surfaces`, `shots.talent`, `shots.content` (e.g. a note's
  content: `{op:"link", table:"notes", id, field:"content", targetId, position?}`; linking
  twice or unlinking what isn't linked is a no-op). Send them with `store.mutate(ops)` on
  the client (or `POST /api/shows/:id/mutate {clientId, ops}`, max 1000 ops; scripts use
  this too); never write show tables any other way. The DO (`ops-engine.ts`) applies a batch in one transaction, validates field
  types / select options (`field_options`) / referenced ids / role, computes `order_key`
  from neighbours (`after: null` = start, neither = end), fills timestamps and `created_by`,
  expands deletes into explicit cascade ops (links removed; references to a deleted scene,
  content or person set to null; cues/content of a deleted scene become Unassigned), logs
  one `changes` row per changed field (create/delete: one row, field `*`), and broadcasts
  `{type:"ops", prevVersion, version, clientId, ops}` with the *resolved* ops (or
  `{type:"version"}` when over 256 KiB of UTF-8). Errors: 400/403 `{error, opIndex}`,
  whole batch rolled back. Limits: ids must be lowercase UUIDv7 (`newId()`); request
  bodies over 4 MB get 413 (`readJsonObjectLimited` in `routes/util.ts`); a row may not
  exceed 512 KiB as JSON; `custom` keys `__proto__`/`constructor`/`prototype` are
  rejected (by the Worker before the RPC, and again in the engine). A create whose
  `after`/`before` row no longer exists falls back to the other neighbour, then the end of
  its scene (cues/content), then the end of the table (`effectivePlacement` in
  `shared/order.ts`, used by client and server); resolved creates carry the `placement`
  actually used. Concurrent inserts after the same row: both kept; the one applied second
  lands directly after the anchor, before the first. **No whole-table reads per op**: neighbours
  come from an `OrderIndex` (`shared/order.ts`; SQL indexes in the DO, binary search in the
  client), and who links to a deleted record from an index built once per batch
  (`rowsLinking` in the engine; `draft`'s `Holders` in `show-state.ts`, the batch's one
  working copy). Field names on the wire are the snake_case storage names; row types are in
  `src/shared/tables.ts`. `GET /snapshot` returns everything (ordered tables sorted by
  `order_key`, then `id`); `GET /history?table=&id=&limit=` returns changes newest first
  with `userName`. Order keys are compared as plain strings (byte order), never
  `localeCompare`.
- **Client store** (`src/web/lib/show-store.ts`). `<ShowStoreProvider showId userId>` (in
  `ShowPage`) creates the store, loads the snapshot and feeds it from the show socket.
  Read with `useShowStore(selector)` (selectors must return values from the state, not
  new objects), `useRow(table, id)`, `useOrderedRows(table)`; write with `useMutate()`.
  State: `version`, `status`, `tables` (Map by id per table, including `views`; read a
  table's saved views with `useViewsFor(table, userId)`), `order` (ids in show order for
  scenes/cues/content), `joins` (`cueContent`, `cueAssignees`, `noteCues`,
  `noteAssignees`, `noteContent`, ...: from-id → target ids, one per `LINKS` entry), `fieldOptions` (`"cues.status"` → options).
  `mutate` is optimistic (applies at once, including order keys and delete cascades, via
  `show-state.ts`), sends one batch at a time, and on error rolls back and rethrows (an
  `ApiError` with `opIndex`). Untouched rows keep object identity across updates,
  and a snapshot refetch (version gap, reconnect, import) is structurally shared
  (`fromSnapshot(snap, prev)`: deep-equal rows, unchanged tables, order lists and join
  lists keep their identity), so only changed rows re-render. A refetch
  that fails is retried (1 s … 30 s) until one works, except on 401/403/404. `show-selectors.ts`:
  `groupByScene` (Unassigned first; the `UNASSIGNED` sentinel group id ↔ `scene_id = null`
  via `sceneIdForGroup`), `reverseJoin`, and `ViewCache` (one derived view object per row,
  rebuilt only when its dependency list changes).
- **Adding a field to a core table.** (1) Column in `src/worker/db/do/schema.ts` +
  `pnpm db:generate` (nullable, or with a default, since existing shows have rows). (2) The
  field spec in `FIELDS` and the row interface in `src/shared/tables.ts` (type drives
  validation: text/number/bool/select/multiselect/ref/json, `measurement` (REAL meters,
  ≥ 0) and `pixel_size` (`{w, h}` JSON text); see "Units, formulas and surfaces"). (3) For a select: seed its options
  in a custom DO migration (`drizzle-kit generate --config drizzle.do.config.ts --custom`),
  like `0002_seed_field_options.sql`. (4) If Airtable has the column, map it in
  `src/worker/import/airtable.ts`. (5) Extend `test/worker/ops.test.ts` (and the import
  test). New *link* fields also need a join table and an entry in `LINKS` (the engine,
  snapshot `joins`, client store, cascades, history, share filter and the all-tables CSV
  export pick it up from there; add it to `Joins` in `shared/ops.ts` and `emptyData`).
- **Turning a field into a link (retiring a column).** Done once: `notes.content_id` →
  the many-to-many `notes.content` (`note_content`, DO migration `0009_note_content`).
  The migration creates the join, copies each old value in (position 0) and nulls the
  column; like `0008` it isn't logged in `changes` and doesn't bump the version (clients
  get it with the snapshot they fetch on reconnect). The column itself stays in
  `schema.ts` with a "Retired" comment: SQLite can't `DROP COLUMN` a foreign-key column,
  and rebuilding `notes` would cascade-delete through every table referencing it. The
  field leaves `FIELDS` and the row type and goes into `RETIRED_COLUMNS`
  (`shared/tables.ts`): `decodeRow` strips it from the wire, and ops naming it get
  `400 "<table>.<col> was replaced by …; reload the page"`. **Old browser tabs** (code
  from before the change, still open across an update) are handled so they can't corrupt
  data: their note *creates* still send `content_id` and are translated in the engine
  (`createLegacyNote`: create without it, then `link` that content), so note-taking keeps
  working; their *updates* of it are refused (they can't see the note's other content, so
  there's no safe translation; the grid rolls the edit back and toasts the reload hint);
  link ops for a field they don't know are ignored by their store (`linkSpec` miss).
  History entries from before keep reading as content names (`LEGACY_REFS` in
  `features/shared/history.ts`). Worker tests that re-run a migration rewind to it with
  `rewindMigrations(sql, "<tag>")` (`test/worker/helpers.ts`; add an `UNDO_MIGRATION`
  entry for any migration that creates or alters tables).
- **Roles** (`memberships.role`): `owner` (the creator; manages members), `editor`
  (everything), `commenter` (read all; create notes, and update/delete/link only notes
  they created), `viewer` (read only). A member of the show's **team** has a role too
  (team owner/admin → `editor`, else the same name), and the **effective role** is the
  highest of the two (`src/worker/access.ts`; see "Teams"); `c.var.role` is always the
  effective one. **Exception:** every member, viewers and
  commenters included, may create/update/delete their own *personal* views
  (`views.owner_user_id` = themselves); shared views are editors/owners only and nobody
  touches someone else's personal view. Enforced per op in the DO (`checkRole` in
  `ops-engine.ts`) from the role the Worker read on that request, so `/mutate` lets viewers
  through and the engine answers 403 for anything but their own views. Members:
  `GET /api/shows/:id/members` (direct members plus the team's, each once: `source`
  `direct`/`team`, `directRole`, `teamRole`, `invitedBy`, `joinedAt`, `lastActiveAt`),
  `POST /api/shows/:id/members {email, role}` (an existing account; 404 otherwise) and
  `PATCH/DELETE .../members/:userId` follow decision 0010's delegation rules: the owner manages every
  direct member, and so do the owner and admins of the show's team (`canManageShowMember`
  with the caller's `teamRole`, `c.var.teamRole`; up to editor, their show role); members whose effective role is editor may add people unless the show's
  `invite_policy` is `owner` (`PATCH /api/shows/:id {invitePolicy}`, owner) and manage the
  people they added (`invited_by`) while they may still invite; nobody grants above their
  own role (`canGrant`, `src/shared/roles.ts`) or touches the owner (400); yourself: 400
  (adding your own email too); someone here only through the team: 409 "Manage this person
  in the team"; a role change applies only to the row as it was checked (role and
  `invited_by` pinned in the WHERE), 409 when it changed meanwhile; a removal pins the
  same. Removing
  someone ends their open invites into the show, and those sent to them; someone who still has team access is
  notified of their team role instead of disconnected (`refreshAccess`). `POST
  .../transfer {userId}` or `{email}` (owner, direct members only:
  that member becomes the owner, you an editor, so an agent account that created a show can
  hand it to a person; both get `{type:"role"}`; 400 nobody named / yourself, 403
  non-owner, 404 not a member, 409 when a concurrent change won. The swap is one D1 batch
  in `transferOwnership()` that re-checks both sides, so a show always has exactly one
  owner; it also revokes the old owner's open invites into the show), `POST .../leave`
  (anyone but the owner, direct members only (400 "leave the team" otherwise; 409 when the
  row was gone or became the owner's meanwhile); closes their sockets unless the team still
  gives access). `GET /api/shows/:id` adds `teamId`/`teamName`/`invitePolicy` for members
  only: a share link's viewer gets the show without them. **Presence** (R22): the DO keeps each socket's name
  (`X-Cuesheet-Name`, URI-encoded, refreshed by `notifyName` on a rename; share visitors "Guest (read-only)") and sends
  `hello`/`presence` with `{people, clients, readOnly, users: [{id, name, readOnly,
  connections}]}` (`PresenceCounts` in `shared/ws.ts`; one entry per user or share link;
  members by name, guests last). **The count is people, not connections:** an account
  counts once however many tabs it has open, each share-link connection as one guest
  (visitors can't be told apart); `readOnly` counts read-only people; `clients` is the
  open connections (`data-clients` on `presence`, for tests). Share visitors get the
  counts without `users`. The pill reads "N online" (not "people": that's the contact-sheet
  tab); hovering names people, clicking lists them (`presence-list`), one line a person,
  "Name · 3 tabs" when connected more than once, "3 guests (read-only)" for a link's
  visitors. **Ghosts:** a page that goes away without its close reaching the DO (seen in
  production after reloads) would linger as an open socket. The client closes its socket
  on `pagehide` (reconnects on a bfcache `pageshow`), and the DO drops sockets whose last
  heartbeat (`getWebSocketAutoResponseTimestamp`, else `connectedAt` in the attachment) is
  older than `PRESENCE_STALE_MS` (90 s: hidden tabs' timers run about once a minute),
  closing them with 4008 whenever presence is computed and in a one-off alarm sweep each
  new connection schedules (storage key `presence:sweepAt`; no interval, hibernation
  stays). Show settings → Members
  (`show/ShareSettingsMembers.tsx`) has the role descriptions, the show's team (move it in
  or back to Personal; the confirm counts who gains access), the members with their
  details ("via <team>" rows link to the team instead of offering controls), "Make owner"
  (an in-row `alertdialog`, no native confirm), Add people and the pending invites
  (`features/teams/`, shared with the team page), who may add people (owner) and "Leave
  this show". Controls render only where the API would allow them (`src/shared/roles.ts`). The
  workspace loads the member list again when Show settings opens, someone it can't name comes
  online or the connection returns, and keeps the old one when that fails. Presence counts read-only sockets
  (viewers and share links: `readOnly` in `hello`/`presence`, an eye in the indicator;
  the Worker passes the role in `X-Cuesheet-Role`, `notifyRole` updates it). Removal calls
  `ShowDO.disconnectUser(userId)`, which sends `{type:"revoked"}` to that user's sockets
  and closes them with code 4003; `useShowSocket` treats `revoked` as terminal (status
  `unauthorized`, "No access") and doesn't reconnect. Logout does the same only to the
  sockets **that session** opened (`ShowDO.disconnectSession(sessionId)`: the Worker
  passes the session id, the SHA-256 of the cookie token, and the DO tags each socket
  `session:<id>`), so the user's other browsers and devices stay live.
- **Airtable import** (`POST /api/shows/:id/import/airtable`, multipart CSV files; editors
  and owners; 4 MB max). A show that already has rows in any core or custom table gets 409
  `{error:"Show already has data"}` unless the request has `?append=1` (the UI asks for
  confirmation first, and again if data arrives while the preview is open; appended rows are
  added, not merged). Files are recognised by
  Airtable's `<Table>-<View>.csv` name or by their
  headers; the five core tables and Surfaces are imported, every other CSV becomes a
  custom table (M5a; see "Custom fields and custom tables" for types, the preview and
  `mapping`).
  Surfaces: Name, Channel Name, `Width (<unit>)`/`Height (<unit>)` (the header's unit;
  meters when none), blank rows skipped (the example has 16 rows → 15 surfaces); a
  region's parent comes from its channel (`CH02.1` → `CH02`), set in the create when the
  parent comes first in the CSV, else by an update after; Breakdown.Surfaces links by
  surface name or channel. Surfaces are created first so scenes can link them. The import is
  one op batch (so history and broadcast work; `allowCreatedAt` lets it keep note
  `Created Time`). CSV order becomes show order. Links resolve by primary text among the
  imported rows; multi-value cells are CSV-parsed (Airtable quotes values with commas).
  Assignee/creator names missing from Personnel get a new person (name only), reused on
  later matches. Created people, unresolved links, duplicate cue numbers (first match
  wins), dropped extra scene links on notes (a note links every content item it names), and scene inference are reported as
  `warnings`. The Cue List export has no Scene column: a cue's scene comes from its linked
  content's scene when all agree (content's scene: its Scene column, else its `SSS-` name
  prefix); a cue still without one takes the scene when the nearest scene-bearing cues
  before and after it (CSV order) agree, else stays Unassigned. Note `created by` names go
  to `custom.created_by_name`; `Created Time` is read as UTC. A content row's `Version`
  ("2.0") becomes one current `content_versions` record labelled "V02" (`versionLabel`),
  status Available.
- **Writing an e2e test.** Add `e2e/<feature>.spec.ts`. Use helpers in `e2e/helpers.ts`
  (`login`, `createShow`, `openShow`, `waitForShowReady`, `uniqueName`; `addMember` for a
  member of a show in their own context; `newUser(browser, admin, label)` for a fresh
  account in no show or team, signed in on its own page, when a test needs someone who
  isn't the shared admin: teams, invites, "who may" rules). Tests run in
  parallel against one server whose DB persists for the run, so make data unique
  (`uniqueName`) and don't assume an empty DB. Prefer role/label locators; use
  `data-testid` for things without a good accessible name. Use separate
  `browser.newContext()`s to simulate multiple users. Read "E2E reliability" below.
- **Writing a worker test.** Use `test/worker/helpers.ts` (`api`, `post`, `loginAdmin`,
  `newUser`, `createShow`, `connectDO`, `collect`, `isType`). Email: `stubResend({fail?})`
  turns email on (`env.RESEND_API_KEY`) with `fetch` stubbed, records each Resend request
  body in `sent` and answers 200 (or 422 / a network error); always `restore()` in a
  `finally`. Without it no test has a key, so nothing can reach Resend. (Stubbing
  `globalThis.fetch` and mutating `env` from `cloudflare:workers` both reach the Worker in
  these tests; build stub `Response`s inside the mock, since workerd ties I/O objects to
  the request that made them.) `api()` adds a same-origin
  `Origin` to non-GET requests like a browser does (the CSRF check needs it on bodyless
  and multipart requests). Example CSVs import as text with `?raw`.
- **Every feature gets a test** (unit, worker or e2e).
- TypeScript strict everywhere (`noUncheckedIndexedAccess` on). Biome formats and lints
  with `"rules": { "preset": "recommended" }` (Biome 2.5's replacement for the deprecated
  `recommended: true`). Don't disable rules globally; if you run `biome migrate`, check it
  didn't turn the linter's rules off.

## E2E reliability

The suite runs `fullyParallel` on 3 workers (locally and in CI, 4 cores), 60 s per test,
5 s per `expect`, traces kept for failures (`test-results/**/trace.zip`). CI retries once
for a second trace, but `failOnFlakyTests` still fails the run.

- **No sleeps.** Never `waitForTimeout` to let something happen, and never a retry
  annotation. Wait on a web-first assertion (`toHaveText`, `toHaveAttribute`,
  `expect.poll`) of the state you need. The only accepted sleep checks that something
  does *not* happen within a window (no reconnect after "No access"); say so in a comment.
- **Wait on state attributes, not timing.** The app exposes them: `data-store-status`
  (`loading`/`ready`/`error`) on `show-workspace` (use `waitForShowReady` / `openShow`),
  `data-status` / `data-clients` (connections) / `data-people` on `presence`, `data-scroll-offset` on `grid-scroll`
  (the offset the grid last laid out: after setting `scrollTop`, wait for it to match
  before measuring rows or the stuck header). Missing one? Add it to the component
  rather than guessing a delay. Presence counts come from server broadcasts that can
  arrive in either order (an old socket's close after a new one's hello): assert the
  settled value with a retrying matcher.
- **Read a layout once, settled.** Don't compute an expected value from the DOM and then
  assert against a later DOM; wait for the settle signal, then read both from one
  `evaluate`.
- **Unique data, fresh contexts.** Every test makes its own show (`uniqueName`) and its own
  `browser.newContext()` (fresh cookies and localStorage); never rely on another test's
  data or order. All tests share the one admin user, so never do anything to it that
  reaches other sessions (a logout only closes its own session's sockets; see "Roles").
- **Hunting a flake:** `pnpm e2e:stress` (each test 3× on 6 workers), or narrow it:
  `pnpm exec playwright test e2e/x.spec.ts -g "name" --repeat-each=20 --workers=6`.
  CPU throttling makes render races show up: `(await page.context().newCDPSession(page))
  .send("Emulation.setCPUThrottlingRate", {rate: 6})`. Fix the app when the race is in
  the app.
- **CI runs on Linux, with other fonts.** The runner (ubuntu-24.04) renders `system-ui` as
  DejaVu Sans, much wider than Windows' Segoe UI, so auto-height rows wrap differently and
  come out taller: what sits at a given pixel or scroll offset differs from Windows. Never
  assume it: find rows by geometry (fully in view, nearest the middle), scroll with
  `scrollGrid` (`e2e/helpers.ts`; returns where the grid *settled*, since the virtualizer
  shifts scrollTop as it measures rows, e.g. 3000 → 2982), and make ids with `recordId`
  (monotonic: rows created in one mutate tie on `created_at` and sort by id).
  **Reproduce on Linux** with Docker Desktop (start it first) and the matching image:
  `docker run -d --name cuesheet-ci --ipc=host -e CI=1 mcr.microsoft.com/playwright:v1.56.1-noble
  sleep infinity`, copy in a `git archive` of the branch, `corepack enable && pnpm install
  --frozen-lockfile`, then **`apt-get install fonts-dejavu-core`** (the image alone renders
  `system-ui` as WenQuanYi and passes what CI fails) and `pnpm exec playwright test`. In Git
  Bash, prefix `docker` calls with `MSYS_NO_PATHCONV=1`.
- **Rate limits are shared.** Failed logins and bad invite/reset/share tokens count toward
  per-IP limits (sign-in: 50 an hour per IP; tokens: 10 a minute), and every test's IP is
  the same locally. Keep deliberate
  failures to one or two per test; a test that needs more (or a worker test) sends its own
  `CF-Connecting-IP` header. Never fail logins for the shared admin's email.
- **Server stalls are disk I/O.** The e2e server is one workerd thread, and workerd does
  its SQLite (D1, Durable Objects) and R2 file I/O synchronously on it: on the CI runner's
  disk a write burst stalled every request for seconds (2026-11-10: a 4 s page load failed
  `cue-grid.spec.ts` "content picker … without its prefix" in `goToCue`; probes measured
  stalls to 2.2 s, Airtable imports to 2.3 s). So on Linux the state dir lives in
  `/dev/shm` (`stateDir()` in `playwright.config.ts`: per checkout and port, `.wrangler/`
  if /dev/shm has < 1 GB free; `E2E_STATE_DIR` overrides). With it the worst probe was
  0.46 s and the suite ran 25% faster. A burst of tests all slow at the same moment in a
  CI log means the server stalled, not the tests: look at the server before the test.
- **Parallel runs.** Each run wipes and uses its state dir (`.wrangler/e2e-state-<port>`,
  or under `/dev/shm` on Linux; see above). Another run
  (another checkout) holding :4317? Use `E2E_ORIGIN=http://localhost:4391 pnpm e2e`.
  Only one run per checkout at a time: runs share `dist/`.

## Grid

Every table UI uses the generic `DataGrid` in `src/web/components/grid/`. Read its
[README](src/web/components/grid/README.md) before wiring a table: props, value shapes per
column type, ordering rules (show order vs live sort with the focused row held until blur),
the keyboard map and an integration example. The grid never fetches or persists; it calls
`onEdit` / `onInsert` / `onMove` / `onDelete` and renders what it's given. `RecordPicker`
(find-or-create, R5a) is exported for reuse outside the grid. Try it at `/dev/grid`.
`buildLayout` always emits every group's header: if one seems gone (its rows look
deleted), suspect the stuck group header drawn over it. See the README's "Scroll
container" for the stuck-header rule and its tests.
**Row heights:** `rowHeight="auto"` (default; views say "Fit to content") measures every
rendered row and wraps text (12 lines max a cell, an inline editor grows to 20); compact /
normal / tall are fixed. Never compute row positions from a constant height: read
`offsets` (the virtualizer's measurements). README "Row heights".
**Editing model:** the open editor's draft lives in the grid's `editing` state (one cell
at a time), not in the row. It's committed by Enter / Tab / clicking another cell / focus
leaving the grid, cancelled only by Escape (or the row vanishing). A draft the column can't
parse is refused by Enter / Tab (editor stays) and **kept in its cell** by every other way out
(grid state `kept`, marked with why in the column's terms, e.g. "Not a number"; never "Not
saved", the app autosaves) until fixed or Escaped; other cells stay editable. README "Drafts
that can't be stored". Nothing is in undo
until it's committed, so any path that re-seeds or drops a draft loses typing for good:
`startEdit` on the cell already being edited keeps the draft (a double-click inside the
editor used to re-seed it from the stored value). Same rule in the row panel's
`TextField`: focus seeds the draft only when there isn't one (a refused one stays, through
blur too), and drafts are kept per record (`FieldEditor`'s `recordId`): the panel follows
the active row without remounting, and a refused draft used to show on the next row.
**onActiveRowChange** is reported after paint, except that `flushActive()` reports it at
once before `onInsert` (a keypress right after a click otherwise reached the view's filter
hold before the click's report, which then released the new row unseen).

## Table views (`src/web/features/`)

The show page (`/shows/:id`) is a workspace (`features/show/ShowWorkspace.tsx`): header
(title, presence, theme), tabs (`features/show/tabs.ts`: Cues, Scenes, Content, Surfaces,
Shots, Notes, People → `/shows/:id/<tab>`, then one per custom table →
`/shows/:id/tables/<id>`; `/shows/:id` and unknown tabs redirect to `cues`; the
**Script** tab after Cues is not a table tab, see "Script view"), Show
settings (import, members), the ⌘K palette (`features/search/`) and toasts. Tabs read
`useWorkspace()` (role, `canEdit`/`canComment`, member names, `toast(message, kind,
{action?, actions?, duration?})`/`reportError`, `sortCuesNow`, `openImport`). Everything about how a grid is
shown (columns, filters, sort, grouping, colors) comes from its saved view (see "Saved
views" below).

- **One folder per table**: `features/<table>/columns.ts` (the `Column<View>[]` in display
  order, plus `<table>EditOps(view, key, value) → Op[]`) and the tab component. A tab
  builds **view objects** (the row plus its links resolved to `PickerItem`s) with a
  `ViewCache`, so a view keeps its identity until its inputs change (the grid memoizes rows
  on the object). Scenes, Content, Notes and People use the generic
  `features/shared/TableGrid.tsx` (config: columns, rows or groups, `editOps`,
  `createOps`, `moveOps`, `deleteOps`, panel); the cue list (`features/cues/CueGrid.tsx`)
  has its own component for number hints and Sort now. Read-only: `editable: false`
  columns (or a per-row function, as notes do for commenters) and no
  `createOps`/`moveOps`/`deleteOps` (the grid then offers no insert/drag/delete).
- **Grid callbacks → ops** (`features/shared/ops.ts`): `onEdit` → the table's edit ops
  (text `""` → `null`; link lists via `linkDiffOps`: minimal link/unlink with positions).
  `onEdits` (a paste, a cleared range, Duplicate's cells, every undo / redo step) → the same
  ops in one batch (`mutateInBatches`); for cues `cues/sceneMoves.ts` adds the move a scene
  change makes, and undo reverses it.
  `onInsert({afterRowId, beforeRowId, groupId})` → one `create` with
  `placementFor(pos, groupOrder(groups))`: the display neighbour as `after`/`before` (under
  a live sort this places the row in show order next to the row it was inserted beside);
  with only a group, after that group's last row (empty group: after the nearest earlier
  group's last row). `scene_id` comes from the group id (`sceneIdForGroup`), else from the
  neighbour. `onMove` → `move` (+ an `update` of `scene_id` when the group changed), one
  batch. Inserts return the new id synchronously (the store applies optimistically);
  their errors go to `reportError` (a toast). `onEdit` returns the mutate promise so the
  grid's `onError` sees rejections. "Sort now" (`features/cues/sortNow.ts`) moves every
  out-of-place cue to the end in target order (short keys; a section stays above the cue
  that followed it; unnumbered cues go last, after a confirm).
- **Cue numbers** (`features/cues/cueNumbers.ts`): ghost = midpoint of the numbered display
  neighbours (`suggestCueNumber`); duplicates (14.2 = 14.20) and unusual numbers warn.
  The hints map is value-compared so `cellDecoration` keeps its identity.
- **Pickers** (`features/shared/pickers.ts`): searches read `store.getState()` at call time
  (so columns don't depend on data); `createContent` names new content with the
  `SSS-NNN-` prefix (`features/content/contentName.ts`; content items carry their name
  without the prefix as a picker `alias`, so typing "VAMP" doesn't offer to create
  another), and so does "+ Add content item" (the name starts as `SSS-NNN-`);
  `createPerson`; `createScene` ("106A Train" → number 106A, name Train; at the end).
  Changing a cue's scene in its Scene cell also moves it to the end of that scene's group
  (one batch). A missing `?<param>=<id>` row toasts and drops the param; a row deleted by
  someone else while you edit it toasts that the edit was discarded.
- **Live role changes**: `PATCH /members/:userId` calls `ShowDO.notifyRole`, which sends
  `{type:"role", role}` to that user's sockets; the store keeps it in `state.role` and the
  workspace uses it over the role the show was opened with, so editability flips live.
- **URL state**: the active row is `?<param>=<id>` (`cue`, `scene`, `content`,
  `surface`, `note`, `person`; `tabs.ts`), written with `replace` (`lib/urlWrites.ts` tells
  our own writes, which the router may apply late, from a link or back/forward: never compare
  with only the last one written, or quick ↓↓ jumps back; tech mode uses it too). On load, or on a navigation carrying router
  state `{ focus: id }` (⌘K), the tab calls `grid.focusRow(id)` once the row exists
  (`features/shared/useTableChrome.ts`); the open view is `?view=<id>`. Coming back to a
  tab (no row in the URL) restores where you were instead: see "Scroll memory". Per-browser prefs
  (`features/shared/prefs.ts`, localStorage): collapsed groups per user+show+view and the
  last view opened per user+show+table. Collapsed groups (and a viewer's layout overlay)
  follow other tabs on the same view (`useOtherTabWrites`, the `storage` event).
- **Row panel** (`features/shared/RowPanel.tsx`, R18): Space / expand icon; follows the
  active row. Props: `table`, `recordId`, the grid's `columns`, and `onEdit(key, value)`
  (the tab's own grid `onEdit` for that row, so the panel writes exactly the grid's ops;
  omit it for read-only). Tabs: **Fields** (`FieldEditor`: one editor per column type,
  reusing the grid's value shapes, `parseText` and `RecordPicker`; `panelFields.ts`
  decides editability from `column.editable` and skips unchanged or unparsable values; a
  text draft is local while focused, so remote edits don't clobber it; Enter or blur
  commits, Escape reverts, a draft you didn't change is never written; long text grows with its content, never hiding text past its
  bottom edge: `useAutoGrow` in `lib/useAutoGrow.ts`, also used by the note card editor, the
  compose box (to 200 px, then it scrolls) and a version's Changes), **Notes** (cues,
  content, scenes: `NotesPanel`), **Content**
  (cues: `CueContentCards`, link/unlink through the content picker; cards show the
  content's thumbnail and current version), **Versions** (content: see "Content
  versions"; attachment columns show full width in Fields with add / remove / reorder,
  see "Attachments"), a table's own tabs after Fields (`extraTabs` / TableGrid's
  `panelTabs`: the Surfaces **Calculator**) and **History**
  (`PanelHistory`: `GET /history?table=&id=&limit=`, newest first, formatted by
  `history.ts`; "Load more" raises the limit by 50 up to the server's 1000; "Refresh"
  refetches; otherwise it refetches 400 ms after a change touches this record, i.e. its
  row or its link lists change identity in the store, not on every version bump). The panel handles keys with React
  `onKeyDown` (so child editors can `stopPropagation`): ↑/↓ outside text fields and tabs
  move the grid's active row (`grid.stepRow`); Escape in a field leaves it (the field
  reverts), Escape elsewhere or × closes it and refocuses the active cell; ←/→ move
  between tabs. Field labels are plain `<dt>` text (inputs use `aria-label`), so clicking
  a label keeps focus on the panel (`tabIndex=-1`). Width: drag the left edge or ←/→ on
  it (300–900 px), stored per user (`cuesheet.panelWidth.<userId>`). At ≤ 760 px it's a
  bottom sheet at 60% height whose handle (click, or drag up/down) toggles full height.
  Escape in the grid closes the panel too when the grid has nothing else to cancel (the
  grid's `onEscape`). Grid undo covers cell edits only; inserts, moves, deletes and Sort
  now aren't undoable yet; grid row deletes are (an Undo toast, see "Multi-select +
  selection bar").
- **Notes panel** (`features/notes/`, R6): `NotesPanel({subject})` = `NoteList` (open
  first, newest first; `notesFor` in `compose.ts`: a cue's linked notes, content's
  linked notes (`notes.content`, many-to-many like `notes.cues`: the Notes grid's Content
  column, the note's Fields tab and the Content grid's Notes count all read
  `joins.noteContent`), a scene's `scene_id` notes plus notes on its cues) + `NoteCompose`.
  Cards: a status chip button (click cycles Open → In progress → Done via `nextStatus`;
  the server sets `completed_by/at`), type chips, `P<n>`, assignee initials, session,
  author · time; ✎ or double-click edits the body in place (Enter saves, Escape cancels;
  if someone else deletes the note meanwhile, a toast says the edit was discarded and
  focus goes to `NoteFocusContext`, the tech compose box), × deletes at once with an
  "Undo" toast for 8 s (`noteRestoreOps`: recreate with the same id, fields and links,
  plus `attachmentRestoreOps` for its photos, whose files the server still keeps). A note's session defaults to the show's current session (added in the box or in the Notes grid) and is editable per
  note (the Session column / the note's Fields tab). Editability is `canEditNote` (editors: all notes; commenters: their own;
  viewers: none), mirroring the server; viewers get no compose box.
- **Compose grammar** (`parseNoteText` in `features/notes/compose.ts`): Enter saves,
  Shift+Enter is a newline. An **explicit** cue prefix links that cue instead of the
  panel's record: `q8.5 `, `Q8.5 `, `#8.5 ` or `8.5: ` (each followed by whitespace, so
  `10:30 fix projector` and `2:1 ratio` stay text);
  matched with `cueNumberKey`, so 8.5 = 8.50; several matches → the one nearest the
  current cue in show order. A bare leading number (`3 people in the wings`) is just text,
  and so is a prefix naming no cue. A leading `*` makes a general note (no cue, content or scene). `@name`
  tokens naming a person (full name without spaces, or a unique first name) assign them
  and drop out of the body; typing `@` at a word start opens the person picker: type the
  name, Enter picks (the assignee shows as a chip), then Enter in the box saves; Escape
  puts the `@` back at the caret. A live "→ Cue 14.20" line shows where the note will go. Type chips
  toggle (default: the types you used last, per user: `cuesheet.noteTypes.<userId>`);
  ⌥1–5 (read from `KeyboardEvent.code`) or the P select sets priority. Saving waits for
  the server: the box (text, types, priority, assignees) clears and "Saved to …" shows
  only once `store.mutate` resolves; on failure everything stays and the error shows
  under the box. The answer may just have got lost, so the same note sent again keeps its id,
  and "already exists" for it counts as saved (`noteAlreadySaved`). Images (any allowed file) pasted or dropped into the box wait as chips
  under it (a file of a type the server refuses, e.g. HEIC, or an empty one is refused
  there with the reason under the box) and are uploaded to the note once it's saved; a
  note may be just photos (its body is then null) (`NoteComposeHandle.addFiles` for
  the quick-add camera); note cards show their photos as a thumbnail strip. Bodies are capped at 100,000 characters (a counter appears near the
  limit). `requireTarget` (quick-add) only saves an unattached note when it says where it
  goes (`*` or a cue prefix). A new note is one batch (`noteCreateOps`: create with status Open and the show's current session, then
  `link` ops for cues, content and assignees); links come from `subjectLinks` / `resolveLinks` (a
  cue brings its content when it has exactly one, and its scene). Undo of a delete
  (`noteRestoreOps(note, noteLinkIds(state, id))`) relinks all three in their old order.
- **Session model**: `shows.current_session` in D1 (show-level and shared, like the
  name). `PATCH /api/shows/:id {name?, current_session?}` (name: owner; session: editors
  and owner; `""`/null clears; ≤ 100 chars) writes D1, then `ShowDO.notifyShow({name,
  currentSession})` broadcasts `{type:"show", name, currentSession}` (the DO stores
  nothing). `GET /api/shows/:id` returns `show.currentSession`; `ShowStoreProvider` takes
  it as `show`, and the store keeps `state.show` (updated by `show` messages, and by
  `store.setShow` right after your own PATCH). The header shows `SessionControl` (an
  input with suggestions for editors, a label for others); it hides at ≤ 600 px and on
  `/tech` and `/quick`, which show their own. The input shows the live value until you
  type (then it's dirty), and commits on Enter, a picked suggestion, or blur when dirty.
- **Tech mode** (`features/tech/`, R7), `/shows/:id/tech?cue=<id>`: the header's "Tech"
  link, ⌘K "Tech mode", or ⌘/Ctrl+Shift+. (period) anywhere in the show
  (`useTechShortcut` in `ShowWorkspace`, capture phase, matched on `KeyboardEvent.code`
  "Period"; a cell being edited is blurred first, so the edit commits as it would on
  focus leaving the grid). There is deliberately no bare-letter shortcut: type-to-edit in
  the grid wins. Left: a
  compact, virtualized cue list (`techRows`: scene headers with open-note counts, section
  dividers, rows with number, description, trigger, status dot, open-note count); right:
  the current cue's notes, or "Scene open notes", or "Content", above a compose box that
  keeps focus. Keys in the compose box: ↓/↑ and Space/Shift+Space move the current cue
  **only while the box is empty**; ⌘/Ctrl+G opens a "Go to cue" prompt (`goToCue`: exact
  number, else prefix; IME-safe); Enter saves on the current cue; Tab / Shift+Tab cycle a
  single type chip, until Escape "releases" Tab so it moves focus normally (reset when
  the box is focused again; a "Skip to controls" button does the same; WCAG 2.1.2);
  ⌥1–5, `@`, `*` and `8.5: ` / `#8.5 ` as in the compose grammar. While tech mode is
  mounted a document-level keydown listener handles keys outside inputs, textareas,
  selects, buttons, links and contenteditable (viewers; after clicking a note): ↓/↑ and
  Space move the cue, ⌘G opens the prompt, a typed character refocuses the compose box;
  a mousedown on anything that isn't a control also refocuses it. The current cue is
  local state plus a ref that `step` updates synchronously (so rapid ↓↓↓↓↓ never skips),
  mirrored to `?cue=` (replace; the cue list's own parameter, so "Cue list" / "Tech"
  round-trip it; a `?cue=` we didn't write is adopted). Without `?cue=`, the last tech cue
  of the show is used (`cuesheet.techCue.<userId>.<showId>`). A current cue deleted by
  someone else (or a stale id) falls back to the cue now at its position in the list
  (its nearest neighbour), with a toast; the draft stays. "Follow" (per user) keeps the
  current cue scrolled to the middle. "Scene open notes" uses the scene definition above
  (linked to the scene or to any of its cues). Viewers: list only; commenters: compose.
- **Quick-add** (`features/quick/QuickAddPage.tsx`), `/shows/:id/quick?cue=<id>`: the
  header's "＋" link on phones, ⌘K "Quick add a note". Cue search (recent picks first,
  per user and show), the compose box, the session control, and a camera button (`<input
  type=file accept=image/* capture=environment>`: the photos are attached to the next
  saved note); saving shows "Saved to Cue …" and keeps the cue. A photo with no text
  is a note. With no cue picked, Add note is disabled unless the note starts with `*`
  (or a cue prefix). The
  type chips are one horizontally scrolling row at ≤ 600 px.
- **E2E**: set up data through the API (`apiLogin`, `apiCreateShow`, `importExamples` in
  `e2e/helpers.ts`); the grid virtualizes rows, so open a far-down row with `?cue=<id>`
  instead of expecting it in the DOM.

## Saved views (`src/web/features/views/`, R16/R17)

- **Data.** The ShowDO table `views` (migration `0003_views`): `table` (a data table,
  immutable), `name`, `owner_user_id` (null = shared; else that user's personal view,
  immutable), `is_default` (shared only; setting it clears the table's other shared defaults
  in the same batch, server-side, mirrored optimistically in `show-state.ts`), `position`,
  `config` (JSON, field type `json`). It's a normal table in the op engine (`TABLE_NAMES`
  includes `views`; `DATA_TABLES` is the five data tables, used for "show has data" and
  what a view can be for). The engine refuses (400) deleting a table's **last shared view**
  and more than **50 personal views** per user and table (`MAX_PERSONAL_VIEWS`).
  **Personal views are private:** `GET /snapshot` (`snapshotJson(userId)`) and `/history`
  return shared views plus the caller's own; the DO sends ops on a personal view only to
  its owner's sockets (tagged by user id) and everyone else gets the same `ops` message
  without them (possibly empty), so versions stay gap-free (`Batch.viewOwners`,
  `ShowDO.broadcastBatch`); the `/mutate` response is filtered the same way. **Defaults:** `seedDefaultViews` runs when the DO starts and
  gives a data table with no shared view (a show created before views existed) its shared
  default ("All cues" grouped by scene, "All notes" by status, "All content" by scene,
  scenes/people ungrouped), without logging a change or bumping the version. Since the last
  shared view can't be deleted, that only happens once per table.
- **Config** (`src/shared/views.ts`): `{filters, filterMode, sorts, sortMode: live|none,
  group: {key, collapsedByDefault?}, fields: {key, width?, hidden?}[], rowHeight,
  frozenCount, colorRules: {when: Filter[], mode, target: "row" | {cell}, color}[],
  forkedFrom?}`. `rowHeight`: `auto` (Fit to content, the default) | `compact` | `normal` |
  `tall` (fixed). Views saved before `auto` existed said `normal` (the old default, so an
  explicit choice can't be told apart): DO migration `0008_rowheight_auto` moved every
  stored `normal` to `auto` (no change log, no version bump; clients see it in their next
  snapshot). Keys are the grid's column keys (plus extra filter fields such as the cue
  list's `open_notes`, and `custom.<key>` for custom fields: `viewFieldsFor`, see "Custom
  fields and custom tables"), declared per table in `VIEW_FIELDS` with their kind
  (`viewFields.test.ts` checks it against each tab's `columns.ts`: update both when a
  column changes). The server rebuilds every config it stores from known keys only
  (`sanitizeViewConfig`: unknown keys are dropped; 400 for unknown fields, an operator the
  field's kind doesn't take (`OPS_BY_KIND`), a value of the wrong shape for its operator,
  grouping by a non-select/link field, or duplicate sort keys; a `frozenCount` above the
  column count is lowered to it, so deleting a custom field never leaves an unsavable view). `fields` lists order/width/hidden; unlisted columns follow in default order,
  shown, so new columns appear in old views. Order changes come from the Fields popover
  (drag / ↑↓) or from dragging a grid header (`onColumnMove` → `moveField` in
  `evaluate.ts`: next to the shown target, hidden fields keep their place, `frozenCount`
  unchanged so the frozen region stays the first N); both go through `update` like any
  other view change (see "Saving": not a layout overlay for viewers). The client reads configs with
  `normalizeViewConfig` (lenient; bad parts fall back to the table default).
- **Where it runs.** All on the client, over the store rows the tab already builds:
  `useViewConfig(setup)` (one hook per tab; `CueGrid` and `TableGrid` call it) picks the
  view (`?view=<id>`, else the last one opened, else the shared default, else the built-in
  default; a `?view=` you can't see is dropped with a toast), keeps the working config,
  and returns what the grid needs (`columns` laid out, `rows`/`groups`, `sort` +
  `sortColumns` (every column, so a view can sort by a hidden field), `rowHeight`,
  `colorRules`, `collapsed`, `onColumnResize`) plus the `toolbar` (`ViewBar`: switcher +
  Filter/Sort/Group/Fields/Row height/Color popovers). ⌘K lists "Switch view: <name>" for
  the tab you're on. `evaluate.ts` compiles filters and color rules against
  `Column.getValue` (typed: numbers; cue numbers by `compareNumericText` from the grid's
  `ordering.ts`, the one comparator the grid's sort also uses: decimal first, then the
  letter suffix, 14.25 < 14.3 < 14.3A; dates for `dateFields`; selects by value; links by
  **record id** with `Filter.labels` caching the picked labels for display, so renames
  don't break filters; `contains` on a link matches labels); incomplete filters are
  skipped. Filters saved with labels (before ids) resolve to ids on read
  (`migrateLinkFilters`) and are stored as ids on the next save. `grouping.ts` groups by
  any select/multiselect/link/multilink (empty group first; multi-valued fields group by
  combination, Airtable-style); the tab's own groups are used when the view groups by its
  `nativeGroupKey` (`views/tableDefaults.ts`: cues/content → scene, notes → status). A
  filter hides groups left empty. Inserting/dragging into a view-made group maps the
  position to a neighbour (`mapPosition`) and sets the field with the tab's edit ops
  (`groupOps`). Cue-number ghosts and duplicate warnings are computed over **all** cues
  (`hintOrder`: show order, or each group fully sorted under a live sort), never the
  filtered display.
- **Saving.** Personal views save as you go (debounced 400 ms). The pending save is sent
  with `fetch(…, {keepalive: true})` (`api.mutate(…, {keepalive})`) on `pagehide` and
  when the page is hidden, and through the store when you leave the tab. A browser may still
  abort a request sent while leaving, so from the moment a save is sent its draft is in
  localStorage until the server has it; a draft found when a view is opened is shown and
  sent again (rebased if the view was saved elsewhere since), and one that couldn't reach
  the server is also retried when the socket reconnects. A refused save drops the draft.
  A shared view changed by an editor is a draft (`drafts.ts`, localStorage
  `cuesheet.viewdraft.<user>.<show>.<view>`, with the base config and the view's
  `updated_at` it started from; drafts older than 7 days are dropped) until **Save view** /
  **Discard** (Save keeps the draft until the server has it, so a failed save loses nothing). If the view was saved by someone else since, the draft shows "This view
  changed since your draft" with **Rebase** (`rebaseDraft`: each top-level config key you
  changed, onto the new saved config) / **Discard**; Save never writes over it.
  Viewers/commenters on a shared view: column widths and frozen count are their own
  localStorage overlay (`cuesheet.viewlayout.<user>.<show>.<view>`,
  `differsOnlyInLayout`), never a copy; any other change (filter, sort, group, hidden
  fields, row height, color) goes to their personal copy of that view, made once ("<name>
  (mine)", `config.forkedFrom` = the shared view's id; later changes reuse it). An
  editor's overlay (from migrated M1c widths) gives way for columns they size in the view.
- **Several tabs, one browser** (same user). Every tab has its own store, `clientId`
  (`newId()` per `ShowStoreImpl`, never stored, so a tab only treats its own batches as
  echoes), socket (one connection each; presence counts the person once) and grid undo stack (undo replays that tab's
  edits and skips a cell changed since). What tabs share is localStorage: drafts are keyed
  by view, so tabs on different tables/views never touch each other's; tabs on the **same**
  view share one draft live (`drafts.ts` re-reads a key another tab wrote or removed, via
  the `storage` event; a personal view's not-yet-saved draft held only in memory survives
  another tab's removal), so they build on each other's changes and Save in one clears
  both. Before this, each tab kept its own copy and the last to write overwrote the
  other's stored draft (lost on reload). Scroll memory is per tab (see "Scroll memory").
  `e2e/two-tabs.spec.ts` covers Cues + Notes in two tabs and two tabs on one view.
- **Layout** (R19): `config.layout` is `"gallery"` or absent (the grid). Tables that pass
  `gallery` to `TableGrid` (Content: the first image, titled by name) get a **Gallery**
  toggle in the view bar and a "+ Content gallery" preset under My views
  (`actions.createPersonal`). `views/Gallery.tsx` renders the same rows/groups, filters,
  sorts and row colors as cards: the image large (or a placeholder with the name), the
  view's first four visible fields beneath, virtualized rows of cards, columns from
  `galleryColumns(width)` (`views/gallery.ts`: 160 px minimum, so 390 px phones get two).
  Keys: arrows / Home / End, Enter opens the image in the lightbox (else the panel), Space
  or a click opens the row panel. It implements the grid's handle, so URL focus and the
  panel work unchanged. The grid stays the default.
- **Switching views is immediate** (`select`): the router applies `?view=` in a
  transition, so the view just picked wins until the URL catches up (`picked` in
  `useViewConfig`). Without it a change that switched views (a viewer's edit going to
  their copy) rendered once with the old view's config and a controlled checkbox/radio in
  the open panel snapped back under the click.
- **Filter holds.** A row you insert or are editing stays visible while it's the active row
  even if it no longer matches (including after a remote change); when you leave it
  (another row, Enter moving down, or focus moving to another control outside the grid and
  its pickers; focus merely dropping to `<body>` doesn't count) it's hidden and a toast
  "Hidden by the current filter" offers **Keep shown** (shows it again and puts you in it,
  until you leave it) / **Clear filters**. Opening a hidden row from the URL or ⌘K holds and
  shows it with the same toast (`reveal`, asked by `useTableChrome` before focusing). Call
  `hold(id)` before inserting and `trackActive(id)` from `onActiveRowChange`; wrap the grid
  in `wrapProps`.
- **Popovers** (`Popover.tsx`): focus starts on the first control that doesn't remove or
  clear (`data-destructive` marks those), Tab/Shift+Tab wrap inside (one stop per radio
  group), Escape always closes and refocuses the button; "+ Add filter" focuses the new
  row's field. Below 600 px they're bottom sheets (the Fields sheet puts frozen columns
  first).
- **Adding a filter operator:** add it to `FILTER_OPS` (and `VALUELESS_OPS`/`LIST_OPS` if it
  takes no value / a list) and to the kinds in `OPS_BY_KIND` in `src/shared/views.ts` (and
  its value shape in `sanitizeViewConfig`), give it a label in `OP_LABELS` (`evaluate.ts`),
  implement it in `matchesFilter`, and add cases to `evaluate.test.ts` and
  `test/worker/views.test.ts`. The value editor is picked by field kind in
  `FilterEditor.tsx`.
- **Adding a color preset:** return it from `colorPresets(table, fields)` in `presets.ts`
  (a label and the `ColorRule[]` it appends; `rowsBySelect(field)` colors rows by a select's
  option colors). Every other select column already gets "Color rows by <field>".
- **Migration of M1c prefs** (`legacy.ts`): on first open per table, old localStorage
  column widths become your layout overlay on the shared view you're on, collapsed groups
  move to the per-view key, the old live sort is dropped, and the old keys are removed.

## Scroll memory (`src/web/lib/scrollMemory.ts`)

Leaving a tab and coming back (or reloading) lands where you were: the same rows of a grid
or gallery, the same page of the script. Tabs are routes, so a tab you leave unmounts; its
position is kept outside React.

- **Where.** `scrollMemory`: an in-memory map mirrored to **sessionStorage**
  (`cuesheet.scroll`, written 300 ms after a change and on `pagehide` / hidden), so it lasts
  for the browser tab's session and survives a reload, but a new browser tab starts fresh
  and nothing syncs. 200 entries max (oldest dropped). Keys: `<showId>|<tab>|<viewId>` for
  table tabs (an empty view id on the built-in default view), `<showId>|script|<versionId>`
  for the script.
- **What.** A `ScrollPosition`: `anchors` (the item at the view's top edge and the next
  few: `r:<rowId>`, `g:<groupId>`, `p:<page>`, each with its offset from the top, plus how far
  into the first one as a fraction), pixel `top`/`left` fallbacks, the active cell, and
  `sig` (the view's filters/sort/grouping/row height/layout, `useViewConfig().scrollSig`).
  Anchors, not pixels: auto rows are re-estimated on every mount, and a PDF page scales with
  the zoom (the PDF view and text reader restore by page + fraction, so the zoom or the other
  view still lands on the same page; PDF ↔ Text keeps the page).
- **When it restores (`shouldRestore`).** Opening a tab restores unless the navigation points
  somewhere: ⌘K's router `{focus}`, or a `?<param>=` / `?cue=` row other than the one you
  were on when you left. A reload or back/forward to the URL you left (`POP` with the same
  row, to a history entry the app made) restores, and the row comes back as the active cell
  (its collapsed group reopened if need be: `active.reveal`). Opening a link or typing a URL
  is a `POP` too, but its location key is React Router's `"default"` (no history state:
  `FRESH_LOAD_KEY`), so its row wins even when it's the one you were on. So "Show in script",
  "Show in list", search results, `?note=` links and the tech-mode "Cue list" link go where
  they point, exactly as before. `useTableChrome` makes the call at mount (`restoreScroll`, and
  skips its URL focus then); `useGridScrollMemory` (table tabs) and `useScriptScroll` (script)
  turn it into the grid's / reader's `scrollRestore` / `restore` prop.
- **Within a tab.** Switching views goes to that view's remembered spot; a view with none,
  and a change of filters, sort, grouping, row height or grid ↔ gallery, keep the row that
  was at the top if it's still shown, else go to the top (`restoreFor`: the pixel fallback
  only applies to the same `sig`). The top row keeps its offset unless it shrank so much that
  the offset would hide it (tall row → Compact): then the same fraction into it (`anchorTarget`). Column widths/order and collapsing a group don't count.
  Another script version goes to its own remembered spot (else stays put).
- **Before paint.** Grid, gallery and both readers apply the position in a layout effect and
  write the virtualizer's `scrollOffset` in the same commit, so the first painted frame is
  already the restored one (`e2e/scroll-memory.spec.ts` checks that frame). Grid README
  "Scroll memory" for the grid side.
- **Tests:** `lib/scrollMemory.test.ts` (anchors, fallbacks, frac across a zoom, the store,
  `shouldRestore`), `e2e/scroll-memory.spec.ts` (cue grid → Notes → back, reload, a link to
  another row; content gallery; script PDF → Notes → back, Text and back, reload, "Show in
  script" wins).

## Content versions (R10)

- **Data.** ShowDO table `content_versions` (migration `0005_versions_attachments`, which
  also seeds `content_versions.status`: Rendering / Available / In Millumin / Superseded):
  `content_id` (ref, `cascade: true`, immutable: deleting the content deletes its versions
  as explicit delete ops), `version` (text, "V03"), `date` (`YYYY-MM-DD`), `rendered_by`
  (ref → persons, cleared when the person goes), `changes`, `file_path`, `is_current`,
  `status`, `position`. **Exactly one current version per content item whenever it has
  any** (none when it has none), kept by the engine like `views.is_default`: a create or
  update that sets `is_current` clears it on the content's other versions in the same
  batch; the first version of a content item is made current; deleting the current
  version, or setting `is_current: false` on it, makes the newest other one (highest
  `position`) current, and un-currenting the only version is refused (400).
  `show-state.ts` mirrors all of this optimistically. Editors and the owner only.
- **Client** (`features/content/versions.ts`): `currentVersions(table)` (content id →
  current row, cached per map, so it's a stable memo dep), `versionsOf` (newest first),
  `nextVersionLabel` ("V03" → "V04"), `addVersionOps` (next Vnn, today, your person when a
  person's `user_id` is you, Available, current), `restoreVersionOps` (Undo). Shown as the
  Content grid's read-only **Version** column, `105-001-VAMP · V03` on the cue list's
  content chips (`PickerItem.badge`; display only, never matched), the cue panel's content
  cards and the content panel's **Versions** tab (`ContentVersions.tsx`: add, set current,
  edit in place, delete with an Undo toast).

## Attachments (R13, S4)

- **Data.** ShowDO table `attachments`: `table`, `record_id`, `field` (default
  "attachments"), `filename`, `content_type`, `size`, `r2_key`, `width`, `height`,
  `thumb_key`, `position`. Which fields exist is `ATTACHMENT_FIELDS` in
  `src/shared/tables.ts` (`content.attachments`, `notes.attachments`, `surfaces.images`, `script_versions.source_file`;
  field type `attachment`, not a column), plus `custom` (`original_size`, `caption`). Rows
  go through the op engine (history, broadcast), but **only the upload route creates new
  ones** (`MutationContext.upload`; a client `create` gets 403, except a restore, below);
  clients may update `position` (reorder) and `custom.caption`, and delete. `/history`
  never shows `r2_key`/`thumb_key` (stripped from attachment rows' old/new values).
  Permissions follow the record: editors/owner anything, commenters only files on notes
  they created, viewers nothing. Deleting a record deletes its attachments (explicit
  delete ops).
- **Deletes are deferred in R2, so Undo works.** Deleting an attachment row (directly or
  by cascade) never deletes its R2 objects synchronously: the engine records it in the DO
  table `pending_r2_deletes` (`attachment_id`, `r2_key`, `size`, `deleted_at`, and `row`:
  the whole deleted row as JSON) and the ShowDO schedules its alarm. **Undo** (of a file
  delete, or of a note delete with photos) is a client `create` of the attachment with
  its old id (`attachmentRestoreOps`); the engine accepts it only while the id is pending,
  **rebuilds the row from the stored one** (whatever fields the client sent are ignored,
  so a restore can't point a row at another object, record or size), checks the role
  against the original record (a commenter can only restore files on their own notes),
  and removes it from the list. The alarm (`ShowDO.alarm` → `purgeDeletedFiles(now)`,
  `dueR2Deletes`) first marks entries older than **24 h** (`R2_DELETE_DELAY_MS`) as being
  purged (so a concurrent restore can no longer claim them), then deletes the file and its
  thumbnail from R2, gives their bytes back to D1 `shows.storage_bytes` (only then), takes
  them off the list and reschedules itself for the next one. If R2 or D1 fails they stay
  marked and are retried after 10 min (`PURGE_RETRY_MS`). So clients send deletes at once; Undo is offered for 8 s (the toast), and the
  server would accept it for a day.
- **Routes** (`routes/attachments.ts`, registered in `shows.ts` behind
  `requireMembership`): `POST /api/shows/:id/attachments/upload-url {table, recordId,
  field?, filename, contentType, size, originalSize?}` checks role, record, type, size
  (0 bytes: 400) and the storage cap, cleans the name (`cleanFilename`: path parts,
  control and bidi-override characters) and makes its extension match the stored type
  (`withExtension`: `photo` → `photo.jpg`, `a.exe` as text → `a.exe.txt`), and reserves
  an id in the DO (`reserveUpload`, 1 h, only for that user) with the file's **position
  fixed at reserve time** (after the record's files and live reservations), so a
  multi-file drop keeps its order however the PUTs finish → `{attachmentId, uploadUrl,
  contentType}`. R2 presigned URLs need API credentials we
  don't have locally, so `uploadUrl` is our own `PUT /api/shows/:id/attachments/:aid`,
  which claims the reservation, atomically adds `Content-Length` to D1
  `shows.storage_bytes` (413 over **2 GB per show**; D1 migration `0003_storage_bytes`),
  streams the body into R2 through a `FixedLengthStream` (**25 MB** max, 411 without a
  length, 413 over the limit, 400 unless it is exactly the size reserved), reads an image's size from its first 64 KB (`imageSize`; for a JPEG whose EXIF
  Orientation turns it a quarter, the upright size), then creates the row
  (and undoes the put and the bytes if that fails, e.g. the record was deleted meanwhile).
  `GET …/attachments/:aid` streams the file (`?download=1`: as a download; ETag / 304,
  byte ranges (`Range: bytes=…` → 206 + `Content-Range`, 416 when unsatisfiable; always
  `Accept-Ranges: bytes`) for video seeking and PDF viewers, `private, immutable` caching, `nosniff`, a sandboxing CSP except for PDFs); `GET
  …/:aid/thumb` the thumbnail; `GET /api/shows/:id/storage` → `{usedBytes, limitBytes}` (Show settings shows
  it). **Types** (`checkAttachmentType` in `src/shared/attachments.ts`): PNG, JPEG, GIF,
  WebP (thumbnailed), PDF, MP4/MOV, plain text/CSV/Markdown, Word `.docx` (script sources); HEIC gets 415 "export as JPEG
  or PNG"; SVG/HTML and anything else 415. **R2 keys**: `shows/<showId>/<attachmentId>/
  <filename>`; thumbnail `shows/<showId>/<attachmentId>/__thumb`.
- **Thumbnails** are made **in the Worker on first request** with Photon
  (`@cf-wasm/photon`, Rust → WASM with a workerd build; bundled as a WASM module by the
  Vite plugin): longest side 320 px (`THUMB_MAX`), JPEG for JPEG sources, PNG otherwise,
  stored in R2 and recorded with `ShowDO.setThumbKey` (not an edit: no history, no version
  bump; clients derive the URL from the id). EXIF orientation is applied (`orient` in
  `routes/thumbnail.ts`), so a sideways phone photo's thumbnail is upright. Images
  already ≤ 320 px are served as their own thumbnail. The Worker decodes at most 4096 × 4096 px (`MAX_DECODE_PIXELS`, ≈ 64 MB;
  a Worker has 128 MB), so **the client scales bigger photos down before upload**
  (`resize.ts` `shrinkLargeImage`, the queue's `prepare`: PNG/JPEG/WebP over 16.7 MP →
  longest side ≤ 4096 px via `OffscreenCanvas`, `resizeTarget` in `shared/attachments.ts`)
  and sends the original dimensions (`originalSize` → the row's `custom.original_size`).
  The browser draws it upright (`imageOrientation: "from-image"`), so the re-encoded file
  needs no EXIF. GIFs and animated WebP are never resized (that would drop the
  animation); they upload as they are under the 25 MB cap. **Not every image has a
  thumbnail**: GIFs and animated images get their first frame only if Photon decodes
  them, and anything too large to decode (an unresized GIF, a raw API upload) or
  undecodable gets 404 from the thumb route. The client asks for `/thumb` only when
  `hasThumbnail(row)` (`selectors.ts`: `thumb_key` set, or known dimensions within
  `MAX_DECODE_PIXELS`); otherwise, or if the thumb fails to load, `Thumb` shows the
  original.
- **Client** (`features/attachments/`): `selectors.ts` (`attachmentsOf`, `thumbnailOf` =
  the first image, cached per map), `uploads.ts` (`UploadQueue`: client-side type/size
  checks, `prepare` (the resize above), reserve + PUT with progress through `putFile`
  (XMLHttpRequest), two at a time, optional `ready` promise), `state.ts` (the page's queue
  and the open lightbox; `useDeleteFile` deletes at once and offers Undo),
  `Attachments.tsx` (`Thumb`, `AttachmentStrip`, `attachmentColumn`, `AttachmentsField`,
  the lightbox and `AttachmentsHost`, mounted once in `ShowWorkspace`). Upload errors
  toast; empty files are refused before reserving. In the row panel (`AttachmentsField`,
  ux.md §Images) images show full width with a **caption** under each (`custom.caption`,
  the file name until set; editable: Enter or blur saves, Escape reverts; shown in the
  lightbox too), other files as a row; ↑/↓ reorder, × deletes.
- **Adding an attachment field to a table**: add it to `ATTACHMENT_FIELDS` (e.g.
  `surfaces: { images: { type: "attachment" } }`), give the tab's view object the files
  (`attachmentsOf(tables.attachments, table, id, field)`, in the ViewCache deps) and a
  column from `attachmentColumn({table, field, showId, files, recordId, editable})`, and
  list the key in `VIEW_FIELDS` (kind `text`: filters match file names; sort by count).
  The row panel shows it full width automatically; deletes cascade automatically.

## Units, formulas and surfaces (M3b: R11, R12, S2)

- **Units model** (`src/shared/units.ts`). A measurement is stored as a plain number of
  **meters** (field type `measurement`, SQLite REAL; the engine refuses negatives and
  non-numbers). Units (`m cm mm ft-in ft in`) are only for display and typing. The
  **active unit** is the view's `config.unit` override (only via Fields → **Unit
  override**, editors or a personal view's owner; the toolbar then shows a "View unit: …"
  chip; it's a view change like any other: a draft on a shared view) → the user's
  preference (`cuesheet.unit.<userId>` in localStorage: the toolbar's m / cm / ft-in
  toggle, which never touches the view, Show settings → My unit, or the calculator's
  toggle; `useUserUnit`/`setUserUnit` in `features/views/units.tsx`, live across grids
  and tabs) → the show's `default_unit` (the ShowDO `meta` row, via the `meta` op; Show settings →
  Show default, editors) → meters. `useViewConfig` resolves it and hands it to the
  columns (`withUnit`: `Column.unit` on measurement columns and length formulas), so
  cells, the row panel (History included: `formatStored(…, unit)`; pixel sizes `w×h`),
  filters and color rules all use it.
- **Parsing** (`parseLength(text, activeUnit)` → `{m}` | `{error}` | null for empty):
  `4.5` (in the active unit; ft-in: decimal feet), `4.5 m`, `450cm`, `1,200 mm`, `177in`,
  `14.75ft`, `14'`, `9"`, `14'9"`, `14' 9"`, `14' 9`, `14 ft 9 in`, fractions (`14' 9 1/2"`,
  `3/4"`), `1 m 20 cm`; smart quotes/primes are fine; negatives and lengths over 1 km
  (`MAX_LENGTH_M`) are errors.
  **Formatting**: m 2 dp, cm 1 dp, mm 0 dp, in 1 dp, ft 2 dp, ft-in to the nearest 1/8"
  (`FT_IN_DENOMINATOR`; `14' 9 1/8"`). `formatLengthParts` splits the number from the
  muted unit label the grid shows. `editLength` is the editor's starting text: precise
  (`14' 9.165"`, `1.3716 m`), so committing it unchanged is a no-op; lengths within
  `LENGTH_EPSILON` (0.02 mm) are equal (`valuesEqual(a, b, "measurement")`).
  **Pixel sizes**: `parsePixelSize` takes `1920x1080`, `1920 × 1080`, `1920*1080`,
  `1920, 1080`; stored as `{w, h}` (field type `pixel_size`, whole pixels 1–100,000).
- **Grid column types**: `measurement` (value: meters or null; cell = number + muted
  unit; typing accepts any format), `pixelsize` (`{w,h}` or null, shown `1920×1080`;
  sorts by area), `formula` (read-only; value is a formula `Value`; errors render as a
  red `#CODE` with the message as the tooltip; `resultType` number/text/measurement
  decides filtering and sorting; errors sort and filter as empty). Filters: kind
  `measurement` takes `> ≥ < ≤ is is-not empty`; the value is **saved with the unit it was
  typed in** (`qualifyLength`: "4" typed while viewing cm is stored "4 cm"; `14' 6"` as
  is), shown converted to the viewer's unit, and compared in meters
  (`measurementFilterMeters`; a bare number or unit-less text from older filters is
  meters), so one saved filter or color rule matches the same rows in every unit.
- **Refused input** (a negative or out-of-range length, a bad pixel size, a lens ratio of
  0): the grid keeps the editor open, marks it `aria-invalid` and says why in its status
  line (`parseError`); the row panel shows the reason under the field; the calculator
  under its input. Nothing is written. A `Column.parse(text) → {value} | {error}` overrides
  a column's parsing (the lens ratio column accepts `1.5` or `1.5:1`). Copying measurement
  and number cells copies the precise edit text (`copyText`), so pasting loses nothing.
  Commas in numbers only separate thousands (`ungroupNumber`: `1,200`); `1,5` is refused.
- **Limits** (server `FieldSpec` `min`/`minExclusive`/`max`/`integer`, checked by the op
  engine, and the same on input): lengths 0–1000 m, pixel sizes whole 1–100,000, lens
  ratio above 0 up to 100.
- **Adding a measurement field**: column `real(...)` in the DO schema + migration; `FIELDS`
  entry `measurement` in `tables.ts` (row type `number | null`, meters); a grid column
  `{type: "measurement", getValue: (v) => v.row.field}` whose edit op writes the number
  (null clears); a `VIEW_FIELDS` entry with kind `measurement`; importer: parse with
  `parseLength(text, headerUnit(header))`. Nothing else: units, filters and the toggle
  come from the view layer.
- **Formula language** (`src/shared/formula/`: `lexer.ts`, Pratt `parser.ts`,
  `evaluate.ts`, `index.ts` with the reference in its header comment; data-model.md
  §Formulas). `compile(source)` once → `run(compiled, record)` per row; `dependencies()`
  lists the fields and link paths read. A `FormulaRecord` is `{label?, get(name)}`
  returning a value, a `{records}` set for links, or undefined (→ `#NAME`). Values:
  numbers, text, booleans, lengths `{value, unit: "m"}`, pixel sizes, lists, errors
  `{error, code}`. Dimension rules: length ± length, length × or ÷ number → length; length
  ÷ length → number; anything else with a length → `#UNIT`. Blank operands make
  arithmetic blank. Errors propagate; nothing throws. Nesting deeper than 200 levels
  (brackets, calls, operator chains; measured without recursion) compiles to a `#DEPTH`
  error. `ROUND` rounds half away from zero after correcting binary error
  (`ROUND(1.005, 2)` = 1.01); more than ±20 digits is `#VALUE`. `ASPECT` snaps to 16:9,
  16:10, 4:3, 21:9, 32:9, 1:1, 2.35:1 within 1% (the closest), else `1.86:1`.
- **Computed columns**: built-ins are declared in code (`features/surfaces/formulas.ts`,
  `SURFACE_FORMULAS`: `ppi`, `pixel_pitch`, `aspect_ratio`, `throw_width`), computed per
  row when the tab builds its view objects (`computeSurface`, cached by the ViewCache on
  the surface and its parent) and shown as `formula` columns (`VIEW_FIELDS` gives their
  kind). They're sortable, filterable and usable in color rules like any column. There
  are no user-defined formula columns yet (M5, with custom fields).
- **Surfaces** (`features/surfaces/`): an ordered table (`order_key`, drag), `parent_id`
  (the engine refuses a parent that is the surface or one of its regions; deleting a
  surface nulls its regions' parent and drops its links), measurements `width`,
  `height`, `throw_distance`, numbers `pixel_width`, `pixel_height`, `lens_ratio`. The
  grid's **Pixels** column edits `pixel_width` + `pixel_height` together. Links
  `scenes.surfaces` (`scene_surfaces`) and `content.surfaces` (`content_surfaces`) show as
  **Surfaces** columns on Scenes and Content (`surfaceLinkColumn`/`surfaceLinkOps`) and as
  editable reverse columns on Surfaces (link/unlink from the scene/content side). The
  Parent picker leaves out the surface and its regions. `images` (attachments) and the
  gallery come with M3a: the Surfaces **Images** column and a "+ Surface gallery"
  preset. At ≤ 480 px the Channel column hides unless the view lists it
  (`narrowHidden` on `TableGrid`/`useViewConfig`); Name is 140 px wide. The importer warns
  about header units it doesn't know (read as meters) and about regions whose parent
  channel isn't in the file.
- **⌘K ranking** (`searchShow`): groups with an exact or prefix *name* match (or a cue
  number) come before groups with only partial text matches, so "C WALL" lists the surface
  before cues whose description mentions a wall; note bodies never count as names.
- **Calculator** (`Calculator.tsx`, math in `calc.ts`): physical size, pixel size and PPI
  (= pixel_width ÷ width in inches; blank until both pixel sides are set, in the grid's
  PPI/pitch columns too). One of the three is locked (lock buttons); editing
  another recomputes the third so the locked one stays: lock PPI + change width → pixel
  width follows; lock physical + change PPI → pixels follow; lock pixels + change PPI →
  size follows; editing the locked one acts as if the other stored one were locked.
  "Keep aspect ratio" scales the height with the width (pixels too). The locked PPI and
  the aspect ratios are captured when the lock / checkbox is engaged (`CalcRefs`) and
  every edit computes from them, so rounding to whole pixels never drifts (a 10-edit round
  trip returns exactly 1920×1080 / 4.5 m). Default lock: pixels for a region whose parent
  has a pixel size, else physical. Pixels round to whole numbers; a result outside the
  limits is refused with a message. "Use parent's PPI" (regions) fills the region's pixels
  from its size. The pixels-aren't-square warning allows 1%. Every change is one `update` op.
  **Units in the calculator**: it shows the grid's active unit (view override → your unit
  → show default), live, including toolbar toggles while it's open (`TableGrid` passes
  `{unit, viewUnit}` to `panelTabs`); its own toggle sets your unit, and says so when the
  view's override wins. Projector: throw distance + lens ratio →
  image width, plus the distance / ratio that fills the surface's width. A region shows
  its parent's canvas and its share of it.

## Script (M4a: R20, decisions 0004 and 0007)

- **Model** (`src/shared/script.ts`, DO migration `0006_script`). `scripts` (one per show;
  the engine refuses a second): `title`, `current_version_id` (used for Cue.page and
  printing). `script_versions`: `script_id` (cascade), `label`, `attachment_id` (the
  original file: an attachment on the version's `source_file` field), and server-set
  `imported_at`, `source` (pdf/docx/txt/ocr), `confidence`, `text_key`, `text_bytes`,
  `block_count`, `page_count`, `page_map` (`[{startBlock, page, label}]`), `stats`
  (counts by state right after re-anchoring), plus `position`. `cue_anchors`: `cue_id`
  and `script_version_id` (both cascade, immutable; unique together), `block`, `offset`,
  `length`, `quote`, `prefix`, `suffix`, `page` (derived), `state` (select seeded
  matched/moved/changed/missing/manual), `confidence`. The migration also seeds
  `cues.status` "Cut" (the resolve screen's Cut).
- **Where the text lives.** The extracted text of a version (`ScriptText`: `blocks`
  `{i, page, kind, text}` with 1-based physical pages, `pages` `{page, label,
  printed?: false}` (`printed: false`: no label found on the page; absent on older texts), `source`,
  `confidence`, optional `warnings`) is gzipped JSON in R2 at
  `shows/<showId>/script/<versionId>-<nonce>.json.gz` (`scriptTextKey`; a random nonce per
  import, so purging a deleted version's text can never hit a live one), **never in
  SQLite** (rows are capped at 512 KiB; snapshots stay small). `GET /api/shows/:id/script/versions/:vid/text`
  serves it as plain JSON (immutable, ETag). Its bytes count toward `shows.storage_bytes`;
  deleting a version queues the text in `pending_r2_deletes` (purged after 24 h, never
  restorable; `pendingFile` ignores those entries).
- **Routes** (`routes/script.ts`, registered in `shows.ts`): `POST /script/versions
  {versionId?, label, text, baseVersionId?, title?, clientId?}` (editors/owner; 8 MB max;
  the text is re-validated and normalized by `sanitizeScriptText`) stores the text, and in
  **one batch** (`ShowDO.mutateScript`, which drops anchors for cues deleted meanwhile)
  creates the script if needed, the version (`MutationContext.script` lets it write the
  server-set fields; clients get 403 creating versions and 400 writing those fields), makes
  it **current at once**, and creates one anchor per anchor of the base version (default:
  the previous current) from re-anchoring, including `missing` ones (position null, the old
  quote/context kept) → `{scriptId, versionId, baseVersionId, results, stats}` (201).
  A `versionId` that exists, or was ever a version (history, or text awaiting purge:
  `ShowDO.scriptVersionIdUsed`), gets 409.
  `POST /script/versions/:vid/reanchor {baseVersionId}` re-runs it: anchors in state
  `manual` on the target stay, others are updated or created, `stats` is rewritten
  (its `manual` count includes the kept ones). The
  original file: the client uploads it after the POST (`upload-url` with `{table:
  "script_versions", recordId: versionId, field: "source_file"}`; DOCX, PDF, text and
  Markdown are allowed types) and sends `update script_versions {attachment_id}` (the
  engine checks it's that version's own `source_file` file). Client: `api.createScriptVersion`,
  `api.reanchorScriptVersion`, `api.scriptText`.
- **Anchors through ops** (editors/owner). The engine doesn't have the text; it checks
  `block < block_count`, whole `offset`/`length` ≥ 0, confidence 0–1, one anchor per cue and
  version, and allows `block: null` only for `state: "missing"` (offset/length/page are
  then nulled). A create without a state is `manual`. `page` is always derived from `block`
  through `page_map` (a client value is replaced). **Cue.page**: an anchor created/updated
  on the current version sets its cue's `page` to the page label in the same batch;
  changing `scripts.current_version_id` re-derives it for every cue anchored in the new
  current version; deleting the current version makes the newest other version (highest
  `position`) current. Cues without an anchor there keep their page; a cue whose anchor
  there is `missing` (no position: unplaced, or skipped on the Resolve screen) has no page
  (`page` null, `currentPageLabel` → null; not current → undefined, no change). Deleting a cue deletes
  its anchors; deleting a version deletes its anchors and its file; deleting the script
  deletes everything. `show-state.ts` mirrors all of this optimistically
  (`scriptFollowUps`).
- **Anchoring engine** (`src/shared/script-anchor/`, pure, shared by Worker and client).
  Positions are in a version's **joined text**: block texts joined by one space
  (`joinBlocks`), so a quote survives reflow. `makeAnchor(text, block, offset, length)`
  (a selection; quote + ≤ 32 chars of context each side), `makePositionAnchor(text, block)`
  (LX/timecode/visual cues: the block's first words, ≤ 48 chars), `anchorPosition(text,
  anchor)` (joined span, page/label, per-block `segments` to underline, `exact`),
  `suggestSlot(text, {before, after})` (a block for a positional cue from its show-order
  neighbours' anchors), `diffPages(old, new)` (page statuses same/changed/new, removed
  pages, blocks inserted/deleted), `reanchor(old, new, [{cueId, anchor}])`, `anchorStats`.
  **Re-anchoring** (header comment of `reanchor.ts`): the old block's position is
  predicted in the new text through a patience diff of block texts (`mapBlocks`),
  interpolated between unchanged blocks; then 1. prefix + quote + suffix exact →
  `matched` (same printed page label and ≤ 3 blocks from the prediction, `NEAR_BLOCKS`)
  or `moved`, confidence 1; never on a line the diff pairs with another old line, and the
  anchor's own line (≥ 4 words), unchanged where it was, beats a farther copy; 2. **cut check**: the anchor's old blocks all unmapped with
  their unchanged neighbours now adjacent, or prefix and suffix meeting (or both in one
  block that no longer holds the quote) → `missing`, unless the quote (≥ 4 words,
  `MIN_MOVE_WORDS`) occurs exactly once elsewhere (then it moved: matched/moved, 0.9);
  3. quote alone, accepted (matched/moved by place, 0.9) only with one side of the
  context, or within `NEAR_BLOCKS` of the prediction, or as the sole occurrence of a ≥ 4
  word quote with no fuzzy match ≥ 0.8 near the prediction (an edited original beats a
  far exact copy); otherwise `changed` 0.6 (`CONFIDENCE_AMBIGUOUS`) with the occurrences
  as candidates; 4. prefix and suffix both found around a plausible span → that span,
  `changed`, confidence = its bigram Dice when ≥ 0.8, else 0.5; 5. fuzzy: bigram Dice
  within ±15% (`WINDOW`) of the prediction, then everywhere, ranked by score × (1 −
  0.1·min(1, distance/window)), accepted at ≥ **0.8** (`FUZZY_THRESHOLD`) → `changed`,
  confidence = the raw score, top-3 `candidates`; 6. one side of the context (≥ 8 chars,
  the side nearer the prediction) → `changed` 0.5, that span as the first candidate; 7. `missing` (`to: null`, fuzzy
  candidates even below 0.8). **Never someone else's line**: a span only in new blocks the
  diff pairs with *other* old blocks is never accepted as an exact or fuzzy match (only
  listed as a candidate). **An anchor still `changed` or `missing` on the base version stays
  flagged on the next** (`AnchorInput.unresolved`): found again it's `changed`, its
  confidence not raised (missing: at most 0.6). An anchor with no position (block < 0) searches without a
  prediction. Regression scenarios from the M4a review: `scenarios.test.ts` (fixture
  `scene.fixture.ts`). `normalizeText` (NFKC, curly
  quotes/primes → straight, all dashes → "-", zero-width/soft hyphens removed, whitespace
  collapsed) is applied to every block at extraction and to quotes when matching.
  Performance: nominal target 1,500 blocks × 150 anchors < 300 ms; measured ≈ 5–10 ms when
  lines are unchanged, 100–200 ms when every anchor needs the fuzzy search or is cut. The
  test runs on cold texts (joining and tokenizing included) and asserts < 600 ms with
  `retry: 2`, so a loaded CI machine doesn't fail it.
- **Extraction** (`src/web/features/script/extract/`, browser; no UI: M4b's dialog calls
  it). `extractScript(file, {pdfjs?})` → ScriptText, or `ScriptExtractError` with `code`
  `unsupported` / `unreadable` (damaged, password) / `no-text-layer` (a scan: no OCR yet) /
  `empty`, and a message for the user. **PDF** (`pdf.ts`; pdf.js's **legacy build**
  `pdfjs-dist/legacy/build/pdf.mjs` and its worker are lazy chunks, `?url` for the worker;
  unit tests pass the same build under Node): items → lines (same baseline, split at gaps
  over 4 font sizes) → page labels: every margin line (top/bottom 8%) that reads as a page
  number is a candidate (`pageLabelOf`: "14", "14a", "- 14 -", "Page 14", "I-3-14", "68-69",
  roman); `chooseLabels` (`extract/labels.ts`) picks per page the candidate of the form the
  labels share (`labelShape`: "#", "r-#-#"…; the form on most pages, weighted by how often
  it increases page to page), and among several the one that fits between its neighbours'
  labels (`compareLabels`, natural order); a page's only candidate is no label when the pages
  either side are plain numbers n and n + 2 and it isn't between them; so WG's p. 34 header "11.1.26   34" (a revision
  date with no "WG") labels as 34. A losing candidate on the label's baseline is dropped
  (header matter), others stay text ("3" as dialogue near the bottom). Margin lines
  repeated on half the pages (≥ 3 pages; digits → "#") are dropped as running headers, and
  so are their variants: a margin line in the same band (top / bottom) that starts with a
  running header (≥ 4 chars, with letters) and a space ("WG 10.21.26 (ALH new page)",
  "WG 11.6.26 pm" beside "WG 11.9.26") → blocks (new block on a gap > 1.45 × median line spacing, an indent
  change, and around headings, character names and parentheticals) → kinds
  (`classifyBlocks`: heading = the whole line ("ACT ONE", "SCENE 3: THE TRAIN", "No. 4 -
  VAMP"; no lowercase words after the keyword); character = a short caps name followed by
  a paragraph that isn't all caps, or by a caps (sung) line when the name itself doesn't
  look sung (`looksLikeLyric`: apostrophes, hyphens, OH/LA/…); direction = parenthesized /
  bracketed or ≥ 60% italic by font name; dialogue after a name (lyric when shouty or caps
  that look sung); caps that look sung elsewhere → lyric; else other); confidence = share
  of pages with text. **DOCX** (`docx.ts`, JSZip imported lazily + regex tokenizer, no
  DOM): text boxes (`w:txbxContent`, nested, and `mc:Fallback` copies) and tracked deletions
  (`w:del`, `w:moveFrom`) are stripped first;
  paragraph style names → kinds; Word's `lastRenderedPageBreak`s → pages (else hard page
  breaks, including one at the end of a paragraph; else 40 blocks a page with a warning,
  `FALLBACK_BLOCKS_PER_PAGE`). **TXT/MD** (`text.ts`): blank-line paragraphs, a
  character name on a paragraph's first line splits off, `--- page 14 ---` markers (label
  after "page") or form feeds, else 40 a page with a warning; Markdown `#` headings and
  `*italic*` lines (directions). Fixtures are generated in `extract.test.ts` (pdf-lib, JSZip).
- **Add pages** (`src/web/features/script/addPages/`): see "Script view". `diffPages` treats
  a new page whose blocks are exactly an old page's as "same" (repeated character names at
  page tops otherwise pair elsewhere and mark untouched neighbours "changed").
- **Tests**: `src/shared/script-anchor/reanchor.test.ts` (engine; synthetic scripts in
  `testing.ts`) and `scenarios.test.ts` (review regressions),
  `src/web/features/script/extract/extract.test.ts`,
  `src/web/lib/show-state-script.test.ts`, `test/worker/script.test.ts`,
  `e2e/script-import.spec.ts` (API import of `e2e/fixtures/script.txt`) and
  `e2e/script-extract.spec.ts`: **extraction in Chromium** through the dev page
  `/dev/script-extract` (`pages/dev/ScriptExtractDevPage.tsx`: pick a file, see the
  ScriptText as JSON), a generated PDF (pdf.js + worker, running header, labels) and DOCX.

## Script view (`src/web/features/script/`, R20)

- **Contract with the data/anchoring engine** ("Script" above). Everything here imports
  script types and engine helpers from `contract.ts` only: re-exports from
  `src/shared/script.ts` and `src/shared/script-anchor` (`makeAnchor`,
  `makePositionAnchor`, `anchorPosition`), `extractScript` (loads `./extract` on demand),
  and `CueAnchorRow`: the stored anchor row normalized for the UI (`normalizeAnchor`:
  `block` -1 when it has no position, empty strings for null text, cached per row).
- **Data access** (`source.ts`): a `ScriptSource` (`getSnapshot` → scripts / versions /
  anchors maps; `apply(cueOps, anchorOps)` = one batch; `importVersion`; `setOriginal`;
  `fetchText`), over the store's tables and `api.createScriptVersion` / `api.scriptText`;
  component tests inject their own. `ScriptSourceProvider` is mounted once in
  `ShowWorkspace`. Anchor ops are store ops on `cue_anchors`; the client never sends
  `page` (the server derives `cue_anchors.page` and `cues.page` from `block`). Hooks: `data.ts`
  (`useScriptText`, `useVersionAnchors`, import results kept in sessionStorage for the
  Resolve screen).
- **Import** (`ImportPanel.tsx`): pick/drop → `extractScript` in the browser → preview
  (pages, blocks, confidence, first page, the extractor's warnings; OCR or confidence < 0.8
  shows a warning with guidance) → label → Import. Size checks before anything is sent:
  text over the route's 8 MB (`MAX_SCRIPT_BODY_BYTES`, `src/shared/script.ts`) is refused
  with a message (`textTooBig`); an original over 25 MB is not uploaded (a note says so;
  the text still imports, `originalTooBig`). Then: POST the version first (the server creates it, current,
  and re-anchors the previous version's cues), then upload the original through the
  attachments pipeline (`{table: "script_versions", recordId: versionId, field:
  "source_file"}`) and `update script_versions {attachment_id}`. A failed upload leaves
  the version without its original ("Attach original…" / "Retry" with the kept file /
  "Retry with a file…").
- **Reader** (`Reader.tsx`, `ScriptBlocks.tsx`): pages virtualized (react-virtual), each
  a grid of gutter (page label) | text column (~70ch) | margin. Blocks render by kind;
  each is `[data-block=<i>]` with its text alone in `[data-text]` (selection offsets rely
  on it). Keys outside inputs: j / PageDown, k / PageUp, `/` find, `g` go to a page label
  (`ReaderChrome.tsx`: the navigator, find / go-to bar and keys, shared with the PDF view).
  A sticky header shows the page **at the middle of the visible script**; the list ends
  with a viewport of padding (`paddingEnd`) so any page, the last included, scrolls to the
  top; clicking its "Page 12 · 1 of 3" opens the go-to bar. At ≤ 600 px: one column,
  markers become badges in the text that expand on tap (Open / Show in list).
- **Navigator** (`ScriptNavigator` in `ReaderChrome.tsx`, both views; 240 px, behind a
  "Navigate" toggle below 900 px, closing after a jump): a "Jump to page" field (Enter;
  the readers' `findPage`, as the `g` bar; "No page …" as `role=alert`), Scenes + Changed
  pages (`navTop`, own scroll, ≤ 40%), **Cues** (`nav-cues`, own scroll) and the PDF
  view's children ("Not on a page"). No page grid any more. Cue rows come from
  `cueNavRows` (`cueNav.ts`): `ReaderProps.cueOrder` (= `state.order.cues`, show order;
  sections skipped), `matchesMarker` (the filter), callout `markerText`, page label of
  the cue's placed anchor (null: "—", `data-placed=false`). A click calls
  `ReaderProps.onFocusCue` → `ScriptPage.focusCue` → the usual `focusRequest` (scroll +
  flash, or `onFocusMissing`'s toast). Rows on the current page get `data-here`, the
  panel's cue `aria-current`; `CueList` scrolls only itself to the first `data-here` row
  when that changes (and to the panel's cue), unless the user wheeled / touched / clicked
  / typed in the list in the last 3 s. `CueList` and `CueItem` are memoized (the readers
  re-render every scroll frame), so keep `onCue` and the rows stable.
- **Markers** (`Marker.tsx`, `markers.ts`): `Q 14.22` + a reference badge only
  (`markerBadge`: LX 117, SQ 12, TC 1:00:00; never the bare type LINE / VISUAL / FOLLOW…,
  which the tick / underline shows; `triggerBadge` keeps every type, for the SM cue sheet)
  + the **callout** (`markerText`: the SM call, brackets dropped (`smCallText`), else the
  trigger text (a Line cue's quoted; LX/SQ/TC's is in the badge), else the description),
  shown in full: it wraps and the marker grows (min height `MARKER_HEIGHT`); the hover
  title / aria-label add the description (`markerTitle`). Positioned at their block's
  measured top and pushed down when they'd overlap (`stackMarkers`, with each marker's
  **measured** rendered height: `Page` measures the margin's markers too); markers on one block stack by offset, ties in show
  order (`anchorsByBlock(anchors, orderOf)`: the cue's `order_key`), in the reader and
  the print. Color: status by default, or trigger type / none
  (per user and show, localStorage). Open-notes dot, ⚠ for `changed` / `missing`. Line
  cues (trigger Line, or none) underline their quote (`quoteRanges` via the engine's
  `anchorPosition`, so a quote may run onto the next lines; `segmentText`; hovering a
  marker highlights it); other cues are positional (`isPositionalCue`: LX, timecode,
  visual…) and get a tick; their anchor's quote is just the block's first words. `missing` anchors aren't drawn. The filter bar
  (status / assignee / trigger) is `?filter=` (`filters.ts`), shared with the print; the
  LX/SQ toggle adds faint labels for the cue's `lx_cue` / `sq_cue`.
- **Placing** (`PlacePopover.tsx`, `placement.ts`; editors on the current version only):
  a text selection (`rangeToSpan` → `{block, offset, endBlock, endOffset}` → `spanAnchor`;
  a selection over several lines is one quote, "Quote covers 2 lines"; selecting only a
  character name offers "Use the next line"), a click in the margin (`makePositionAnchor`
  for the block at that height), or the keyboard (lines take focus: click one, ↑/↓ between
  lines; **Enter** = a position at that line, **Shift+Enter** = the whole line as the
  quote; focus returns to the line when the popover closes) opens the popover: **New cue** (number from
  `suggestCueNumber` between the nearest anchored cues before/after in script order;
  scene of the cue before, else after; created right after it in show order, else before
  the next; trigger Line + the selection, or LX / Timecode / Visual for positions) or
  **Attach existing cue** (RecordPicker over cues; moves the cue's anchor if it has one;
  a cue with no trigger type gets one). Dragging a marker onto another block updates its
  anchor: a positional cue moves to the line; a Line cue keeps its quote when that line
  contains it, otherwise `MoveDialog` asks (never silently): **Make this a positional
  cue** (LX / Timecode / Visual) or **Re-anchor on this line and update trigger text**.
  All placements are state `manual`, one batch with their cue ops.
- **URL state** (opening the tab without one, or reloading the one you left, restores your
  page instead: "Scroll memory"): `?cue=` scrolls to the marker and flashes it (the cue list's parameter,
  so "Show in script" / "Show in list" round-trip; clicking a marker writes it);
  `?version=` reads an older version read-only (its own anchors); `?resolve=<versionId>`
  is the Resolve screen for that version (pinned: `1` means current). "Show in script": the cue grid's row menu, the cue panel's **Script**
  tab (`ScriptTab.tsx`: state, page, quote in context), ⌘K. A marker's ⋯ menu: Open cue,
  Show in list, Remove from script.
- **New version** (`resolve.ts`, `ResolveScreen.tsx`): the import's results give the
  report ("1 matched · 0 moved · 1 changed · 2 missing") and the Resolve list
  (`buildResolveItems`: results when this tab imported it, else the anchor rows); each
  item shows the old text around the old anchor and the new page at the best guess
  (other guesses as chips). Accept / Place (select text, or click a line for its start) →
  anchor state `manual`; for a Line cue, "Update trigger text to the new line" (on by
  default when the quote changed) also writes the new quote to `trigger_value`; Cut → cue status "Cut" (seeded by DO migration `0006_script`)
  and its anchor deleted; Skip → the cue is left unanchored (a guessed anchor becomes
  `missing` with `block: null` and gets its previous version's quote and context back; Accept
  is how to keep a guess). Cues still without a placed anchor are the reader's **Unplaced** tray; the cue
  list's number cell warns about `changed` / `missing` anchors (`anchorWarnings`, a
  **dashed** underline: `CellDecoration.warningStyle`, unlike the wavy duplicate warning).
  **Several people at once**: the list re-checks every pending item against the live
  anchor and cue (`resolvedBy`): accepted / placed / re-matched, cut, or removed by
  someone else → "Resolved by <member name, else someone else>" (the item keeps the user
  id; unknown ids refetch the member list), and each action re-reads the live anchor
  first and refuses with a toast when it's no longer `changed` / `missing` (writes in
  flight from this screen don't count). **A newer version** imported meanwhile: the
  screen is keyed by its version and stays on it, with "A new version (v3) was imported
  by …; your list is for v2", actions hidden, and **Switch to v3**.
- **Add pages** (`addPages/`, lazy chunk with pdf-lib): the header's **Add pages…**
  (editors; always shown, the panel explains and offers "Import new version…" when the
  current version's original isn't a PDF). Replacement / inserted pages for the **current**
  version, PDF only. `read.ts`: each dropped PDF → pages with label + first line(s)
  (`pdfPageSummaries`: the extractor's own label logic, `preferShape` = the current labels'
  form, since one page has no sequence; margins skipped for the first line) and a pdf.js
  thumbnail; pdf-lib opens it first and refuses encrypted files (`MergeError`). `plan.ts`
  (pure): base pages = the current text's `pages` (physical index, label; text-less PDF
  pages aren't targetable and stay put). Proposal per incoming page (`proposeAction`):
  same label → Replace; combined incoming "45-46" → replaces 45 and 46 (`labelRange`: two
  numbers, second ≤ 4 more); a number a combined base page covers ("68" vs "68-69") →
  replaces it (warning when the new pages don't cover its whole range); else Insert after
  the greatest label below it (`compareLabels`); no label / nothing below / a label
  (or insertion point) several base pages share → "choose"; pages with `printed: false` are
  never matched.
  `checkPlan` blocks Apply on rows to choose, two active rows with the same label, a page
  replaced and removed, nothing to do. `mergeOrder`: base pages in order, replacements at
  their first target, inserts after their page (-1 = first), rows sharing a place in label
  order, removals dropped. Version label default `Pages 138, 139a, 140 (removed 45)`
  (`defaultVersionLabel`, editable; lists shortened to fit `MAX_LABEL_LENGTH`, 100). **Preview** fetches the current original
  (`attachmentUrl`), merges with pdf-lib `copyPages` (`merge.ts`, `mergePdf`), and runs the
  normal `extractPdf` over the **whole merged PDF** (so running headers / labels come out as
  for a full import; a single replacement page's own header only strips this way), with
  ImportPanel's `textTooBig` / `originalTooBig` / low-confidence checks and the revised
  labels (`diffPages` vs the current text). **Import** = ImportPanel's path:
  `source.importVersion({…, baseVersionId: current})`, upload the merged PDF as the
  version's `source_file` ("<original stem> (<label>).pdf") and set `attachment_id`, then
  `onImported` (report, Resolve). No server change. The panel is keyed by the current
  version (someone else's import meanwhile resets it), but stays on its base during its own
  import (`onImporting`). Tests: `addPages/plan.test.ts`,
  `merge.test.ts` (pdf-lib base + packets through the real extractor),
  `e2e/script-add-pages.spec.ts`.
- **Revised marks**: `useRevisedPages(text, prevVersionId, label)` (`data.ts`): pages
  changed or new vs the version before **by position** (the base a version was re-anchored
  from isn't stored), `diffPages` once per pair of texts (WeakMap cache). Text view: a
  "Revised" tag with the version's label in the gutter; PDF view: a tag at the top centre
  of the sheet (`revised-tag`); both: the sticky header says "Revised · <label>" for the
  current page (`header-revised`; a jump puts the page top under the header) and the
  navigator lists **Changed pages** (`nav-changed-pages`, buttons with `data-revised`).
  Calling-script print: the page label / running header (text layout)
  and the top of the margin (PDF layout), `print-revised`.
- **PDF page view** (`pdf/`, decision 0008): the default for a version whose original
  (`attachment_id`) is `application/pdf`; a toolbar toggle **PDF pages | Text** (pref
  `cuesheet.scriptView.<user>.<show>`, zoom in `cuesheet.scriptZoom.…`: `"fit"` or a
  scale). `PdfReader.tsx` (lazy chunk) → `PdfPage.tsx` per page: pdf.js canvas + its
  **TextLayer** (spans tagged `data-item` = the text item's index among items with a
  `str`, i.e. `textDivs` order), an SVG overlay (`MarkShapes`) and the cue margin (230 px;
  64 px numbers-only ≤ 600 px). Pages are virtualized with sizes known up front (no
  measuring: `tops` from page heights × scale), canvases drawn only for mounted pages,
  re-drawn on zoom (reading position kept). `pdfDocument.ts`: fetches the attachment,
  parses it, reads every page's text (`readPdfPages`), caches the last 3 documents and a
  glyph map per stored text. **Mapping** (`pdfMap.ts`): `layoutPdfTraced` re-runs the
  import's layout recording each block character's (item, char) (`normalizeTextTraced`
  in `shared/script.ts` keeps it through `normalizeText`), `alignBlocks` matches the
  stored blocks (by index when identical, else searched per page), `anchorGeom` → one
  underline segment per line + the start glyph (`stale` when the text ≠ quote),
  `selectionSpan` (text layer → `Span` for `spanAnchor`, snapping off page labels and
  headers), `pageLines`/`lineAt` (margin click / drop → the line at that height;
  `makeLineAnchor` = a positional anchor at a line *inside* a block). Character x inside an
  item: `canvasMeasure` (the text layer's own canvas measurement). **Marks**
  (`pdfMarks.ts`): Line cues (and cues with no trigger type) underline their quote; the
  others (`isPositionalCue`) get a tick and a dashed GO line just above their line plus a
  **label on the leader**: `leaderLabel` = `markerBadge` + `markerText` (the same callout
  as the text view, in full), wrapped in code (`wrapLines` with `labelMeasure`, the label
  font on a canvas; `entryLines`) so heights are arithmetic: a label of n lines grows its
  entry **upward** by n−1 × `LABEL_LINE`, its last line on the leader at the trigger's
  height, the number box beside that line (`MarkLayout.extra`). The print does the same
  in points (SVG `<tspan>` per line). Margin entries stack without overlaps
  (`layoutMargin`: pushed down, then pulled back up from the page bottom). Number = link
  to the cue list (`actions.onShowInList`), label → the cue panel, ⋯ → Open cue / Show in
  list / Remove from script; entries drag onto a line (`placement.move(id, block,
  lineOffset)`). `missing` anchors and anchors whose block isn't in the PDF are listed in
  the navigator ("Not on a page"). Colors: paper tokens `--paper-<color>-ink/-bg` (the
  sheet is white in both themes). Test hooks: `pdf-view`, `pdf-reader` (`data-scale`),
  `pdf-page` (`data-page`, `data-rendered` once canvas + text layer are drawn at the
  current zoom), `pdf-text`, `pdf-marker` (`data-cue`/`-anchor`/`-positional`/`-warn`/
  `-flash`), `pdf-cue-number`, `pdf-marker-label`, `pdf-underline` (`data-anchor`),
  `pdf-tick`, `pdf-leader`, `g[data-anchor][data-hot]`. Keyboard line placement
  (Enter / Shift+Enter) is the text view's only.
- **Roles**: viewers and commenters read (no popover, no drag, no import / resolve).
- **Tests**: `pdf/pdfMap.test.ts` (a pdf-lib PDF through pdf.js's Node build: every block
  character maps to its glyph, alignment fallback, multi-line / positional / missing /
  stale anchors, selections, lines, `buildMarks`), `pdf/pdfMargin.test.ts` (stacking,
  labels, `wrapLines`), `e2e/script-callout.spec.ts` (a long SM call in full, no type
  badge, no overlaps: text view, PDF view and both prints), `e2e/script-pdf.spec.ts` (import a PDF, place by selecting PDF text, underline
  position, number → list → "Show in script", positional label, remove, print);
  `markers`, `placement`, `resolve` (unit), `Reader`, `rangeToSpan`,
  `ResolveScreen` (dom), `e2e/script.spec.ts` against the real engine (TXT fixtures
  `e2e/fixtures/script-v1.txt` / `-v2.txt` with `--- page 12 ---` markers: v2 rewrites
  one line, deletes one and inserts a paragraph).

## Print layouts (`src/web/features/print/`, R21)

- Routes under `/shows/:id` that render without the workspace chrome (ShowWorkspace
  returns just the outlet for paths containing `/print`). `PrintShell` forces the light
  theme by setting `<html data-theme="light">` while mounted (restored on leave, never
  stored), adds a screen-only toolbar (Back, Print / Save as PDF → `window.print()`) and
  the header (show, title, version / view, date).
- **Calling script** (`CallingScriptPrint.tsx`), `/shows/:id/script/print?version=&filter=&go=`:
  one table per script page whose `<thead>`/`<tfoot>` repeat on every printed sheet (the
  running header "show · version · Page 14 · date" and a footer; the page-top header is
  screen-only), each block beside its markers (status colors); a page break after each
  page but the last (no trailing blank sheet); body 11 pt in print. **GO emphasis** (on
  by default, `?go=0` off): a small "GO" tag and a bold cue number. Portrait. From the
  script header's **Print calling script** (keeps the filter) or ⌘K. **`?layout=pdf`**
  (a PDF original; the PDF view's link adds it; a Layout select switches):
  `PdfCallingScript.tsx` (lazy), one sheet per PDF page: the page rendered at 2.5× to a
  PNG (one at a time, `data-ready` on `print-pdf` when all are done) inside an SVG in
  points with the same `MarkShapes` and the margin numbers/labels as vector; running
  header/footer and "Page N of M" from `PrintShell`. Cues whose line isn't on any PDF page
  are listed on a last sheet (`print-pdf-unlocated`).
- **Print view** (`PrintTable.tsx`), `/shows/:id/print/<tab>?view=<id>`: `TablePrintRoute`
  renders the tab's own component inside `PrintModeContext`; `TableGrid` and `CueGrid`
  build their saved view as usual (`useViewConfig`, which now also returns `viewId`) and
  return `<PrintTable>` instead of the grid: the view's visible columns
  (`formatValue`), groups, filters, live sort (`sortRows` within each group, like the grid and
  the CSV export) and color rules (`rowColors`); counts leave out section dividers. Each group is its
  own table with the group title and column headers in `<thead>`, so they repeat on every
  printed page. Landscape by default (`@page { size }` from `PrintShell`'s
  `orientation`; a Sheet toggle, `?orient=portrait`); number-like columns (cue number,
  page, LX/SQ, timecode, numbers, lengths) never wrap; 13 px on screen, 10.5 pt printed.
  The toolbar's **Print** link and ⌘K "Print this view". Toggles on print pages keep
  local state (the URL follows), since a control bound only to the URL snaps back while
  the router applies it.
- **SM cue sheet** (`cueSheet.ts`), `/shows/:id/print/cues?layout=cuesheet`: cue, page,
  SM call / trigger (`smCall`: the SM call, else the trigger badge plus a Line / Visual
  cue's text), LX, description; every cue by scene (not the view's filter); big type.
  From the cue list's **Cue sheet** link, the print page's "SM cue sheet instead", or ⌘K
  "Print SM cue sheet".
- **Presets** (`print/presets/`, M5b), `/shows/:id/print/<tab>?preset=` (dispatched by
  `TablePrintRoute`; `printPresetUrl` knows every layout, the older two included):
  **Notes by person** (`notes?preset=by-person&session=&person=&breaks=1`: a group per
  assignee by name, a note under each of its assignees, Unassigned last; open first, then
  cue order, then oldest; a tick box column; type chips as text; `breaks=1` a page per
  person) and **Notes by cue** (`preset=by-cue`: cue headings in show order, a note under
  each of its cues, "No cue" last); `session` absent = all sessions (pure logic in
  `presets/notes.ts`). **Distribute notes** (by person): per assignee a `mailto:` (their
  People email; subject "<show> notes – <session>"; the notes as text, shortened
  (and saying so) to keep the whole encoded link within 2,000 characters (`MAILTO_MAX`); plus that person's own share link (`options: {session, person}`, enforced
  by the server) when this browser knows one; editors create the missing ones there, one
  per recipient, each remembered as it's made so a retry makes only the rest) and "Print only theirs". Numbers (cue, P) never wrap (`data-num`). **Content list** (`content?preset=content`: small thumbnail, name, current
  version, status, scene, cues, surfaces; by scene) and **Surface sheet**
  (`surfaces?preset=surfaces`: a card per surface with its image, size in m and ft-in,
  pixels, PPI, aspect, regions). ⌘K: "Print notes by person/cue (<current session>)",
  "Print content list", "Print surface sheet".
- **Running header/footer**: `PrintShell` emits `@page` margin boxes (`pageRule`): top
  left the layout title, bottom left show · session · date, bottom right `"Page "
  counter(page) " of " counter(pages)` (Chromium ≥ 131 draws them; `running={false}` for
  layouts with their own header, like the calling script). `e2e/print-presets.spec.ts`
  checks them in a real PDF (`page.pdf()` + pdf.js). At ≤ 600 px screen previews wrap
  instead of scrolling sideways.

## Share links (M5b, R23)

- **Model.** D1 `share_links` (migration `0005_share_links_auth`; M5a has `0004`): `id`,
  `show_id`, `token_hash` (SHA-256; the token itself is shown once), `kind` (`view`: the
  live table; `print`: a print layout), `table`, `view_id` (a *shared* view of that table;
  a view link without one is given the table's shared default at creation), `preset`
  (`SHARE_PRESETS` in `src/shared/share.ts`: calling-script, cuesheet, by-person, by-cue,
  content, surfaces), `options` JSON (`{session, person, orient}`; session/person only for
  notes presets, **enforced by the server**), `label`, `created_by`,
  `created_at`, `expires_at`, `revoked_at`, `last_used_at`. Editors and the owner:
  `GET/POST /api/shows/:id/share-links`, `DELETE …/:linkId` (revoke: sets `revoked_at`,
  `ShowDO.disconnectShare(linkId)` sends `revoked` and closes its sockets with 4003),
  `POST …/:linkId/regenerate` (live links only: revokes it and creates a link with the
  same target, options, label and expiry; the token is shown once, so this is how a lost
  or leaked link is replaced). **A view link shows the whole table** (live), not just the
  view's filtered rows (the view shapes the rendering on the client); the Sharing UI says
  so, and row-level scoping is an open question for a hardening pass.
- **How a viewer gets in** (`routes/share.ts`, `auth/share-auth.ts`). `/s/<token>` (the
  SPA, `features/share/SharePage.tsx`) calls `GET /api/share/:token` (no auth;
  rate-limited on failures per IP; 404 unknown, 410 revoked/expired; `X-Robots-Tag:
  noindex`), which returns the show and the link's target and sets an HttpOnly cookie
  `cs_share=<token>; Path=/api/shows/<showId>`. On `/api/shows/*`,
  `requireAuthOrShare` (replaces `requireAuth` there) admits that cookie as a **share
  principal** on exactly these GET routes: the show, `/snapshot`, `/ws`,
  `/attachments/:aid(/thumb)`, `/script/versions/:vid/text` (`SHARE_ROUTES`); any other
  route of that show is 403 ("Share links are read-only"), other shows 401.
  `requireMembership` then sets role `viewer` and `c.var.share` (a `ShareScope`) and a
  stand-in `c.var.user` (`share:<linkId>`). A member's own session wins over a share
  cookie; a signed-in non-member with one is a share viewer. `shareResourceGuard` 404s
  files not on rows of the link's table, files in custom attachment fields
  (`attachmentInScope`; also kept out of the snapshot and ops), and script text for non-calling-script links.
- **Scope** (`shareScope` in `src/shared/share.ts`, applied by `src/worker/share-filter.ts`
  in the ShowDO): the link's table plus the tables its grid labels links from (`RELATED`:
  cues → scenes, content, content_versions, persons; never notes unless the link is for
  notes), `views` (only the one view), `attachments` (only on the table's rows); presets
  have their own table lists (`PRESET_TABLES`). `snapshotForShare(scope)` empties every
  other table (unknown/new tables too), drops joins between tables out of scope and their
  select options. **Rows are scrubbed** (`scrubRow`): no user ids (`created_by`,
  `updated_by`, `completed_by` → ""/null), people as `{id, name, role}` everywhere except a
  People link (which keeps group and custom fields), and never `email`, `phone`,
  `organization`, `user_id`. **Notes presets** (`scope.notes`) see only notes of their
  session and, with `options.person`, assigned to that person (joins cut to match). A
  share socket (`X-Cuesheet-Share` header with the scope; tagged `share:<linkId>`,
  attachment `share`) gets each batch through `filterOps` (no personal views; out-of-scope
  ops dropped; fields scrubbed; attachment deletes only for its table's files, found via
  `pending_r2_deletes.row`; possibly an empty `ops` message so versions stay gap-free).
  **M5a data**: custom field definitions, custom tables/rows and shot lists are in no
  scope (lookups included, so they can't reach tables outside the link's scope; a Shots
  link sees shots, shot lists, content and talent as name + role), and row `custom`
  values are never sent (attachments' `custom` file metadata excepted). A
  batch touching notes or people sends a notes preset's sockets `{type:"version"}`
  instead, so they refetch their filtered snapshot. **Expiry**: `scope.expiresAt`; expired
  share sockets are closed before every broadcast and by the DO alarm (one alarm shared
  with the R2 purge, set for the earliest expiry when a share socket opens). **Adding a table:** decide whether share links of which tables may see it
  (`RELATED` / `PRESET_TABLES`); by default they don't.
- **The page** renders the target on a normal `ShowStoreProvider` (the share cookie makes
  the snapshot/socket/file URLs work unchanged), with a viewer `Workspace` and
  `ShareContext` (`features/share/context.ts`): a `view` link is the tab's component in
  print mode (`PrintTable`) keeping the viewer's theme, with "Live", the theme toggle and a
  read-only row expand (`share-open-row` → `share-row-details`, live); a `print` link is the
  layout (light). No Back link, tabs, panels or presence names. The target's URL
  parameters (`view`, `layout`, `preset`, `session`, `person`) are put in the URL (the
  link's values win); the session/person pickers hide when the link fixes them. At
  ≤ 600 px wide tables scroll in their own box and drop fixed column widths, so the page
  never scrolls sideways. When the socket
  is refused/revoked the page re-resolves and shows the 404/410 page (`share-gone`).
- **Show settings → Sharing** (`show/ShareSettings.tsx`, editors and owner): pick a shared
  view (live or "as a print layout") or a print layout, session (notes presets), expiry,
  label → the link once (`share-scope-note` states what it shows); the list
  says who made each (`createdByName`, also for people since removed); Regenerate / Revoke
  per link. This browser remembers the links it made (`ShareSettingsTokens.ts`,
  `cuesheet.shareLinks.<showId>`) to copy again and for "Distribute notes"; revoking
  forgets it. The owner's **Download backup** is its own section (Show settings → Backup).
- **Distribute notes** mints one by-person link per recipient (`options: {session,
  person}`), so each email's link shows only that person's notes for that session.
- **Resolve failures** count against the IP; a revoked/expired link at most once per link
  per hour (`recordFailureOnce`), so its old viewers reopening it don't lock their office out.

## Account security (M5b, R24)

- **Rate limiting** (`auth/rate-limit.ts`): a sliding-window log in D1
  `rate_limit_events(key, at)`; **failures only** are counted (wrong password, unknown
  email, bad invite / reset / share token). A `Limit` is a key with its windows (a bare
  key: `DEFAULT_WINDOWS`, 10 a minute and 50 an hour). Sign-in (`loginLimits`):
  `login:emailip:<email>|<ip>` 10/min + 50/h (so nobody can lock an account out from
  elsewhere), `login:email:<email>` 100/h, `login:ip:<ip>` 50/h; a success clears the
  email+IP key, a reset clears the email's keys (no LIKE: D1 caps LIKE patterns at 50
  bytes). Others: `invite:ip:`, `reset:ip:`, `share:ip:`, `email-change:ip:`,
  `password:user:<id>` (password change and email change share it), and
  `email-change:user:<id>` (every confirmation email counts: 5/h, 20/day). Over a limit: 429 + `Retry-After` (seconds until the window has
  room) and a message that says nothing about the account. The IP is
  `CF-Connecting-IP` ("unknown" locally, so tests set it). Every function takes `now`, so
  tests move time by passing it (or by aging rows). IPv6 is keyed by its /64
  (`rateLimitIp`). **Password checks use `takeAttempt`**: it counts the attempt first and
  `release`s it on success, so a burst of parallel guesses can't outrun the limit.
- **Known devices** (`auth/device.ts`, D1 `known_devices`, migration `0007`): a browser that
  has been signed in to an account carries `cs_device` (HttpOnly, `Path=/api`, a year,
  renewed at most daily; D1 has its SHA-256 per account; one cookie per browser, any number
  of accounts). For that account's sign-in, `login:device:<email>|<id>` (10/min + 50/h)
  replaces `login:email:<email>`, which anybody can run up; the email+IP and IP limits
  still apply. Set by everything that creates a session, and by `GET /api/me` (each page
  load) for browsers signed in earlier; the token is derived from the session's, so
  parallel loads agree. Signing out keeps it; "Sign out everywhere" and a password change
  forget the account's other devices, a reset all. A new way to sign in must call
  `rememberDevice`. Not in backups; expired rows go with the weekly prune.
- **Sessions** slide: 30 days (`SESSION_TTL_MS`), and a session used more than a day after
  its last extension gets 30 fresh days and a re-sent cookie (`sessionOf` in
  `auth/middleware.ts`, `maybeExtendSession`). `POST /api/auth/logout-all` deletes every
  session of the user and `disconnectUser`s them in all their shows ("Sign out
  everywhere" in the header's ⋯ menu, `components/AccountMenu.tsx`, and on `/account`).
- **Profile** (`routes/me.ts`, `/account` "Account" card). `PATCH /api/me {name}` (the
  invite-accept rule, `cleanName`: trimmed, 1–200) → `{user}`; open sockets' presence
  names follow at once (`ShowDO.notifyName` in each of the user's shows). **Login email**:
  `POST /api/me/email {newEmail, currentPassword}` (wrong password 400 + rate limit, own
  address 400, another account's 409) stores a link in `invites` (kind "email",
  `user_id`, 24 h; a TS enum value, no migration) and emails `/confirm-email/<token>` to
  the NEW address → `{pending: {email, expiresAt}, emailed, message?}`. The link is never
  returned: `emailed: false` + `message` when email is off or the send failed (it stays
  pending). A new request or `POST /api/me/email/resend` revokes the earlier link;
  `DELETE /api/me/email` cancels; `GET /api/me/access` has `pendingEmail`. Confirming
  needs no session: `GET`/`POST /api/email-changes/:token` (the page confirms on a
  button); one D1 batch moves the email only while the link is open, and the unique index
  on `users.email` is the "still free?" check (409, link stays pending). The old address
  gets a notice; sessions are kept. **Dev outbox**: in `vite dev` and the e2e build
  (VITE_DEV_PAGES=1), mail not sent for lack of a key is kept in memory for admins at
  `GET /api/dev/outbox?to=` (how `e2e/account.spec.ts` follows the link); production
  builds compile it out (404).
- **Password change** `POST /api/auth/password {currentPassword, newPassword}` (≥ 10;
  wrong current → 400, rate-limited): keeps this session, deletes the others and closes
  their sockets (`disconnectSession` per session id). **Admin reset links**:
  `POST /api/admin/password-resets {email}` → `/reset/<token>` (24 h, stored in `invites`
  with `kind` "reset" and `user_id`; plain invites have kind "signup", email changes
  "email"; none can be used as another kind), `GET/POST /api/password-resets/:token` (sets the password, signs
  out everywhere, signs in, clears the login lock). Page: `pages/ResetPasswordPage.tsx`;
  the form is on the Shows page for admins. **A new password, reset or changed, ends the
  account's other reset links and its pending email change** (`revokeAccountLinks`).
- **Invites** (`routes/invites.ts`) carry a show (`show_id` + `role`) or a team (`team_id`
  + `team_role`), never both (400), or neither (an admin's plain sign-up). `POST
  /api/invites {email, showId?, role?, teamId?, teamRole?}` → `{id, email, path,
  expiresAt}`: admins anyone anywhere (404 for a missing show/team); everyone else only
  where they may add people, up to their own role (403 otherwise, also for a show or team
  they can't see). It answers the same **200** whether or not the email has an account
  (only the invite's own page tells whoever holds the link: `hasAccount`); the one-step
  `…/people` routes do tell (see "Teams"). **Accepting with an existing account**
  (`joinExisting`): only signed in as the invited email (signed out 409 "Sign in…", another
  account 403); never lowers a role, raises one only if the inviter may manage that member
  now (409 otherwise). **An invite is used up only when it gives access**: account /
  membership and claim are one D1 batch. **An invite never outlives its inviter's rights**: `GET` and accept
  re-check that the inviter could still make it (`inviterMayGrant`: same target and role
  under today's roles and invite policy; admins always) and answer the same 404 "invalid
  or used" otherwise, without counting a bad-token failure (the invite stays pending; a
  manager can reissue it). Accepting joins the show or team with `invited_by` = the
  invite's inviter (an admin's invite into a target gone meanwhile: nothing to join);
  `GET /api/invites/:token` returns
  `showName`/`role`, and `teamName`/`teamRole` for team invites. Open = not accepted, not
  revoked, not expired. `DELETE /api/invites/:id` revokes (`revoked_at`; the row stays) and
  `POST /api/invites/:id/reissue` revokes and inserts a new row with a new token and 7
  days → `{id, path, expiresAt, emailed}`. Revoke: the inviter (always), the show's owner
  (and, for a team show, its team's owner/admins) or, for a team invite, the team's
  owner/admins; reissue: the show's owner and a team invite's team owner/admins; a team
  show's team owner/admins only an invite they could make themselves (`canInviteToShow` +
  `canGrant` on their show role: never under an owner-only policy, since the reissue
  hands them the link); and the inviter only while `inviterMayGrant` holds (403 if you can see the target, else 404). A reissue keeps the
  inviter while they could still make it, else the reissuing manager becomes the inviter.
  Leaving or being removed ends that person's open invites into the show/team (a removal also
  the ones sent to them, or they could rejoin; `endInvites(…, {removed})`), and (for a
  team) into the team's shows they can no longer open; a show moved out of (or between)
  teams ends the invites of whoever lost access (`endInvitesWithoutAccess`); transferring
  a show revokes the old owner's. (`endInvitesWithoutAccess` is one UPDATE … NOT EXISTS,
  so removing someone from a team with many shows stays within D1's query limit.) Non-admins create at most 30 invites an
  hour and 100 a day (`inviteLimits`, `invite-send:user:<id>`; every invite counts, made
  or reissued; 429 "Too many invites"). `id` is the token's SHA-256 (the token is only in
  the link, shown once).
- **Secure cookies**: `isHttps(c)` is also true whenever `ENVIRONMENT` is "production".

## Teams (decision 0010)

- **Model** (D1, migration `0006_teams_invites`): `teams` (`name`, `created_by`,
  `invite_policy` `editors`|`owner`), `team_memberships` (`team_id`, `user_id`, `role`
  `owner`|`admin`|`editor`|`commenter`|`viewer`, `invited_by`; exactly one `owner`),
  `shows.team_id` (null = personal) and `shows.invite_policy`, `memberships.invited_by`,
  `users.last_active_at`, `invites.team_id`/`team_role`/`revoked_at`.
- **One place resolves roles**: `src/worker/access.ts`. `showAccess` (one query, left
  joins on `memberships` and `team_memberships`; `requireMembership` uses it and sets
  `c.var.role` (effective), `c.var.directRole`, `c.var.show` with `teamId`/`teamName`/
  `invitePolicy`), `effectiveRole`, `resolveRole`/`maxRole`, `accessibleShows` (direct +
  team shows: `GET /api/shows`, logout-all's `userShowIds`), `refreshAccess`. The pure
  rules (`showRoleFromTeamRole`, `canGrant`, `canInviteToShow`, `canInviteToTeam`,
  `canManageShowMember`, `canManageTeamMember`, `isTeamManager`, `isTeamEditor`) live in
  `src/shared/roles.ts` (the web client renders controls with them) and access.ts
  re-exports them; change them there only.
- **Effective role** = highest of the direct role and the team-derived one (team
  owner/admin → editor, else the same name); no show-level downgrade of a team member.
  Team owner/admins are never a show's owner, but they manage its direct guests (change
  their role up to editor, remove them, see and revoke all invites into the show, reissue
  only what they could invite themselves) alongside the show's
  owner; never the owner's row. Team members reach every show of the team, including later
  ones.
- **`refreshAccess(env, db, {showIds, userIds})`** after anything that can move access:
  for each pair, the effective role → `ShowDO.notifyRole`, none → `disconnectUser`,
  and the live share links they made in that show are revoked (one UPDATE for all pairs,
  their sockets closed; someone who still has any access keeps theirs, whatever the role;
  regenerating a link makes it yours, so it survives its first maker). Called
  by team member add / role change / removal / leave, team transfer, moving a show in or
  out of a team (old + new team's members), and direct member add / change / removal /
  leave on a team show. A new route that changes access must call it.
- **Routes** (`routes/teams.ts`; 404 "Team not found" for non-members, like shows):
  `GET/POST /api/teams` (create: any user, you're the owner), `GET/PATCH/DELETE
  /api/teams/:id` (`PATCH {name?, invitePolicy?}`: owner/admins; `DELETE`: owner, 409
  while it has shows (`shows.team_id` is `ON DELETE restrict`), its memberships and invites
  cascade), `GET /api/teams/:id/members` (`TeamMemberDTO`:
  role, `invitedBy`, `joinedAt`, `lastActiveAt`), `POST …/members {email, role}` (an
  existing account; 404 otherwise; 409 already in; 400 yourself), `PATCH/DELETE
  …/members/:userId` (owner/admins manage everyone but the owner, admins included; an
  editor who may add people manages the people they added, within their role; the owner:
  400, yourself: 400, 403 otherwise; a role change or removal pins the row's role and
  `invited_by` as checked, 409 when it changed; removal ends their invites into the team and into its shows
  they can no longer open), `POST …/leave` (not the owner; 409 when the row was gone or
  became the owner's meanwhile; ends invites the same way),
  `POST …/transfer {userId|email}` (owner: that member becomes owner, you admin;
  `transferTeam()`, one batch re-checking both sides, 409 on a race), `GET …/shows`,
  `GET …/invites`.
- **Who may add people**: team owner and admins always; team editors unless
  `invite_policy` is `owner`. Show: the owner always; effective editors unless the show's
  `invite_policy` is `owner`. Nobody grants above their own role or grants `owner` (400 for
  `owner`, 403 above your role); commenters and viewers never (403).
- **A show's team** (`PATCH /api/shows/:id {teamId}`): into a team (or another one) the
  show's owner, who must be a team editor+ there (404 not in that team, 403 below editor);
  `null` (personal) the owner or the team's owner/admins. `POST /api/shows {name, teamId?}`:
  a team editor+ (404/403 as above). A clone is always personal.
- **Add people in one step**: `POST /api/shows/:id/people` and `POST
  /api/teams/:id/people {email, role}` (the add rules above; 400 bad email or your own).
  An account
  is added now (`invited_by` = you; "you were added" email) → 201 `{added: MemberDTO |
  TeamMemberDTO, emailed}`; 409 already a (direct / team) member. No account → an invite
  (invite email) → 201 `{invited: {id, email, role, path, expiresAt}, emailed}`, 429 over
  the inviter's limit. This tells the caller whether an email has an account (accepted;
  decision 0010). `POST /shows/:id/members` and `/teams/:id/members` stay (existing
  accounts only, no email).
- **Pending invites**: `GET /api/shows/:id/invites` (the show's owner and its team's
  owner/admins: all; others: their own) and
  `GET /api/teams/:id/invites` (owner/admins: all; others: their own) →
  `PendingInviteDTO {id, email, role (the team role for team invites), invitedBy,
  createdAt, expiresAt, expired}`, newest first; expired ones for 30 days. Revoke and
  reissue: "Account security → Invites".
- **People and access**: `GET /api/people` (direct members of every show I can open plus
  my teams' members, not me, by name: the add-people autocomplete) and `GET
  /api/me/access` (`{teams: [{id, name, role, showCount}], shows: [{id, name, role,
  source: direct|team, teamId, teamName}]}`; `routes/people.ts`). `users.last_active_at`
  is stamped by `sessionOf` when unset or over an hour old (read with the session; one
  conditional UPDATE).
- **Email** (`src/worker/email.ts`, Resend; docs/deploy.md "Email (optional)"):
  `sendEmail(env, message, {timeoutMs?})` → true when Resend took it; no `RESEND_API_KEY`
  → false, no request; non-2xx, a thrown fetch or the 5 s timeout (`EMAIL_TIMEOUT_MS`,
  `AbortSignal.timeout`) → false + `logError` (status and Resend's error, never the
  message). Callers answer `emailed: false` and still succeed. Body `{from
  (EMAIL_FROM, default "Cuesheet <cuesheet@easyschematic.live>"), to, reply_to (the
  inviter), subject, headers: {"X-Entity-Ref-ID": invite id, or a UUID for "added"},
  text, html}`. Templates `inviteEmail` / `addedEmail`: who, what (show/team), role,
  link (`APP_ORIGIN`, else the request's origin), expiry; HTML-escaped, no images.
  `emailChangeEmail` (to the new address) / `emailChangedEmail` (to the old) have no
  `reply_to`.
- **UI**: Shows page (grouped by team, then Personal; New team; a team picker on New
  show), `/teams/:id` (`pages/TeamPage.tsx`), Show settings → Members, `/account` "Account"
  (profile, then my teams and shows; `pages/AccountPage.tsx`, from the account menu), the
  invite page names the team.
  `features/teams/` (`AddPeople`, `PendingInvites`, `MemberMeta`, `roleText`),
  `components/ConfirmStrip.tsx` (in-row confirms), `lib/relativeTime.ts`. e2e:
  `e2e/teams.spec.ts`; worker: `test/worker/teams.test.ts`, `test/worker/people.test.ts`,
  `test/worker/access-hardening.test.ts`.

## Deploy and security headers (M5b; docs/deploy.md)

- `wrangler.jsonc`: top level = local dev/tests (`ENVIRONMENT` "development"); `env.production`
  repeats every binding (they aren't inherited) with a placeholder `database_id`, the R2
  bucket `cuesheet-files`, the weekly cron, observability; `migrations` (DO classes) are
  inherited. Build a production bundle with `CLOUDFLARE_ENV=production pnpm build` (the
  Vite plugin bakes the environment into `dist/`); `wrangler deploy` then uses it.
  `.github/workflows/deploy.yml` does build → `d1 migrations apply --remote --env production
  --config wrangler.jsonc` → deploy after CI passes on `main`, and skips with a notice
  without the `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` secrets or with the placeholder
  database id, and for a re-run of a commit that isn't `main`'s newest any more. GitHub
  Actions are pinned to commit SHAs, and CI builds the production bundle too. `compatibility_date` is the newest the local test runtime supports.
- **Stale builds** (docs/deploy.md, "Old tabs after a deploy"): `assets.not_found_handling`
  is `"none"`; `serveAsset` does the SPA fallback (index.html for any GET/HEAD with no
  file) except under `/assets/`, where a missing file is a 404, so an old tab's removed
  chunk fails cleanly. The client recovers in `lib/staleBuild.ts`: `vite:preloadError`
  (main.tsx) and `RouteError` (the router's `errorElement`, at the top level and again
  inside `/shows/:id` so the show and its store stay mounted) call `staleBuild.recover()`,
  which reloads once (sessionStorage guard, 60 s; a second failure shows the
  `StaleBuildBanner` prompt instead). Anything a reload would lose registers with
  `staleBuild.trackUnsavedWork({busy, subscribe})` and holds the reload until it settles:
  the show store (`hasUnsent()`: batches the server hasn't answered) and the upload queue.
  The same work makes closing or reloading the page ask first (`beforeunload`); the app's
  own reloads never ask. A show you leave still sends its queued batches.
  Add new in-flight work there. `RouteError` also replaces React Router's raw
  "Unexpected Application Error" for any other route error. e2e: `e2e/stale-build.spec.ts`
  (404s the PDF reader chunk with `page.route`).
- **Security headers** (`src/worker/security.ts`): pages go through the Worker
  (`assets.run_worker_first: ["/*", "!/assets/*"]`, binding `ASSETS`), which adds a CSP
  built from the page's inline scripts (sha256 of index.html's theme script; `'self'`,
  `'wasm-unsafe-eval'`, `worker-src 'self' blob:` for pdf.js, `img-src/media-src 'self'
  data: blob:`, `connect-src 'self' wss://host` (`ws://` only on local http),
  `frame-ancestors 'none'`, `report-uri /api/csp-report` + `report-to` →
  `POST /api/csp-report` logs and answers 204), plus
  `X-Frame-Options`, HSTS (https), `Referrer-Policy`, `Permissions-Policy`, `nosniff`,
  `X-Robots-Tag: noindex` (API responses get all but the CSP; `public/robots.txt`
  disallows all). The CSP is off under `vite dev` only (`import.meta.env.DEV`), so **the
  e2e build runs with it**: a new inline script, eval, or a third-party origin will show up
  as a failing test (`e2e/security.spec.ts` collects `securitypolicyviolation` events).
  pdf.js runs under it (its worker is a same-origin chunk).
- **Logs**: log through `logError` / `redactTokens` (`security.ts`): the token in share,
  invite, reset and confirm-email links (page and API paths) becomes `[token]`; a new kind
  of token link must be added there. Production has invocation logs
  off (they record URLs) and a 0.1 head sampling rate.
- **wrangler commands** other than `wrangler deploy` take `--config wrangler.jsonc`: a build
  writes `.wrangler/deploy/config.json`, redirecting wrangler to `dist/`.
- `GET /api/health` → `{ok, d1, do}` (a `SELECT 1` and `ping()` on a fixed `__health__`
  ShowDO); 503 when either fails. `GET /api/shows/:id/export.json` (owner): the whole
  show as JSON (`routes/backup.ts`); the `scheduled` handler dumps D1 to R2 weekly
  (`backupD1`, `_backups/d1/`, 13 kept; they hold password and token hashes) and prunes
  sessions/invites/rate-limit rows. **Show data is in the DOs, not D1**: the weekly dump
  doesn't cover it; owners download `export.json` (Show settings → Backup) and DO
  point-in-time recovery is the other net (docs/deploy.md).

## Custom fields and custom tables (M5a: R9)

- **Model** (`src/shared/custom-fields.ts`, DO migration `0007_custom_fields_shots`).
  `custom_fields`: `table` (a core table: scenes, cues, content, notes, persons,
  surfaces, shots; or `custom:<customTableId>`; immutable), `key` (a slug `[a-z][a-z0-9_]*`
  ≤ 40, unique per table, immutable; `slugify(label, taken)`), `label`, `type` (text,
  longtext, number, checkbox, select, multiselect, date, datetime, duration, timecode,
  measurement, pixel_size, url, link, attachment, formula, lookup), `options` JSON
  (`CustomFieldOptions`: `choices` `[{value, color}]`, `target` + `multiple` for links,
  `formula`, `decimals`, `unit`, `sensitive`, `link` + `field` for lookups; the engine
  rebuilds it from known keys with `checkFieldOptions`), `position`, `width`. **Values live in each row's `custom` JSON
  under the key**; the grid / view column key is **`custom.<key>`** (`customColumnKey`,
  `customKeyOf`). Select values are the choice text (no option ids). `custom_tables`:
  `key`, `label`, `icon`, `position`, `primary_field_key` (the row's name in links,
  pickers and ⌘K; else its first non-sensitive text value; a sensitive primary never
  names a row). `custom_rows`: `table_id` (ref, cascade, immutable) + `order_key` (an
  ordered table; keys are global, each table shows its own rows in order) + `custom`.
  Editors and the owner manage fields and tables (the engine's default role check).
  Commenters may write custom values on **their own notes** (the notes rule), and the
  Notes tab's custom columns follow each note's `editable`.
- **Validation** (`Batch.checkCustomValues`, `checkCustomValue`): a `custom` key that
  names a defined field is checked by its type (select choices, `YYYY-MM-DD` dates,
  `YYYY-MM-DDTHH:MM` datetimes, `h:mm:ss(.ms)` durations, `hh:mm:ss:ff` timecodes, meters
  0–1 km, `{w,h}`, `http(s)://`/`mailto:` or `host.tld/…` URLs, links = arrays of ids
  that must exist in the target: a core table or `custom:<id>`'s rows, ≤ 1 when
  `multiple: false`); formula, lookup and attachment fields aren't stored (400); `null`
  clears.
  **Keys without a definition stay free-form** (imported notes' `created_by_name`,
  attachments' `caption`), capped at **16 KB of JSON per row** (`MAX_FREE_FORM_BYTES`;
  over it the write fails and the DO logs a warning). Attachment custom fields are
  `attachments` rows with `field` = the key (`isCustomAttachmentField`, also checked by
  `upload-url` through `ShowDO.isCustomAttachmentField`).
- **Definition changes rewrite data in the same batch** (engine `afterCustomFieldUpdate`
  / `renameChoices` / `resanitizeViews`, mirrored in `show-state.ts` `refitOps` /
  `renameOps`, so the optimistic state matches):
  - `custom_fields.update` may carry **`renames: [{from, to}]`** (select / multiselect
    only; stripped before the row is written): row values and the views' filter and
    color-rule values move to the new text. The Fields manager sends it when a choice's
    text is edited (`originals` track each choice's stored value).
  - Type or options change: each value goes through `refitValue(before, after, v)`:
    kept when both types share a shape (`keepsValues`: text/longtext/url, and select /
    multiselect → text or long text, a multiselect joined with ", "), a removed choice is
    cleared, a link pointed at **another target is cleared**, and **many → one keeps the
    first** id; anything else is cleared.
  - Every view on the table is re-sanitized: `sanitizeViewConfig(table, raw, known)` /
    `dropDeletedCustomFields` **drop** `custom.*` filters, sorts, grouping and color
    conditions that no longer fit (deleted field, operator the new kind lacks, grouping by
    a non-groupable kind) instead of refusing the view; a color rule is dropped only when
    this empties it.
  - **Defining a field over a free-form key** (field create) refits the rows' existing
    values under that key the same way; the Fields manager confirms with the count.
  - The client asks first, with counts: type change that clears values, removing used
    choices, a new link target, turning off "Allow more than one", a key that already
    holds values.
- **Cascades** (explicit ops, mirrored in `show-state.ts`): deleting a field removes its
  value from every row (and deletes its files) and re-sanitizes views; deleting a record
  removes its id from custom link values pointing at it (`targetNameOf`); deleting a
  custom table deletes its rows (ref cascade), its fields, the link fields elsewhere that
  target it (the confirm names them), and its views (even the last shared one).
- **Sensitive** text fields (`options.sensitive`, e.g. imported passwords): masked in the
  grid and in print (`Column.masked`: dots; `printValue`) and the row panel (a **Reveal** button, `MaskedField`),
  logged in history as `"(hidden)"` (`HIDDEN_VALUE`; create/delete rows are redacted
  too). A value written while the field was sensitive **stays hidden** after the flag is
  removed: the engine checks the record/field's last logged write (`wasHidden`) and logs
  the next old value as `(hidden)`. Formulas never read them: a masked column resolves
  to a `#HIDDEN` error value, also through a link (a sensitive primary never names a row).
  Left out of ⌘K, view exports and "Export all" unless an owner ticks **Include
  sensitive fields**. The value itself is stored and synced (members can reveal it).
- **Views** (`VIEW_FIELDS` is per table **plus** `custom.<key>` columns:
  `viewFieldsFor(table, fields)`, kind from `customFieldKind`: date/datetime → `date`,
  formulas → `text`, whose operators cover numbers and lengths; `groupable` marks text
  fields a view may group by). `views.table` is a `ViewTable`: a data table or
  `custom:<id>` (the custom table must exist). A custom table's default view is "All
  rows" in show order (`defaultViewName`).
- **Client** (`features/custom/`): `model.ts` (`fieldsFor` cached per `custom_fields`
  map, `targetLabel` / `searchTarget` for link targets, `customRowLabel`,
  `newCustomTableOps` (the table + a "Name" text field as primary + its shared default
  view), `newFieldOps`, `valueCount`, `customRowsOf`, `reverseLinks`), `columns.tsx`
  (`customColumns`: one grid column per field; date/datetime/duration/timecode/url are
  `text` columns with a `parse` (`src/shared/custom-values.ts`, re-exported by
  `values.ts`: lenient input like `9/30/26`, `7:30pm`, `90s`, `1h 5m`, `01001012`,
  `example.com`) and dates carry `valueType: "date"` for before/after filters; links are
  link/multilink columns searching the target; attachments reuse `attachmentColumn`;
  `customEditOps` turns a grid value into `{custom: {key: stored}}`), `useCustomColumns`
  (the tab's columns + custom ones; they rebuild when definitions change, and on any data
  change when a field shows links or a formula; on a change of links (`joins`) when a
  field is a lookup or a formula reading a link's field). Tabs opt in with `TableGrid`'s `custom:
  {fieldTable, rowOf, fallbackRecord?, editable?}` (Scenes, Content, Notes, People,
  Surfaces, Shots, custom tables); `CueGrid` calls the hook itself. The row panel shows
  them (attachment fields full width), ⌘K matches text custom fields (`searchShow`),
  filters/sorts/groups/colors work unchanged.
- **Formula fields** (`formula.ts`): evaluated per row with the shared engine over a
  record whose names are the table's columns (title or key, case-insensitive, `{PPI}`,
  `ppi`), custom fields (label or key) and a tab's `fallbackRecord` (Surfaces: the
  storage fields `pixel_width`, `parent`…); links are record sets
  whose fields are the linked table's record columns (`linkedRecord` in `lookup.ts`:
  `parent.width`, `{Venue}.Address`, on through links `{Cue}.Scene.Song`; `.Name` is the
  name the link shows). A single link's field is a value, a many-link's a list. Formulas
  may use other formulas, a linked record's too; a cycle (same field, same row) is an
  `#ERROR` value ("Circular reference"), over 100 formulas deep `#DEPTH`; a sensitive
  field is `#HIDDEN`. Results are cached per row
  object; `resultType` (number / measurement / text) is inferred from the first rows.
  Errors show as values (red `#CODE`).
- **Lookup fields** (decision 0009; data-model.md §Lookups). Options `{link, field}`:
  column keys of a link on the field's own table and of a field on the linked table
  (`{link: "cues", field: "content"}`: a note's "Content (from cues)"). The engine checks
  only their shape (strings ≤ 100); nothing cascades when a field they name goes away.
  `src/shared/lookup.ts`: `CORE_LINK_COLUMNS` (the link-like columns per core table and
  where they lead: LINKS, the reverse sides a tab shows, refs), `linkTargetOf`,
  `resolveLookup` (follows lookups of lookups; kind link / multi / value; `#NAME` /
  `#ERROR` for missing fields or a cycle) and `viewFieldsFor(table, fields, fieldsOf)`
  (the engine passes every table's fields so a lookup's view kind is link / multi /
  text, matching the client's column; when a field changes type or is deleted, or a
  lookup's options change, `resanitizeLookupViews` re-checks the views of every table
  that has a lookup). Client `features/custom/lookup.ts`: **record columns**
  (`recordColumns(data, fieldTable)`: per table, columns over raw rows with the tab's
  keys, titles and value shapes plus the table's custom fields via `customColumns`,
  cached per state object; `lookup.test.ts` compares them with the tab factories, so a
  new tab column needs a record column, or it can't be looked up) and `lookupColumn`
  (links → read-only `multilink` of picker items, choices → read-only `multiselect`
  with the field's colors, else a `formula` column whose value is the single value or
  the list, `resultType` inferred like formulas; deduped, link order; cached per row
  object; a stack of lookups being computed turns a cycle through formulas into
  `#ERROR`). `useCustomColumns` also rebuilds on `joins` and `fieldOptions` when a tab
  has a lookup. The Fields manager picks "Link field" (`lookupLinkColumns`) and "Field to
  show" (`lookupFieldColumns`). Not offered by the Airtable importer.
- **Fields manager** (`FieldsManager.tsx`): the view bar's **Fields** popover → a
  top-level **Fields…** entry above the column list (`ViewBar` `fieldTable`; "Custom
  fields…" read-only for others), and **Show settings → Structure** (pick a table, same
  manager). List, **+ Add field**, Edit (name, type, choices with colors, link target +
  "Allow more than one", formula with a live parse check, lookup link + field, decimals,
  Sensitive), delete
  with a confirmation naming how many rows have values.
- **Custom tables in the workspace**: tabs after the core ones (`tables/<id>` →
  `/shows/:id/tables/<id>`, `CustomTableGrid`; `AnyTabKey` / `customTabKey` /
  `tabInfo(key).viewTable` in `tabs.ts`), ⌘K "Go to <table>"; **Show settings →
  Structure → Custom tables**: + New table, rename, ↑/↓ reorder (`position`), delete
  (confirm with the row count and the link fields on other tables that go with it). The
  row panel lists the records linking to a row (reverse links, per field). Custom tables
  have no print route (`/print/<tab>` only knows core tabs).
- **Import**: every CSV that isn't a core table becomes a custom table (name from the file,
  `tableLabelFromFile`; `guessFieldType`: URLs → url, "checked" → checkbox, dates → date,
  IP addresses → text, a password-like header → sensitive text, numbers → number, a few
  repeated values in a status/type-like column → select, long/multi-line → longtext,
  attachments → attachment (files not imported, warned); first text column is primary; a
  default view). Unmapped columns of core CSVs (`unmappedColumns`: not in
  `MAPPED_COLUMNS` / `DERIVED_COLUMNS`, `src/shared/airtable-columns.ts`) become custom
  fields when the **import preview** (`AirtableImport.tsx`, parsed in the browser with
  papaparse; skipped when there's nothing to decide) ticks "Create custom field" (type
  pre-guessed); the preview also renames, retypes or skips each custom table. The
  request's `mapping` form field is an `ImportMapping`; keys stay unique against the
  show's fields. Cells are read with `csvValue` (the same parsers as the grid:
  multiselect comma-split, date, datetime, duration, timecode, measurement, pixel size);
  unreadable cells (and any value `checkCustomValue` would refuse) are left empty and counted in one warning per column ("Gear: Length: 1
  value couldn't be read as measurement; left empty"). **Custom rows count as data**
  (`ShowDO.hasData`): a second import without `?append=1` is a 409, as for core tables.

## Shots (M5a: R14)

- **Data**: `shot_lists` (`name`, `shoot_date`, `location`, `notes`, `position`) and
  `shots` (`shot_list_id` ref cascade, immutable; `number` text, `group` text, `description`,
  `framing` select WS/MS/CU/ECU/OTS/Insert, `camera`, `lens`, `resolution` pixel size,
  `frame_rate` 0–1000, `duration` text, `status` select Planned/Shot/Selected/Cut (seeded
  by migration 0007), `order_key`); links `shots.talent` → persons (`shot_talent`) and
  `shots.content` → content (`shot_content`); attachment field `shots.reference`. Shots
  is a data table (a default "All shots" view grouped by `group`).
- **Tab** (`features/shots/`): the list bar has a **"Current shot list"** `MenuButton`
  (the lists as checkable items, then + New list… / Rename… / Delete list… (confirm;
  deletes its shots); remembered per user and show; a plain **+ New list** button when
  there's none) and a details panel (`ListDetails`: shoot date, location, notes, saved on
  Enter / blur). Below, a `TableGrid` of the list's shots grouped natively by `group`
  (`shotGroups`: "No group" first, then groups by first appearance;
  `VIEW_FIELDS.shots.group` is `groupable`); the view bar's group button reads "Grouped
  by <label>" (all tables). Insert / drag like cues (dragging into another group sets
  `group`); ghost numbers and duplicate warnings from `cueNumberHints(…, "shot")`.
  **Print**: the toolbar's Print link (`/print/shots?view=`), and **+ Shot list** under My
  views is the print layout preset (`SHOT_LIST_PRESET`: number, description, framing,
  lens, talent, duration, status).

## Export, templates, bulk edit (M5a: R26, R27, S8)

- **View export** (`features/export/`): the view bar's **Export** popover (Excel BOM and
  **Excel-safe** on by default; **Include sensitive fields** for owners) and ⌘K "Export
  this view as CSV" (the mounted view registers itself: `activeExport.ts`). `exportRows`:
  the view's visible columns in order, its filtered / sorted rows, a leading group column
  when grouped (**not** when the grouped field is already a visible column: `groupKey`),
  values as the grid formats them (`exportCell`: links joined by ", ", formulas as
  displayed, checkboxes true/false), section rows left out. **Measurements are plain
  numbers in the active unit with the unit in the header** (`exportHeader`: "Width (m)";
  feet-inches exports decimal feet). `toCsv` quotes only what needs it (comma, quote,
  CR/LF, edge spaces), doubles quotes, ends rows with CRLF; `excelSafe` prefixes a `'` to
  cells starting with `=`, `+`, `-`, `@` (plain numbers excepted). File: `<Table> -
  <View>.csv`.
- **Export all tables** (Show settings → Export): `exportAll.ts` zips (JSZip,
  lazy) one CSV per table (scenes, cues, content, content versions, surfaces, notes,
  people, shot lists, shots, each custom table): `id`, the stored fields (refs and links
  as labels, measurements in meters with `(m)` in the header), custom fields, plus
  `manifest.json` (show, time, version, per-table file/rows/columns).
- **Templates** (`POST /api/shows/:id/clone {name, includeScenes?, asTemplate?}`,
  `routes/clone.ts`, owner/editor of the source): a new show (the caller owns it;
  `shows.is_template`, **D1 migration `0004_show_template`**) whose DO gets, one batch per
  table through the op engine (`cloneOps`): the default unit, surfaces (regions' parents
  remapped), scenes + their surface links (unless `includeScenes: false`), custom tables
  (definitions only), custom fields (tables and link targets remapped), shared views
  (record ids in configs remapped; filters on records that weren't copied are dropped; the
  seeded defaults of tables that get copies are deleted). **Scenes and surfaces keep
  their custom values**, minus link and attachment keys (their targets aren't copied).
  Never cues, notes, content, shots, attachments, the script or personal views. The D1
  rows are inserted **only after every DO batch succeeded**; a failed copy is a 500 and
  leaves an unreachable object, never a half show in the list. Seeded select options are
  the same in every show, so nothing else is copied. UI: Show settings → Template →
  **Save as template** (name, include scenes); the shows page lists templates apart and
  offers **New from template**.
- **Bulk edit** (S8, `shared/BulkEdit.tsx`): the row menu's **Set field for selection…**
  (every table) and **Move to scene…** (cues; moves them to the end of that scene in
  their order) open a dialog: a field (editable on all the rows; no files or formulas) and
  a value (the row panel's editors); Apply sends one batch of the tab's own edit ops; the
  toast's **Undo** writes each row's previous value back (and puts cues moved to another
  scene back in their old place). (The grid's own undo covers
  cell edits only.)
- **Multi-select + selection bar** (`shared/SelectionBar.tsx`, every grid tab via
  `TableGrid` and `CueGrid`; not the gallery layout). Selecting rows: click a cell, then
  ⌘/Ctrl+click others (the first row counts), Shift+click extends a row selection, the
  row-number column as before, the header checkbox / ⌘A for all, Esc clears; a Shift+click
  **cell range** over several rows counts as selected rows too (the grid's
  `onTargetRowsChange`; grid README "Mouse"). With ≥ 2 target rows the bar covers the
  toolbar (`TableFrame`'s `selectionBar` slot: absolutely positioned, the toolbar under it
  `visibility: hidden`, so no layout shift; pass `null`, not an element that renders
  nothing, or the toolbar hides): "N notes selected", a one-click menu per select field
  settable on all of them (`quickSetColumns`: `status` first, max 3; a pick = the bulk
  edit's ops + Undo toast), **Set field…** (the dialog above), **Delete N** (the grid's
  in-grid confirmation via `grid.deleteRows`), **Clear** (Esc in the bar too). Viewers get
  count + Clear (⌘C still copies). **Keys**: Delete deletes a row selection (confirm if
  > 1), Backspace too but always confirms; on a multi-row *cell range* both still clear
  cells (spreadsheet rule; ⌘Z undoes). After a bulk status change the rows stay selected
  even when they move into a collapsed group (e.g. Done).
  After a bulk change lands (bar or dialog) the selection clears, unless you've already
  selected other rows meanwhile (`sameIds`); the Undo toast stays.
  **Undoable deletes (every grid tab)**: `shared/deleteWithUndo.ts` sends the delete with
  `store.mutateResolved` (resolves to the server's resolved ops: the cascade included),
  keeps `store.getState()` from just before, and toasts "Deleted N cues." with Undo (8 s),
  which sends `deleteRestoreOps(before, resolved, live)` (`shared/restore.ts`, pure):
  (1) creates every deleted row (cascaded ones too: content versions, cue anchors,
  attachments via `attachmentRestoreOps`) under its old id with its stored fields; ordered
  tables in their old order next to the nearest old neighbour still there; non-ordered ones
  in reverse delete order (the engine deletes dependants before parents); (2) updates:
  refs to rows restored later in the batch and every row's `custom` (link values) are
  deferred to here, then the fields the cascade cleared on surviving rows (scene_id,
  creator_id, rendered_by, parent_id) get their old values if they're still as the delete
  left them, and restored ids join custom link lists as they are now; (3) links
  at their old positions, ascending (link inserts and shifts, so chip order comes back).
  Built at Undo time: rows/targets someone else deleted meanwhile are left out (refs set
  null) instead of failing the batch. **The engine restores `created_at`/`created_by`**
  (and a Done note's `completed_*`) when a create reuses an id whose last `changes` entry
  is its delete (`deletedRow`: the server's own log, never client data), so a restored
  note keeps its author and sorts where it was (for commenters and viewers only when the
  deleted row was their own); `updated_*` and `order_key` are new.
  The grid gets `deleteUndoable` (no "can't be undone") and `rowNoun` ("Delete 3 cues",
  same words as the bar). `TableConfig.restoreOps` is gone; the note card's × keeps its
  own `noteRestoreOps`. Not restored: an attachment whose R2 file was purged (a day
  later; the toast is 8 s), and anything that wasn't in the delete's cascade (views'
  filters never referenced ids by cascade anyway). Tests: `test/worker/delete-undo.test.ts`
  (round trip through the real engine: snapshot equal after delete + undo, for cues, two
  adjacent cues, scenes, scene + cue in one batch both orders, content with versions,
  people, surfaces with a region, shots, notes, custom rows, and a target deleted
  meanwhile), `script.test.ts` (a cue's anchors), `ops.test.ts` "undo of a delete"
  (creation stamps). **No native dialogs on the delete path**: a table that must always
  ask or say more uses `TableConfig.deleteConfirm(views) → {always?, message?}` (DataGrid
  `deleteConfirm`), shown in the grid's strip; Scenes: always, "Delete scene 101 Open? Its
  4 cues move to Unassigned." (`sceneDeleteMessage`); Surfaces: always, naming regions left without a parent
  (`surfaceDeleteMessage`). e2e asserts no `dialog` fires.
  **Batches**: bulk edits, the bar, deletes and `TableGrid`/`CueGrid` `send`
  go through `mutateInBatches` (`shared/ops.ts`): one atomic batch up to 1000 ops (the
  server's `MAX_OPS_PER_REQUEST`), else consecutive ≤ 1000-op batches (not atomic as a
  whole). Tests: `DataGrid.test.tsx` "multi-select", `SelectionBar.test.tsx`,
  `e2e/multi-select.spec.ts`.
- **DataGrid API additions** (backwards compatible): `Column.href(value)` renders a text
  cell as a link (URL fields); `Column.masked` shows dots (sensitive fields).
  `cueNumberHints` takes an optional noun for its messages.

## Moving a show between instances (docs/deploy.md)

- **Pieces.** `scripts/migrate-show.ts` (Node CLI, run with plain `node`: type stripping
  only, so **no parameter properties / enums** in it or in what it imports),
  `src/shared/show-transfer.ts` (types + pure helpers; **import-free**, listed in
  `tsconfig.node.json` too), `src/worker/routes/transfer.ts` (instance-admin routes),
  `src/worker/do/transfer.ts` (raw SQL in the ShowDO) + `ShowDO.transfer*` RPCs.
- **Teams don't move.** `finish` clears the show's `team_id` (it arrives personal, with
  its direct members only) and a membership's `invited_by` when that user isn't on the
  target (`importedShow` / `importedMembership` in `show-transfer.ts`); the CLI's verify
  applies the same two to the source before comparing.
- **Raw, below the op engine.** Rows are read as stored (`SELECT rowid AS __rowid, *`) and
  written back with the same rowid; every table `sqlite_master` lists except `sqlite_*` and
  names starting with `_` (`_cf_*`, `__drizzle_migrations`, our `_transfer_staging`). A new
  DO table is therefore transferred automatically; a new **blob** column is not (refused:
  values must be text/number/null). Show schemas must match (`__drizzle_migrations` hashes).
- **Import = stage, then swap.** `begin` (re)creates `_transfer_staging` and sets the KV
  marker `transfer:state` = importing; `rows` stages one JSON row per staging row; `finish`
  deletes every table and inserts the staged rows in **one `transactionSync` with
  `PRAGMA defer_foreign_keys = ON`** (so table/row order never matters), checks row counts,
  writes `sqlite_sequence`, drops staging, marks `imported` with the DO version, schedules
  the R2 purge alarm if `pending_r2_deletes` has rows; then the D1 rows (show, memberships,
  share links) go in one D1 batch. `begin` refuses an existing show (D1 row, or a DO with
  meta/data/history) unless the marker is there **and** `overwrite` **and** (for
  `imported`) the DO version hasn't moved; it deletes that earlier import's D1 row.
- **User ids** are remapped by the CLI, not the server: a plain string replace of each
  source user id over the JSON (UUIDs, so ids inside JSON-in-string columns, history
  old/new values and view configs follow). The server takes rows as given.
- Tests: `test/worker/transfer.test.ts` (one instance plays both sides by also remapping
  the show id; share-link ids/token hashes are remapped there only because both copies
  share one D1), `src/shared/show-transfer.test.ts`. The real check is two `vite preview`
  servers on scratch state dirs (start them one after the other: each picks the first free
  inspector port from 9229 and simultaneous starts collide).

## Theme and colors

Dark is the default **regardless of the system color scheme**; only the user's toggle
switches to light (`<html data-theme="light">`). The inline script in `index.html` sets the
theme before first paint from the stored choice (`localStorage` `cuesheet.theme`), falling
back to dark; `prefers-color-scheme` is deliberately ignored. `src/web/lib/theme.ts` has the
same logic plus `useTheme()`; the toggle is `components/ThemeToggle.tsx` in the header.

**Never hardcode a color.** Use the variables in `src/web/styles/theme.css`:

| Variable | Use |
| --- | --- |
| `--color-bg-sunken` | Inputs, wells |
| `--color-bg` | Page background |
| `--color-surface` | Header, cards, panels, grid |
| `--color-surface-raised` | Popovers, menus, buttons |
| `--color-surface-hover` | Hovered rows/items |
| `--color-border`, `--color-border-strong` | Dividers; stronger outlines |
| `--color-text`, `--color-text-muted` | Body text; secondary text |
| `--color-accent`, `--color-accent-hover`, `--color-accent-subtle` | Links, primary buttons, selection |
| `--color-text-on-accent` | Text on an accent fill |
| `--color-focus-ring` | Focus outlines |
| `--color-danger`/`-warning`/`-success` + `-subtle` | Status text; its tinted background |
| `--option-{gray,red,orange,yellow,green,teal,blue,purple,pink}-{bg,fg}` | Select-option chips and color rules |
| `--shadow-raised` | Popover shadow |
| `--paper-bg`, `--paper-ink(-muted)`, `--paper-rule`, `--paper-accent`, `--paper-find`, `--paper-shadow`, `--paper-{color}-ink/-bg` | The PDF page view's sheets: white paper in **both** themes (light-palette ink; `theme.test.ts` checks AA) |

Also spacing (`--space-1..8`), radii (`--radius-sm/md/lg`) and fonts (`--font-sans`,
`--font-mono`). Both themes must define the same variables; dark surfaces are never pure
black/white (pure white surfaces are intended in **light mode only**, e.g. `--color-surface`,
with an off-white page background); text pairs are WCAG AA. `src/web/styles/theme.test.ts`
enforces these, so add new pairs there when you add tokens.

Layouts must work down to phone width (390px). The header wraps below 600px (page content
such as the show title + presence moves to a second row; the user name hides).
`e2e/responsive.spec.ts` checks this.

## Environment (Claude sandbox)

- Node 22, pnpm 10. Docker is not available.
- Playwright uses the preinstalled Chromium: `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`,
  `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`. `@playwright/test` is pinned to **1.56.1**
  (`chromium-1194`, what CI installs). The sandbox may have a newer build (1243 in
  2026-12): `playwright.config.ts` then runs `/opt/pw-browsers/chromium`. Never run
  `playwright install` here (CI does, in `.github/workflows/ci.yml`).
- Outbound to `*.cloudflare.com` is blocked. `send_metrics: false` is set in
  `wrangler.jsonc` and CI sets `WRANGLER_SEND_METRICS=false`. The "Unable to fetch the
  `Request.cf` object" / "Request was cancelled" noise from workerd at startup is that
  blocked call and is harmless.
- **Never deploy** or call Cloudflare APIs. The D1 `database_id` in `wrangler.jsonc` is a
  placeholder.
- `.dev.vars` (git-ignored) holds `ADMIN_EMAIL` / `ADMIN_PASSWORD`; copy from
  `.dev.vars.example`. The e2e config creates it from the example if missing and reads the
  same credentials.

## Dylan's live instance (Windows)

- Dylan's real Cuesheet runs on **http://localhost:4318** from the main checkout's built `dist/`
  (`C:\Users\Dylan\tools\Cuesheet`), with all data in `C:\Users\Dylan\tools\cuesheet-live\state`.
  Its scripts and README live in `C:\Users\Dylan\tools\cuesheet-live\`.
- **Never work in that main checkout.** Use a git worktree (`.claude/worktrees/`) or a branch;
  its `pnpm dev` (5173) and `pnpm e2e` (4317) keep their own `.wrangler/state` / e2e state.
- **Never point `--persist-to` or `CUESHEET_PERSIST` at the live `state` folder.**
- Promote by merging to main, then `Update-CuesheetLive.ps1` (it backs up first, then pulls,
  builds and restarts). Undo with `Restore-CuesheetLive.ps1 <backup dir>`.
