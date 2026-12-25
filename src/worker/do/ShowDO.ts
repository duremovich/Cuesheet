// One Durable Object per show (SQLite-backed). It owns the show's tables and its live
// WebSocket connections. The Worker has already checked auth and membership before
// calling in here; the DO trusts its caller.
import { DurableObject } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { type DrizzleSqliteDODatabase, drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import type { Role, ShowMetaDTO } from "../../shared/api";
import { thumbnailKey } from "../../shared/attachments";
import type { CustomFieldDef } from "../../shared/custom-fields";
import type {
  AnyOp,
  AnyResolvedOp,
  HistoryEntry,
  MutateResponse,
  SnapshotResponse,
} from "../../shared/ops";
import type { ShareScope } from "../../shared/share";
import {
  TRANSFER_STATE_KEY,
  type TransferDoInfo,
  type TransferState,
} from "../../shared/show-transfer";
import {
  type AttachmentRow,
  type CueAnchorRow,
  DATA_TABLES,
  type FieldOptions,
  isTableName,
  type ScriptRow,
  type ScriptVersionRow,
} from "../../shared/tables";
import {
  HEARTBEAT_MS,
  PING_FRAME,
  PONG_FRAME,
  type PresenceCounts,
  type PresenceUser,
  type ServerMessage,
} from "../../shared/ws";
import migrations from "../db/do/migrations/migrations.js";
import * as schema from "../db/do/schema";
import { logError } from "../security";
import { filterOps, filterSnapshot } from "../share-filter";
import {
  Batch,
  currentVersion,
  decodeRow,
  dueR2Deletes,
  type HistoryQuery,
  isCustomAttachmentField,
  loadCustomFields,
  loadFieldOptions,
  type MutationContext,
  OpError,
  R2_DELETE_DELAY_MS,
  readHistory,
  readSnapshot,
  seedDefaultViews,
} from "./ops-engine";
import {
  applyStaged,
  baseInfo,
  beginStaging,
  readRowsPage,
  stageRows,
  TransferError,
} from "./transfer";

/** Header the Worker uses to tell the DO who opened a WebSocket. */
export const USER_ID_HEADER = "X-Cuesheet-User";
/** Header carrying the opener's session id (the SHA-256 of their cookie token). */
export const SESSION_ID_HEADER = "X-Cuesheet-Session";

/** Header with the opener's role (read-only sockets are counted in presence). */
export const ROLE_HEADER = "X-Cuesheet-Role";
/** Header with the opener's display name, URI-encoded (presence lists names). */
export const NAME_HEADER = "X-Cuesheet-Name";
/** How a share link's visitors appear in members' presence lists. */
export const GUEST_NAME = "Guest (read-only)";
/** Header carrying a share link's scope (JSON `ShareScope`) for a share viewer's socket. */
export const SHARE_SCOPE_HEADER = "X-Cuesheet-Share";
/**
 * Set by the Worker on the requests it builds for the DO. The Worker never forwards
 * client headers (it builds a fresh `Headers`); the DO still refuses any request carrying
 * `X-Cuesheet-*` headers without this marker, as a second line of defence.
 */
export const INTERNAL_HEADER = "X-Cuesheet-Internal";
export const INTERNAL_MARKER = "worker";

/** WebSocket tag for the sockets one session (one signed-in browser) opened. */
const sessionTag = (sessionId: string) => `session:${sessionId}`;
/** WebSocket tag (the first) of a share link's viewers. */
const shareTag = (linkId: string) => `share:${linkId}`;

/** Close code sent to sockets whose user lost access (logout, removed from the show). */
export const ACCESS_REVOKED_CODE = 4003;

/**
 * A socket that hasn't sent a heartbeat (HEARTBEAT_MS) for this long, or, before its first,
 * connected longer ago, belongs to a page that went away without its close reaching us (a
 * reload or a closed tab; seen in production): presence leaves it out and it is closed.
 * More than 2.5 heartbeats: browsers throttle a hidden tab's timers to about once a minute,
 * and a live tab must never be dropped.
 */
export const PRESENCE_STALE_MS = Math.max(90_000, HEARTBEAT_MS * 3.6);
/** Close code for those sockets (a page that is in fact alive just reconnects). */
export const STALE_SOCKET_CODE = 4008;
/** Storage key: when the presence sweep the latest connection scheduled is due (epoch ms). */
const PRESENCE_SWEEP_KEY = "presence:sweepAt";

/** How long after a failed purge of deleted files the alarm tries again. */
export const PURGE_RETRY_MS = 10 * 60 * 1000;

/**
 * Broadcasts bigger than this (256 KiB of UTF-8) send `{type:"version"}` instead of the
 * ops; clients then refetch the snapshot. Keeps imports from pushing megabytes through
 * every socket.
 */
const MAX_BROADCAST_BYTES = 256 * 1024;

/** A transfer step's outcome (refusals come back as values, like `MutateResult`). */
export type TransferResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: 400 | 409; error: string };

function transferFailure(e: unknown): { ok: false; status: 400 | 409; error: string } {
  if (e instanceof TransferError) return { ok: false, status: e.status, error: e.message };
  throw e;
}

export type MutateResult =
  | ({ ok: true } & MutateResponse)
  | { ok: false; status: 400 | 403; error: string; opIndex?: number };

/** Whose personal view an op is on, if it is on one. */
const viewOwnerOf = (op: AnyResolvedOp, viewOwners: ReadonlyMap<string, string>) =>
  "table" in op && op.table === "views" ? viewOwners.get(op.id) : undefined;

/** A batch's ops as `userId` may see them: without the ones on others' personal views. */
function opsFor(
  userId: string | undefined,
  ops: AnyResolvedOp[],
  viewOwners: ReadonlyMap<string, string>,
): AnyResolvedOp[] {
  return ops.filter((op) => {
    const owner = viewOwnerOf(op, viewOwners);
    return owner === undefined || owner === userId;
  });
}

/** An upload reserved by POST /attachments/upload-url, waiting for its PUT. */
export interface PendingUpload {
  userId: string;
  table: string;
  recordId: string;
  field: string;
  filename: string;
  contentType: string;
  size: number;
  originalSize?: { width: number; height: number };
  /** Where it goes among the record's files: reserved in order, so a drop keeps its order. */
  position: number;
  expiresAt: number;
}

/** What the Worker needs to serve an attachment's file. */
export type AttachmentInfo = Pick<
  AttachmentRow,
  | "id"
  | "table"
  | "record_id"
  | "field"
  | "filename"
  | "content_type"
  | "size"
  | "r2_key"
  | "width"
  | "height"
>;

/** How long an upload URL stays valid. */
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const UPLOAD_PREFIX = "upload:";

interface SocketAttachment {
  userId: string;
  /** Display name for presence (members: from D1; share visitors: GUEST_NAME). */
  name?: string;
  sessionId?: string;
  /** Viewers and share links: shown in presence as read-only. */
  readOnly?: boolean;
  /** A share link's viewer: receives only what the link's scope allows. */
  share?: ShareScope;
  /** Epoch ms of the connect: the socket's "last seen" until its first heartbeat. */
  connectedAt?: number;
}

type Presence = Required<PresenceCounts>;

export class ShowDO extends DurableObject<Env> {
  private readonly db: DrizzleSqliteDODatabase<typeof schema>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema });
    // Answer client heartbeats in the runtime so they don't wake a hibernating object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_FRAME, PONG_FRAME));
    // Nothing else runs until migrations have been applied.
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      seedDefaultViews(ctx.storage.sql);
    });
  }

  // ---- RPC (called by the Worker via the stub) ----

  /**
   * Create or refresh the show's meta row. D1 `shows.name` is the source of truth; `meta`
   * is a cache the Worker refreshes whenever the show is created or opened.
   */
  async sync(showId: string, name: string): Promise<ShowMetaDTO> {
    const existing = await this.getMeta();
    if (!existing) {
      const row = { id: 1, showId, name, createdAt: Date.now() };
      await this.db.insert(schema.meta).values(row);
      return { showId, name, createdAt: row.createdAt };
    }
    if (existing.name !== name) {
      await this.db.update(schema.meta).set({ name }).where(eq(schema.meta.id, 1));
    }
    return { ...existing, name };
  }

  async getMeta(): Promise<ShowMetaDTO | null> {
    const row = await this.db.select().from(schema.meta).where(eq(schema.meta.id, 1)).get();
    return row ? { showId: row.showId, name: row.name, createdAt: row.createdAt } : null;
  }

  /** Number of open WebSocket connections (for tests and diagnostics). */
  async clientCount(): Promise<number> {
    return this.openSockets().length;
  }

  /**
   * Apply a batch of ops atomically, then broadcast the resolved ops. The Worker has
   * checked membership and passes the caller's role; the op engine enforces what each
   * role may do. Errors come back as values (not thrown) so the Worker can map them to
   * HTTP statuses.
   */
  async mutate(ctx: MutationContext, ops: unknown): Promise<MutateResult> {
    let result: MutateResponse;
    const batch = new Batch(this.ctx.storage.sql, ctx);
    try {
      result = this.ctx.storage.transactionSync(() => batch.run(ops));
    } catch (e) {
      if (e instanceof OpError) {
        return {
          ok: false,
          status: e.status,
          error: e.message,
          ...(e.opIndex !== undefined ? { opIndex: e.opIndex } : {}),
        };
      }
      throw e;
    }
    if (result.version !== result.prevVersion) this.broadcastBatch(result, ctx, batch.viewOwners);
    if (batch.filesDeleted > 0) await this.schedulePurge(Date.now() + R2_DELETE_DELAY_MS);
    // The caller gets what their socket gets: never someone else's personal views (a deleted
    // custom field rewrites those too).
    return { ok: true, ...result, ops: opsFor(ctx.userId, result.ops, batch.viewOwners) };
  }

  // ---- deferred R2 deletes (Undo can restore a deleted file for a day) ----

  private async scheduleAlarm(at: number): Promise<void> {
    return this.schedulePurge(at);
  }

  private async schedulePurge(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Purge the R2 objects (file + thumbnail) of attachments deleted more than a day ago,
   * give their bytes back to D1 `shows.storage_bytes`, and schedule the next purge.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    this.expireShareSockets(now);
    await this.sweepPresence(now);
    await this.purgeDeletedFiles(now);
  }

  /**
   * The alarm's presence sweep: close the sockets whose heartbeat stopped and tell the
   * others. Each new connection schedules one (`fetch`), so the ghost a reload leaves goes
   * even when nobody else joins or leaves; it doesn't repeat (no wake-ups while all is well).
   */
  private async sweepPresence(now: number): Promise<void> {
    const due = await this.ctx.storage.get<number>(PRESENCE_SWEEP_KEY);
    if (due !== undefined && due <= now) await this.ctx.storage.delete(PRESENCE_SWEEP_KEY);
    const stale = this.closeStale(now);
    if (stale.length > 0) this.broadcastPresence(stale);
  }

  /**
   * Close the sockets of share links that have expired (their `ShareScope.expiresAt`).
   * Called by the alarm (set for the earliest expiry when a share socket opens) and before
   * every broadcast. Returns how many were closed.
   */
  expireShareSockets(now: number): number {
    const expired = this.openSockets().filter((ws) => {
      const exp = (ws.deserializeAttachment() as SocketAttachment | null)?.share?.expiresAt;
      return typeof exp === "number" && exp <= now;
    });
    return this.revoke(expired);
  }

  /** The earliest expiry among open share sockets, or null. */
  private nextShareExpiry(): number | null {
    let next: number | null = null;
    for (const ws of this.openSockets()) {
      const exp = (ws.deserializeAttachment() as SocketAttachment | null)?.share?.expiresAt;
      if (typeof exp === "number" && (next === null || exp < next)) next = exp;
    }
    return next;
  }

  /**
   * The alarm's work, at `now` (tests pass a time). Returns how many files went (0 when R2
   * or D1 failed: the entries stay on the list and the alarm tries again).
   */
  async purgeDeletedFiles(now: number): Promise<number> {
    const meta = await this.getMeta();
    const { due, next } = dueR2Deletes(this.ctx.storage.sql, now);
    let failed = false;
    if (meta && due.length > 0) {
      // Claimed first (synchronously): without its stored row an entry can't be restored
      // (`pendingFile`), so no row can come back pointing at a file that's about to go, or
      // may already be gone after a failed try. It leaves the list only once the file and
      // its bytes are accounted for.
      for (const d of due) {
        this.ctx.storage.sql.exec(
          "UPDATE pending_r2_deletes SET row = '{\"purging\":true}' WHERE attachment_id = ?",
          d.attachment_id,
        );
      }
      try {
        const keys = due.flatMap((d) => [d.r2_key, thumbnailKey(meta.showId, d.attachment_id)]);
        await this.env.FILES.delete(keys);
        const bytes = due.reduce((n, d) => n + d.size, 0);
        if (bytes > 0) {
          await this.env.DB.prepare(
            "UPDATE shows SET storage_bytes = max(0, storage_bytes - ?1) WHERE id = ?2",
          )
            .bind(bytes, meta.showId)
            .run();
        }
        for (const d of due) {
          this.ctx.storage.sql.exec(
            "DELETE FROM pending_r2_deletes WHERE attachment_id = ?",
            d.attachment_id,
          );
        }
      } catch (e) {
        failed = true;
        logError("purge of deleted files failed; trying again later", e);
      }
    }
    // Failed → again in a while; more than one batch due (500 at a time) → again soon; else
    // when the next one is due, or when the next share link's sockets expire, whichever
    // comes first (one alarm).
    const purge = failed ? now + PURGE_RETRY_MS : due.length >= 500 ? now + 1000 : next;
    // ... or when a presence sweep is due (still one alarm).
    const share = this.nextShareExpiry();
    const sweep = (await this.ctx.storage.get<number>(PRESENCE_SWEEP_KEY)) ?? null;
    const times = [purge, share, sweep].filter((t): t is number => t !== null);
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.min(...times));
    return failed ? 0 : due.length;
  }

  // ---- attachments (the Worker streams the bytes; see routes/attachments.ts) ----

  /** `created_by` of a record, or null if it doesn't exist (upload permission checks). */
  async recordCreator(table: string, id: string): Promise<string | null | undefined> {
    if (!isTableName(table)) return undefined;
    const row = this.ctx.storage.sql
      .exec<{ created_by: string }>(`SELECT created_by FROM "${table}" WHERE id = ?`, id)
      .toArray()[0];
    return row ? row.created_by : undefined;
  }

  /** An attachment row (for serving its file), or null. */
  async attachment(id: string): Promise<AttachmentInfo | null> {
    const row = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM attachments WHERE id = ?", id)
      .toArray()[0];
    if (!row) return null;
    const r = decodeRow("attachments", row) as unknown as AttachmentRow;
    return {
      id: r.id,
      table: r.table,
      record_id: r.record_id,
      field: r.field,
      filename: r.filename,
      content_type: r.content_type,
      size: r.size,
      r2_key: r.r2_key,
      width: r.width,
      height: r.height,
    };
  }

  /**
   * Remember a reserved upload until its PUT (an hour at most). Expired reservations are
   * dropped here.
   */
  async reserveUpload(
    id: string,
    upload: Omit<PendingUpload, "expiresAt" | "position">,
  ): Promise<void> {
    const now = Date.now();
    const all = await this.ctx.storage.list<PendingUpload>({ prefix: UPLOAD_PREFIX });
    const stale = [...all].filter(([, u]) => u.expiresAt < now).map(([k]) => k);
    if (stale.length) await this.ctx.storage.delete(stale);
    // After the record's files and the uploads already reserved for it (in reserve order).
    const { p } = this.ctx.storage.sql
      .exec<{ p: number | null }>(
        'SELECT max(position) AS p FROM attachments WHERE "table" = ? AND record_id = ? AND field = ?',
        upload.table,
        upload.recordId,
        upload.field,
      )
      .one();
    let position = (p ?? 0) + 1;
    for (const [k, u] of all) {
      if (stale.includes(k)) continue;
      if (u.table === upload.table && u.recordId === upload.recordId && u.field === upload.field) {
        position = Math.max(position, (u.position ?? 0) + 1);
      }
    }
    await this.ctx.storage.put(UPLOAD_PREFIX + id, {
      ...upload,
      position,
      expiresAt: now + UPLOAD_TTL_MS,
    });
  }

  /** Claim a reserved upload (once): only by the user who reserved it, before it expires. */
  async takeUpload(id: string, userId: string): Promise<PendingUpload | null> {
    const key = UPLOAD_PREFIX + id;
    const upload = await this.ctx.storage.get<PendingUpload>(key);
    if (!upload || upload.userId !== userId) return null;
    await this.ctx.storage.delete(key);
    return upload.expiresAt >= Date.now() ? upload : null;
  }

  /**
   * Record a generated thumbnail's R2 key. Server bookkeeping, not an edit: not logged and
   * no version bump (clients derive the thumbnail URL from the id).
   */
  async setThumbKey(id: string, key: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE attachments SET thumb_key = ? WHERE id = ?", key, id);
  }

  // ---- script (routes/script.ts: the text lives in R2, re-anchoring runs in the Worker) ----

  /**
   * The show's script and its versions (oldest first), or nulls/empty. Rows without
   * `custom` (the recursive Json type makes RPC stub types too deep for TypeScript).
   */
  async scriptInfo(): Promise<{
    script: Omit<ScriptRow, "custom"> | null;
    versions: Omit<ScriptVersionRow, "custom">[];
  }> {
    const sql = this.ctx.storage.sql;
    const script = sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM scripts LIMIT 1")
      .toArray()[0];
    const versions = sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT * FROM script_versions ORDER BY position, created_at, id",
      )
      .toArray();
    const plain = <T>(
      table: "scripts" | "script_versions",
      row: Record<string, SqlStorageValue>,
    ) => {
      const { custom: _c, ...rest } = decodeRow(table, row);
      return rest as unknown as T;
    };
    return {
      script: script ? plain<Omit<ScriptRow, "custom">>("scripts", script) : null,
      versions: versions.map((v) => plain<Omit<ScriptVersionRow, "custom">>("script_versions", v)),
    };
  }

  /**
   * Was this id ever a script version (deleted now: its history remains, its text may still
   * wait in `pending_r2_deletes`)? Such ids aren't reused.
   */
  async scriptVersionIdUsed(id: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    return (
      sql.exec("SELECT 1 FROM pending_r2_deletes WHERE attachment_id = ? LIMIT 1", id).toArray()
        .length > 0 ||
      sql
        .exec(
          `SELECT 1 FROM changes WHERE "table" = 'script_versions' AND record_id = ? LIMIT 1`,
          id,
        )
        .toArray().length > 0
    );
  }

  /** A version's anchors (without `custom`, as above). */
  async anchorsOf(versionId: string): Promise<Omit<CueAnchorRow, "custom">[]> {
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT * FROM cue_anchors WHERE script_version_id = ? ORDER BY created_at, id",
        versionId,
      )
      .toArray()
      .map((a) => {
        const { custom: _c, ...rest } = decodeRow("cue_anchors", a);
        return rest as unknown as Omit<CueAnchorRow, "custom">;
      });
  }

  /**
   * A script route's batch (`ctx.script`): anchors for cues deleted since the Worker read
   * them are dropped first, in the same synchronous turn as the batch, so a cue deleted
   * mid-import doesn't fail the import.
   */
  async mutateScript(ctx: MutationContext, ops: AnyOp[]): Promise<MutateResult> {
    const sql = this.ctx.storage.sql;
    const kept = ops.filter(
      (op) =>
        !(op.op === "create" && op.table === "cue_anchors") ||
        sql.exec("SELECT 1 FROM cues WHERE id = ?", op.fields.cue_id as string).toArray().length >
          0,
    );
    return this.mutate({ ...ctx, script: true }, kept);
  }

  /**
   * Broadcast a committed batch. Ops on a personal view go only to its owner's sockets;
   * everyone else gets the same message without them (possibly with no ops at all), so
   * their version still advances without a gap.
   */
  private broadcastBatch(
    result: MutateResponse,
    ctx: MutationContext,
    viewOwners: ReadonlyMap<string, string>,
  ): void {
    const ownerOf = (op: AnyResolvedOp) => viewOwnerOf(op, viewOwners);
    const encode = (ops: AnyResolvedOp[]): string | null => {
      const msg: ServerMessage = {
        type: "ops",
        prevVersion: result.prevVersion,
        version: result.version,
        clientId: ctx.clientId ?? "",
        ops,
      };
      const text = JSON.stringify(msg);
      return new TextEncoder().encode(text).byteLength <= MAX_BROADCAST_BYTES ? text : null;
    };
    const textFor = (userId: string | undefined): string | null =>
      encode(opsFor(userId, result.ops, viewOwners));
    const versionText = JSON.stringify({
      type: "version",
      version: result.version,
    } satisfies ServerMessage);
    // Share links past their expiry are closed before they'd see this batch.
    this.expireShareSockets(Date.now());
    const sockets = this.openSockets();
    const shared = sockets.some((ws) => this.ctx.getTags(ws)[0]?.startsWith("share:"));
    if (!shared && !result.ops.some((op) => ownerOf(op) !== undefined)) {
      this.broadcastRaw(textFor(undefined) ?? versionText);
      return;
    }
    const sql = this.ctx.storage.sql;
    // Live rows, else a row this batch deleted (kept in pending_r2_deletes with its row).
    const attachmentOwner = (id: string): { table?: unknown; field?: unknown } | undefined => {
      const live = sql
        .exec<{ table: string; field: string }>(
          'SELECT "table", field FROM attachments WHERE id = ?',
          id,
        )
        .toArray()[0];
      if (live) return live;
      const gone = sql
        .exec<{ row: string }>("SELECT row FROM pending_r2_deletes WHERE attachment_id = ?", id)
        .toArray()[0]?.row;
      try {
        return gone ? (JSON.parse(gone) as { table?: unknown; field?: unknown }) : undefined;
      } catch {
        return undefined;
      }
    };
    const cache = new Map<string | undefined, string>();
    for (const ws of sockets) {
      const key = this.ctx.getTags(ws)[0];
      let text = cache.get(key);
      if (text === undefined) {
        const scope = key?.startsWith("share:")
          ? (ws.deserializeAttachment() as SocketAttachment | null)?.share
          : undefined;
        if (scope) {
          // Share viewers: no personal views at all, then the link's scope (scrubbed).
          const ops = filterOps(
            result.ops.filter((op) => ownerOf(op) === undefined),
            scope,
            { attachmentOwner },
          );
          text = (ops === "refetch" ? null : encode(ops)) ?? versionText;
        } else {
          text = textFor(key) ?? versionText;
        }
        cache.set(key, text);
      }
      try {
        ws.send(text);
      } catch {
        // closing; its close handler updates presence
      }
    }
  }

  /**
   * The show as a JSON string (a SnapshotResponse) as `userId` may see it (shared views
   * plus their own personal views; all views when omitted, for internal use). Serialised
   * here so the Worker passes it straight through instead of re-encoding it.
   */
  async snapshotJson(userId?: string): Promise<string> {
    return JSON.stringify(readSnapshot(this.ctx.storage.sql, userId) satisfies SnapshotResponse);
  }

  /** The snapshot a share link may see (routes/share.ts; src/worker/share-filter.ts). */
  async snapshotForShare(scope: ShareScope): Promise<string> {
    // A user id no view belongs to: shared views only, then the scope's one view.
    const snap = readSnapshot(this.ctx.storage.sql, "\u0000share");
    return JSON.stringify(filterSnapshot(snap, scope) satisfies SnapshotResponse);
  }

  /**
   * The shared view of `table` a share link shows: `asked` if it is one (else null), or
   * with no `asked`, the table's shared default (else its first shared view).
   */
  async sharedViewId(table: string, asked: string | null): Promise<string | null> {
    const sql = this.ctx.storage.sql;
    const row = asked
      ? sql
          .exec<{ id: string }>(
            'SELECT id FROM views WHERE id = ? AND "table" = ? AND owner_user_id IS NULL',
            asked,
            table,
          )
          .toArray()[0]
      : sql
          .exec<{ id: string }>(
            'SELECT id FROM views WHERE "table" = ? AND owner_user_id IS NULL ORDER BY is_default DESC, position, created_at, id LIMIT 1',
            table,
          )
          .toArray()[0];
    return row?.id ?? null;
  }

  /** Health check (GET /api/health): the object answers and its SQLite works. */
  async ping(): Promise<number> {
    return currentVersion(this.ctx.storage.sql);
  }

  /** Changes, newest first; with `userId`, others' personal views are left out. */
  async history(query: HistoryQuery, userId?: string): Promise<HistoryEntry[]> {
    return readHistory(this.ctx.storage.sql, query, userId);
  }

  async fieldOptions(): Promise<FieldOptions> {
    return loadFieldOptions(this.ctx.storage.sql);
  }

  /** Every custom field definition (the importer keeps keys unique against them). */
  async customFields(): Promise<CustomFieldDef[]> {
    return [...loadCustomFields(this.ctx.storage.sql).values()].flat();
  }

  async customTableCount(): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM custom_tables").one()
      .n;
  }

  /** Is `field` a custom attachment field of that record's table (upload-url's check)? */
  async isCustomAttachmentField(table: string, recordId: string, field: string): Promise<boolean> {
    return isCustomAttachmentField(this.ctx.storage.sql, table, recordId, field);
  }

  async version(): Promise<number> {
    return currentVersion(this.ctx.storage.sql);
  }

  /** True when any core table has rows (import refuses to run into a non-empty show). */
  async hasData(): Promise<boolean> {
    // Custom tables' rows count too (importing the Network CSV twice would duplicate it).
    return [...DATA_TABLES, "custom_rows"].some(
      (t) => this.ctx.storage.sql.exec(`SELECT 1 FROM "${t}" LIMIT 1`).toArray().length > 0,
    );
  }

  // ---- moving a show between instances (routes/transfer.ts, do/transfer.ts) ----

  /** Tables, schema, counters and the import marker (GET …/transfer, both sides). */
  async transferInfo(): Promise<TransferDoInfo> {
    return {
      ...baseInfo(this.ctx.storage.sql),
      hasData: await this.hasData(),
      transfer: (await this.ctx.storage.get<TransferState>(TRANSFER_STATE_KEY)) ?? null,
      alarm: await this.ctx.storage.getAlarm(),
    };
  }

  /** The import marker alone (cheap; checked before each file is written). */
  async transferState(): Promise<TransferState | null> {
    return (await this.ctx.storage.get<TransferState>(TRANSFER_STATE_KEY)) ?? null;
  }

  /** A page of a table's raw rows as JSON `{rows, next}` (see `readRowsPage`). */
  async transferRows(
    table: string,
    after: number,
    maxBytes: number,
  ): Promise<TransferResult<{ json: string }>> {
    try {
      return {
        ok: true,
        json: JSON.stringify(readRowsPage(this.ctx.storage.sql, table, after, maxBytes)),
      };
    } catch (e) {
      return transferFailure(e);
    }
  }

  /** Start (or restart) an import: empty staging, marker `importing`. Data untouched. */
  async transferBegin(): Promise<void> {
    beginStaging(this.ctx.storage.sql);
    await this.ctx.storage.put(TRANSFER_STATE_KEY, {
      state: "importing",
      at: Date.now(),
    } satisfies TransferState);
  }

  /** Stage one chunk of rows (JSON array) for `table`. */
  async transferStage(
    table: string,
    rowsJson: string,
  ): Promise<TransferResult<{ staged: number }>> {
    try {
      const state = await this.ctx.storage.get<TransferState>(TRANSFER_STATE_KEY);
      if (state?.state !== "importing") throw new TransferError(409, "No import in progress");
      return { ok: true, staged: stageRows(this.ctx.storage.sql, table, JSON.parse(rowsJson)) };
    } catch (e) {
      return transferFailure(e);
    }
  }

  /**
   * Swap the show's tables for the staged rows (one transaction; refused unless the row
   * counts match `counts`), mark it `imported`, and schedule the purge of any deleted
   * files that came along.
   */
  async transferFinish(
    counts: Record<string, number>,
    sequences: Record<string, number>,
  ): Promise<TransferResult<{ version: number }>> {
    try {
      const state = await this.ctx.storage.get<TransferState>(TRANSFER_STATE_KEY);
      if (state?.state !== "importing") throw new TransferError(409, "No import in progress");
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => applyStaged(sql, counts, sequences));
      const version = currentVersion(sql);
      await this.ctx.storage.put(TRANSFER_STATE_KEY, {
        state: "imported",
        at: Date.now(),
        version,
      } satisfies TransferState);
      const { first } = sql
        .exec<{ first: number | null }>("SELECT min(deleted_at) AS first FROM pending_r2_deletes")
        .one();
      if (first !== null) await this.schedulePurge(first + R2_DELETE_DELAY_MS);
      return { ok: true, version };
    } catch (e) {
      return transferFailure(e);
    }
  }

  /** Tell a user's open sockets their role changed (`{type:"role"}`). Returns how many. */
  async notifyRole(userId: string, role: Role): Promise<number> {
    const sockets = this.ctx.getWebSockets(userId);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att) ws.serializeAttachment({ ...att, readOnly: role === "viewer" });
      this.send(ws, { type: "role", role });
    }
    if (sockets.length > 0) this.broadcastPresence();
    return sockets.length;
  }

  /**
   * A user renamed themselves: their open sockets' presence name follows (members' names
   * are read from D1 everywhere else). Returns how many sockets were theirs.
   */
  async notifyName(userId: string, name: string): Promise<number> {
    const sockets = this.ctx.getWebSockets(userId);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att && !att.share) ws.serializeAttachment({ ...att, name });
    }
    if (sockets.length > 0) this.broadcastPresence();
    return sockets.length;
  }

  /**
   * Show-level fields changed in D1 (name, current session): tell every open socket
   * (`{type:"show"}`). Nothing is stored here; D1 is the source of truth and the meta name
   * refreshes when the show is opened. Returns how many sockets were told.
   */
  async notifyShow(show: { name: string; currentSession: string | null }): Promise<number> {
    const n = this.openSockets().length;
    this.broadcast({ type: "show", name: show.name, currentSession: show.currentSession });
    return n;
  }

  /**
   * Close every socket belonging to a user (removal from the show). Each gets a
   * `revoked` message first so the client stops reconnecting instead of retrying.
   */
  async disconnectUser(userId: string): Promise<number> {
    return this.revoke(this.ctx.getWebSockets(userId));
  }

  /**
   * Close the sockets one session opened (that browser signed out), the same way. The
   * user's other sessions (other browsers and devices) stay connected: their access
   * hasn't changed, and `revoked` is terminal for a client.
   */
  async disconnectSession(sessionId: string): Promise<number> {
    return this.revoke(this.ctx.getWebSockets(sessionTag(sessionId)));
  }

  /** Close a share link's viewers (the link was revoked). */
  async disconnectShare(linkId: string): Promise<number> {
    return this.revoke(this.ctx.getWebSockets(shareTag(linkId)));
  }

  private revoke(sockets: WebSocket[]): number {
    for (const ws of sockets) {
      this.send(ws, { type: "revoked" });
      try {
        ws.close(ACCESS_REVOKED_CODE, "access revoked");
      } catch {
        // already closed
      }
    }
    if (sockets.length > 0) this.onDisconnect(...sockets);
    return sockets.length;
  }

  // ---- WebSocket (Hibernation API) ----

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const internal = request.headers.get(INTERNAL_HEADER) === INTERNAL_MARKER;
    const ours = [...request.headers.keys()].some((h) => h.toLowerCase().startsWith("x-cuesheet-"));
    if (ours && !internal) return new Response("Forged internal headers", { status: 400 });
    const shareHeader = request.headers.get(SHARE_SCOPE_HEADER);
    const share = shareHeader ? (JSON.parse(shareHeader) as ShareScope) : undefined;
    const userId = share ? shareTag(share.linkId) : request.headers.get(USER_ID_HEADER);
    if (!userId) return new Response("Missing user", { status: 400 });
    const meta = await this.getMeta();
    if (!meta) return new Response("Show not initialised", { status: 404 });

    const sessionId = request.headers.get(SESSION_ID_HEADER) ?? undefined;
    const now = Date.now();
    if (share?.expiresAt != null && share.expiresAt <= now) {
      return new Response("Share link expired", { status: 410 });
    }
    // Ghosts (pages gone without a close) leave before the newcomer hears who's here.
    const stale = this.closeStale(now);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, sessionId ? [userId, sessionTag(sessionId)] : [userId]);
    // Close this share link's sockets when it expires (one alarm, shared with R2 purges).
    if (share?.expiresAt != null) await this.scheduleAlarm(share.expiresAt);
    let name = GUEST_NAME;
    if (!share) {
      try {
        name = decodeURIComponent(request.headers.get(NAME_HEADER) ?? "") || "Someone";
      } catch {
        name = "Someone";
      }
    }
    server.serializeAttachment({
      userId,
      name,
      ...(sessionId ? { sessionId } : {}),
      readOnly: !!share || request.headers.get(ROLE_HEADER) === "viewer",
      ...(share ? { share } : {}),
      connectedAt: now,
    } satisfies SocketAttachment);

    const p = this.presence(stale);
    this.send(server, { type: "hello", showId: meta.showId, ...this.presenceFor(server, p) });
    // Lets the client notice changes it missed while disconnected (and refetch).
    this.send(server, { type: "version", version: currentVersion(this.ctx.storage.sql) });
    for (const ws of this.openSockets()) {
      if (ws !== server && !stale.includes(ws)) {
        this.send(ws, { type: "presence", ...this.presenceFor(ws, p) });
      }
    }
    // A connect is often a reload, whose old socket may linger: sweep once it'd be stale.
    await this.schedulePresenceSweep(now + PRESENCE_STALE_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Heartbeat pings never get here: the runtime answers PING_FRAME with PONG_FRAME
    // without waking the object (see the constructor). Edits arrive over HTTP
    // (POST /mutate → mutate()), not the socket; the socket only carries broadcasts.
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.onDisconnect(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.onDisconnect(ws);
  }

  private onDisconnect(...gone: WebSocket[]): void {
    this.broadcastPresence(gone);
  }

  /**
   * Open sockets (minus `gone`): how many people (an account once, however many tabs; a
   * share link's visitors one guest each), how many of them are read-only, how many
   * connections, and who (one entry per user or share link with its connection count;
   * read-only if any of their sockets is).
   */
  private presence(gone: WebSocket[] = []): Presence {
    const open = this.openSockets().filter((ws) => !gone.includes(ws));
    const users = new Map<string, PresenceUser>();
    for (const ws of open) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att) continue;
      const seen = users.get(att.userId);
      if (seen) {
        seen.connections++;
        seen.readOnly = seen.readOnly || !!att.readOnly;
      } else {
        users.set(att.userId, {
          id: att.userId,
          name: att.name ?? "Someone",
          readOnly: !!att.readOnly,
          connections: 1,
        });
      }
    }
    // Members by name, then share links' guests (a stable order for the list).
    const guest = (u: PresenceUser) => (u.id.startsWith("share:") ? 1 : 0);
    const list = [...users.values()].sort(
      (x, y) =>
        guest(x) - guest(y) ||
        x.name.localeCompare(y.name) ||
        (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
    );
    let people = 0;
    let readOnly = 0;
    for (const u of list) {
      const n = guest(u) ? u.connections : 1;
      people += n;
      if (u.readOnly) readOnly += n;
    }
    return { people, clients: open.length, readOnly, users: list };
  }

  /** Presence as `ws` may see it: share visitors get the counts, never members' names. */
  private presenceFor(ws: WebSocket, p: Presence): PresenceCounts {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    return att?.share ? { people: p.people, clients: p.clients, readOnly: p.readOnly } : p;
  }

  private broadcastPresence(gone: WebSocket[] = []): void {
    const dropped = [...gone, ...this.closeStale(Date.now())];
    const p = this.presence(dropped);
    for (const ws of this.openSockets()) {
      if (!dropped.includes(ws)) this.send(ws, { type: "presence", ...this.presenceFor(ws, p) });
    }
  }

  /**
   * Close the open sockets whose page stopped sending heartbeats (PRESENCE_STALE_MS) and
   * return them. Last seen: the runtime's auto-response to the socket's latest PING_FRAME,
   * else its connect. (Sockets from before `connectedAt` existed count as fresh.)
   */
  private closeStale(now: number): WebSocket[] {
    const stale = this.openSockets().filter((ws) => {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      return now - Math.max(pinged, att?.connectedAt ?? now) > PRESENCE_STALE_MS;
    });
    for (const ws of stale) {
      try {
        ws.close(STALE_SOCKET_CODE, "no heartbeat");
      } catch {
        // already closed
      }
    }
    return stale;
  }

  /** Have the alarm sweep presence at `at` (the latest connection's wins; `sweepPresence`). */
  private async schedulePresenceSweep(at: number): Promise<void> {
    await this.ctx.storage.put(PRESENCE_SWEEP_KEY, at);
    await this.scheduleAlarm(at);
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private broadcast(msg: ServerMessage, except?: WebSocket): void {
    for (const ws of this.openSockets()) if (ws !== except) this.send(ws, msg);
  }

  /** Broadcast an already-serialised message to every open socket. */
  private broadcastRaw(text: string): void {
    for (const ws of this.openSockets()) {
      try {
        ws.send(text);
      } catch {
        // closing; its close handler updates presence
      }
    }
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket went away between listing and sending; its close handler will update presence.
    }
  }
}
