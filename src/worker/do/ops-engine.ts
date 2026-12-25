// Applies batches of ops to a show's SQLite (see src/shared/ops.ts and
// docs/decisions/0006-mutation-ops-and-sync.md). Runs synchronously inside
// `ctx.storage.transactionSync`, so any thrown OpError rolls the whole batch back.
import type { Role } from "../../shared/api";
import {
  CUSTOM_FIELD_CORE_TABLES,
  type CustomFieldDef,
  checkCustomValue,
  checkFieldOptions,
  customTableId,
  customTableRef,
  isCustomFieldType,
  isCustomKey,
  isFieldTable,
  isStoredType,
  refitValue,
} from "../../shared/custom-fields";
import { isValidId, newId } from "../../shared/ids";
import type {
  AnyOp,
  AnyResolvedOp,
  DeleteOp,
  FieldValues,
  HistoryEntry,
  Joins,
  MetaFields,
  Placement,
  ShowSettings,
  SnapshotResponse,
  UnlinkOp,
} from "../../shared/ops";
import {
  compareOrder,
  effectivePlacement,
  type OrderIndex,
  orderKeyFor,
  PlacementError,
} from "../../shared/order";
import {
  isPageMap,
  type PageMapEntry,
  pageForBlock,
  SCRIPT_SOURCE_FIELD,
  SCRIPT_SOURCES,
} from "../../shared/script";
import {
  DATA_TABLES,
  FIELDS,
  type FieldOptions,
  type FieldSpec,
  fieldSpec,
  isAttachmentField,
  isOrderedTable,
  isTableName,
  isViewTable,
  LINKS,
  type LinkSpec,
  linkSpec,
  RETIRED_COLUMNS,
  retiredColumn,
  TABLE_NAMES,
  type TableName,
  type ViewTable,
} from "../../shared/tables";
import { isPixelSize, isUnit, UNITS } from "../../shared/units";
import {
  DEFAULT_VIEW_NAMES,
  defaultViewConfig,
  MAX_PERSONAL_VIEWS,
  sanitizeViewConfig,
  viewConfigError,
  viewFieldsFor,
} from "../../shared/views";

export interface MutationContext {
  userId: string;
  role: Role;
  /** The sending store's id (echoed in the broadcast); null for server-side batches. */
  clientId: string | null;
  /** Import only: accept `created_at` in create fields. */
  allowCreatedAt?: boolean;
  /**
   * The upload route only: may create `attachments` rows (with their server-set fields).
   * Clients can't, except to restore a deleted one (Undo) whose file is still kept.
   */
  upload?: boolean;
  /**
   * The script routes only (routes/script.ts): may create `script_versions` rows and write
   * their server-set fields (text key, counts, page map, stats).
   */
  script?: boolean;
}

/** How long a deleted attachment's R2 objects are kept (for Undo) before the alarm purges them. */
export const R2_DELETE_DELAY_MS = 24 * 60 * 60 * 1000;

export class OpError extends Error {
  constructor(
    message: string,
    readonly opIndex: number | undefined,
    readonly status: 400 | 403 = 400,
  ) {
    super(message);
  }
}

export interface BatchResult {
  prevVersion: number;
  version: number;
  ops: AnyResolvedOp[];
}

const MAX_TEXT = 100_000;
/** Custom values without a field definition: at most this much JSON per row. */
export const MAX_FREE_FORM_BYTES = 16 * 1024;
/** What history records instead of a sensitive custom field's value. */
export const HIDDEN_VALUE = "(hidden)";
/** Largest a row may be, as UTF-8 JSON. */
export const MAX_ROW_BYTES = 512 * 1024;
const DONE_STATUS = "Done";
/** Keys that could pollute prototypes when custom objects are merged. */
export const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();
const byteLength = (v: unknown) => encoder.encode(JSON.stringify(v)).byteLength;

type DbRow = Record<string, SqlStorageValue>;
type WireRow = Record<string, unknown>;

/** Quote an identifier. Only ever called with names from our own specs. */
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function currentVersion(sql: SqlStorage): number {
  const row = sql.exec<{ v: number | null }>("SELECT max(version) AS v FROM changes").one();
  return row.v ?? 0;
}

export function loadFieldOptions(sql: SqlStorage): FieldOptions {
  const out: FieldOptions = {};
  const rows = sql
    .exec<{ table: string; field: string; value: string; color: string }>(
      'SELECT "table", field, value, color FROM field_options ORDER BY "table", field, position',
    )
    .toArray();
  for (const r of rows) {
    const key = `${r.table}.${r.field}` as keyof FieldOptions;
    const list = out[key] ?? [];
    list.push({ value: r.value, color: r.color });
    out[key] = list;
  }
  return out;
}

/** DB row → wire row (JSON columns parsed, booleans as booleans). */
export function decodeRow(table: TableName, row: DbRow): WireRow {
  const out: WireRow = { ...row };
  for (const col of Object.keys(RETIRED_COLUMNS[table] ?? {})) delete out[col];
  out.custom = parseJson(row.custom, {});
  for (const [name, spec] of Object.entries(FIELDS[table]) as [string, FieldSpec][]) {
    if (spec.type === "bool") out[name] = row[name] === 1;
    else if (spec.type === "multiselect") out[name] = parseJson(row[name], []);
    else if (spec.type === "json" || spec.type === "pixel_size") {
      out[name] = parseJson(row[name], null);
    }
  }
  return out;
}

function parseJson<T>(v: SqlStorageValue | undefined, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/** Wire value → SQL value for one column. */
function encodeValue(spec: FieldSpec | undefined, value: unknown): SqlStorageValue {
  if (value === null || value === undefined) {
    if (spec?.type === "multiselect") return "[]";
    if (spec?.type === "bool") return 0;
    return null;
  }
  if (spec?.type === "bool") return value ? 1 : 0;
  if (spec?.type === "multiselect" || spec?.type === "json" || typeof value === "object") {
    return JSON.stringify(value);
  }
  return value as SqlStorageValue;
}

function defaultValue(spec: FieldSpec): unknown {
  if (spec.type === "bool") return false;
  if (spec.type === "multiselect") return [];
  if (spec.type === "json") return {};
  return null;
}

const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One batch. Construct, call `run(ops)` inside a storage transaction. Keeps no state
 * between batches.
 */
export class Batch {
  private readonly resolved: AnyResolvedOp[] = [];
  /**
   * Personal views this batch touched → their owner. Ops on them are private: the ShowDO
   * sends them only to that owner's sockets.
   */
  readonly viewOwners = new Map<string, string>();
  /** Attachments this batch deleted (directly or by cascade): their files wait for purge. */
  filesDeleted = 0;
  private options: Map<string, Set<string>> | null = null;
  /** Custom field definitions by field table (`cues`, `custom:<id>`); reset on writes. */
  private fieldDefs: Map<string, CustomFieldDef[]> | null = null;
  /**
   * Per custom link field (definition id): linked record id → rows that (may) hold it, so
   * deleting many records doesn't search every row for each. Built on first use; writes
   * add to it, and values that have gone are noticed when the row is read.
   */
  private readonly linkRows = new Map<string, Map<string, Set<string>>>();
  private opIndex = 0;
  private readonly now: number;

  constructor(
    private readonly sql: SqlStorage,
    private readonly ctx: MutationContext,
    now = Date.now(),
  ) {
    this.now = now;
  }

  run(ops: unknown): BatchResult {
    if (!Array.isArray(ops)) throw new OpError("ops must be an array", undefined);
    // Roles are checked per op (checkRole): viewers may still manage their own views.
    const prevVersion = currentVersion(this.sql);
    ops.forEach((raw, i) => {
      this.opIndex = i;
      this.apply(this.parse(raw));
    });
    return { prevVersion, version: currentVersion(this.sql), ops: this.resolved };
  }

  private fail(message: string, status: 400 | 403 = 400): never {
    throw new OpError(message, this.opIndex, status);
  }

  private unknownField(table: TableName, name: string): never {
    const replacement = retiredColumn(table, name);
    if (replacement) {
      this.fail(`${table}.${name} was replaced by ${replacement}; reload the page`);
    }
    this.fail(`unknown field ${table}.${name}`);
  }

  /**
   * A note create from a client older than migration 0009 (a tab left open across the
   * update) still sends `content_id`: create the note without it, then link that content
   * (`notes.content`), so note-taking in a stale tab keeps working. Updates of `content_id`
   * are refused instead (`unknownField`): an old tab can't see the note's other content,
   * so there's no safe translation. Remove once no client predates 0009.
   */
  private createLegacyNote(op: Extract<AnyOp, { op: "create" }>) {
    const { content_id: contentId, ...fields } = op.fields as Record<string, unknown>;
    if (contentId !== null && typeof contentId !== "string") {
      this.fail("notes.content_id must be a content id or null");
    }
    this.create(op.table, op.id, fields as typeof op.fields, op);
    if (contentId !== null) this.link("notes", op.id, "content", contentId);
  }

  // ---- shape ----

  private parse(raw: unknown): AnyOp {
    if (!isPlainObject(raw)) this.fail("op must be an object");
    if (raw.op === "meta") {
      if (!isPlainObject(raw.fields)) this.fail("fields must be an object");
      return { op: "meta", fields: raw.fields as MetaFields };
    }
    const { op, table, id } = raw;
    if (!isTableName(table)) this.fail(`unknown table ${String(table)}`);
    if (!isValidId(id)) this.fail("id must be an id string");
    const placement = () => {
      for (const k of ["after", "before"] as const) {
        const v = raw[k];
        if (v !== undefined && v !== null && !isValidId(v)) this.fail(`${k} must be an id or null`);
      }
      return {
        ...(raw.after !== undefined ? { after: raw.after as string | null } : {}),
        ...(raw.before !== undefined ? { before: raw.before as string | null } : {}),
      };
    };
    switch (op) {
      case "create":
      case "update": {
        if (!isPlainObject(raw.fields)) this.fail("fields must be an object");
        if (op === "update") return { op, table, id, fields: raw.fields };
        return { op, table, id, fields: raw.fields, ...placement() };
      }
      case "delete":
        return { op, table, id };
      case "move":
        if (!isOrderedTable(table)) this.fail(`${table} has no show order`);
        return { op, table, id, ...placement() };
      case "link":
      case "unlink": {
        const { field, targetId, position } = raw;
        if (typeof field !== "string") this.fail("field must be a string");
        if (!isValidId(targetId)) this.fail("targetId must be an id");
        if (op === "unlink") return { op, table, id, field, targetId };
        if (position !== undefined && !(Number.isInteger(position) && (position as number) >= 0)) {
          this.fail("position must be a non-negative integer");
        }
        return {
          op,
          table,
          id,
          field,
          targetId,
          ...(position !== undefined ? { position: position as number } : {}),
        };
      }
      default:
        this.fail(`unknown op ${String(op)}`);
    }
  }

  private apply(op: AnyOp): void {
    if (op.op !== "meta" && (op.table === "custom_fields" || op.table === "custom_tables")) {
      this.resetFieldDefs();
    }
    switch (op.op) {
      case "meta":
        this.setMeta(op.fields as Record<string, unknown>);
        break;
      case "create":
        if (op.table === "notes" && Object.hasOwn(op.fields, "content_id")) {
          this.createLegacyNote(op);
          break;
        }
        this.create(op.table, op.id, op.fields, op);
        break;
      case "update":
        this.update(op.table, op.id, op.fields);
        break;
      case "delete":
        this.delete(op);
        break;
      case "move":
        this.move(op.table, op.id, op);
        break;
      case "link":
        this.link(op.table, op.id, op.field, op.targetId, op.position);
        break;
      case "unlink":
        this.unlink(op);
        break;
    }
  }

  // ---- permissions ----

  /**
   * Commenters may only touch notes they created. Views: anyone (viewers too) may manage
   * their own personal views; only editors/owners shared ones; nobody someone else's.
   * `created` holds a create's requested fields (a view's owner_user_id). Attachments follow
   * their record: editors any; commenters only on notes they created.
   */
  private checkRole(table: TableName, existing: DbRow | null, created?: FieldValues): void {
    const { role, userId } = this.ctx;
    if (table === "attachments") {
      if (role === "owner" || role === "editor") return;
      const parentTable = existing ? existing.table : created?.table;
      const parentId = existing ? existing.record_id : created?.record_id;
      if (role === "commenter" && parentTable === "notes" && typeof parentId === "string") {
        if (this.getRow("notes", parentId)?.created_by === userId) return;
        this.fail("Commenters can only attach files to their own notes", 403);
      }
    }
    if (table === "views") {
      const viewOwner = existing ? existing.owner_user_id : (created?.owner_user_id ?? null);
      if (viewOwner === userId) return;
      if (viewOwner !== null) this.fail("That view belongs to someone else", 403);
      if (role === "owner" || role === "editor") return;
      this.fail("Only editors can change shared views", 403);
    }
    if (role === "owner" || role === "editor") return;
    if (role === "commenter" && table === "notes") {
      if (!existing || existing.created_by === userId) return;
      this.fail("Commenters can only change their own notes", 403);
    }
    this.fail(
      role === "commenter" ? "Commenters can only change notes" : "Viewers can't make changes",
      403,
    );
  }

  // ---- show settings (the meta row) ----

  /** The `meta` op: show-level settings (editors and owners). */
  private setMeta(fields: Record<string, unknown>): void {
    const { role } = this.ctx;
    if (role !== "owner" && role !== "editor") {
      this.fail("Only editors can change show settings", 403);
    }
    const row = this.sql.exec<DbRow>("SELECT * FROM meta WHERE id = 1").toArray()[0];
    if (!row) this.fail("Show not initialised");
    const changed: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(fields)) {
      if (name !== "default_unit") this.fail(`unknown show setting ${name}`);
      if (value !== null && !isUnit(value)) {
        this.fail(`default_unit must be one of ${UNITS.join(", ")} or null`);
      }
      if (!sameValue(row[name], value)) changed[name] = value;
    }
    const keys = Object.keys(changed);
    if (keys.length === 0) return;
    this.sql.exec(
      `UPDATE meta SET ${keys.map((k) => `${q(k)} = ?`).join(", ")} WHERE id = 1`,
      ...keys.map((k) => changed[k] as SqlStorageValue),
    );
    // History: table "meta", record "show" (not a TableName; readers pass it through).
    for (const k of keys) this.log("meta" as TableName, "show", k, row[k] ?? null, changed[k]);
    this.resolved.push({ op: "meta", fields: changed as MetaFields });
  }

  // ---- reads ----

  private getRow(table: TableName, id: string): DbRow | null {
    return this.sql.exec<DbRow>(`SELECT * FROM ${q(table)} WHERE id = ?`, id).toArray()[0] ?? null;
  }

  private mustGet(table: TableName, id: string): DbRow {
    const row = this.getRow(table, id);
    if (!row) this.fail(`${table} ${id} not found`);
    return row;
  }

  private optionSet(table: TableName, field: string): Set<string> {
    if (!this.options) {
      this.options = new Map();
      for (const [key, opts] of Object.entries(loadFieldOptions(this.sql))) {
        this.options.set(key, new Set(opts.map((o) => o.value)));
      }
    }
    return this.options.get(`${table}.${field}`) ?? new Set();
  }

  // ---- validation ----

  /** Validate and normalise one field value from a client. */
  private validate(
    table: TableName,
    field: string,
    spec: FieldSpec,
    value: unknown,
    allowAuto = false,
  ): unknown {
    const label = `${table}.${field}`;
    if (spec.auto && !allowAuto) this.fail(`${label} is set automatically`);
    if ((spec.type === "select" || spec.type === "ref") && value === "") value = null;
    if (table === "views") this.validateViewField(field, value);
    if (value === null) {
      if (spec.type === "bool") this.fail(`${label} must be true or false`);
      if (spec.type === "json") this.fail(`${label} can't be empty`);
      return spec.type === "multiselect" ? [] : null;
    }
    switch (spec.type) {
      case "json":
        if (byteLength(value) > MAX_TEXT) this.fail(`${label} is too large`);
        return value;
      case "text":
        if (typeof value !== "string") this.fail(`${label} must be text`);
        if (value.length > MAX_TEXT) this.fail(`${label} is too long`);
        return value;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          this.fail(`${label} must be a number`);
        }
        this.checkRange(label, spec, value);
        return value;
      case "measurement":
        // Meters. Lengths are never negative.
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          this.fail(`${label} must be a length in meters (a number ≥ 0)`);
        }
        this.checkRange(label, spec, value);
        return value;
      case "pixel_size":
        if (!isPixelSize(value)) this.fail(`${label} must be {w, h} in whole pixels`);
        return { w: value.w, h: value.h };
      case "bool":
        if (typeof value !== "boolean") this.fail(`${label} must be true or false`);
        return value;
      case "select": {
        if (typeof value !== "string" || !this.optionSet(table, field).has(value)) {
          this.fail(`${label}: "${String(value)}" is not an option`);
        }
        return value;
      }
      case "multiselect": {
        if (!Array.isArray(value)) this.fail(`${label} must be a list`);
        const opts = this.optionSet(table, field);
        const seen = new Set<string>();
        for (const v of value) {
          if (typeof v !== "string" || !opts.has(v)) {
            this.fail(`${label}: "${String(v)}" is not an option`);
          }
          if (seen.has(v)) this.fail(`${label}: "${v}" is listed twice`);
          seen.add(v);
        }
        return value;
      }
      case "ref": {
        const target = spec.ref as TableName;
        if (typeof value !== "string" || !this.getRow(target, value)) {
          this.fail(`${label}: ${target} ${String(value)} not found`);
        }
        return value;
      }
    }
  }

  /** A FieldSpec's `integer` / `min` / `max`. */
  private checkRange(label: string, spec: FieldSpec, value: number): void {
    if (spec.integer && !Number.isInteger(value)) this.fail(`${label} must be a whole number`);
    if (spec.min !== undefined && (spec.minExclusive ? value <= spec.min : value < spec.min)) {
      this.fail(`${label} must be ${spec.minExclusive ? "more than" : "at least"} ${spec.min}`);
    }
    if (spec.max !== undefined && value > spec.max) {
      this.fail(`${label} must be at most ${spec.max}`);
    }
  }

  /** Extra checks for `views` fields (beyond their FieldSpec type). */
  private validateViewField(field: string, value: unknown): void {
    switch (field) {
      case "table": {
        if (!isViewTable(value)) {
          this.fail(`views.table must be one of ${DATA_TABLES.join(", ")} or custom:<id>`);
        }
        const custom = customTableId(value);
        if (custom && !this.getRow("custom_tables", custom)) {
          this.fail(`views.table: custom table ${custom} not found`);
        }
        break;
      }
      case "name":
        if (typeof value === "string" && value.length > 100) this.fail("views.name is too long");
        break;
      case "owner_user_id":
        // Only yourself (a personal view) or null (shared); checkRole does the role part.
        if (value !== null && value !== this.ctx.userId) {
          this.fail("A personal view must belong to you", 403);
        }
        break;
      case "config": {
        // Structure here; the table-aware check (sanitizeConfig) runs once the table is known.
        const error = viewConfigError(value);
        if (error) this.fail(`views.${error}`);
        break;
      }
    }
  }

  /** The config rebuilt from known keys, or a 400 naming what's wrong (`sanitizeViewConfig`). */
  private sanitizeConfig(table: ViewTable, value: unknown): unknown {
    const r = sanitizeViewConfig(
      table,
      value,
      viewFieldsFor(table, this.fieldsOf(table), (t) => this.fieldsOf(t)),
    );
    if ("error" in r) this.fail(`views.${r.error}`);
    return r.config;
  }

  /** A surface's parent may not be itself or one of its own regions (no cycles). */
  private checkParent(id: string, parentId: unknown): void {
    if (typeof parentId !== "string") return;
    const seen = new Set<string>();
    let cur: string | null = parentId;
    while (cur !== null) {
      if (cur === id) this.fail("surfaces.parent_id: a surface can't be inside itself");
      if (seen.has(cur)) break; // an existing cycle (shouldn't happen): stop walking
      seen.add(cur);
      const next: { p: string | null } | undefined = this.sql
        .exec<{ p: string | null }>("SELECT parent_id AS p FROM surfaces WHERE id = ?", cur)
        .toArray()[0];
      cur = next?.p ?? null;
    }
  }

  /** At most MAX_PERSONAL_VIEWS personal views per user and table. */
  private checkPersonalCap(table: string, owner: string): void {
    const { n } = this.sql
      .exec<{ n: number }>(
        'SELECT count(*) AS n FROM views WHERE "table" = ? AND owner_user_id = ?',
        table,
        owner,
      )
      .one();
    if (n >= MAX_PERSONAL_VIEWS) {
      this.fail(`At most ${MAX_PERSONAL_VIEWS} personal views per table`);
    }
  }

  private noteViewOwner(table: TableName, id: string, row: DbRow): void {
    if (table === "views" && typeof row.owner_user_id === "string") {
      this.viewOwners.set(id, row.owner_user_id);
    }
  }

  /** Setting `is_default` on a shared view clears it on the table's other shared views. */
  private afterViewWrite(id: string): void {
    const row = this.getRow("views", id);
    if (row?.is_default !== 1) return;
    if (row.owner_user_id !== null) this.fail("Only a shared view can be the default");
    const others = this.sql
      .exec<DbRow>(
        'SELECT * FROM views WHERE "table" = ? AND owner_user_id IS NULL AND is_default = 1 AND id != ?',
        row.table,
        id,
      )
      .toArray();
    for (const o of others) this.write("views", o.id as string, o, { is_default: false });
  }

  /**
   * Shape and keys only. Sizes are checked per value (`checkCustomValue`), for free-form keys
   * (`checkFreeFormRow`) and per row (`checkRowSize`): a cap on one op's values together would
   * refuse the undo of a delete, which sends a row's values at once.
   */
  private validateCustom(value: unknown): Record<string, unknown> {
    if (!isPlainObject(value)) this.fail("custom must be an object");
    for (const k of Object.keys(value)) {
      if (!k || k.length > 64) this.fail("custom field keys must be 1–64 characters");
      if (RESERVED_KEYS.has(k)) this.fail(`custom field key "${k}" is not allowed`);
    }
    return value;
  }

  // ---- history ----

  private log(table: TableName, recordId: string, field: string, oldV: unknown, newV: unknown) {
    // Sensitive custom fields (passwords…) never reach the history.
    if (field.startsWith("custom.")) {
      const def = this.fieldFor(table, recordId, field.slice(7));
      if (def?.options.sensitive) {
        oldV = oldV === undefined ? undefined : HIDDEN_VALUE;
        newV = newV === undefined ? undefined : HIDDEN_VALUE;
      } else if (oldV !== undefined && this.wasHidden(table, recordId, field)) {
        // Written while the field was sensitive: stays hidden after the flag is removed.
        oldV = HIDDEN_VALUE;
      }
    } else if (field === "*") {
      oldV = this.redactRow(table, oldV, recordId);
      newV = this.redactRow(table, newV, recordId);
    }
    this.sql.exec(
      'INSERT INTO changes (ts, user_id, "table", record_id, field, old, new, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      this.now,
      this.ctx.userId,
      table,
      recordId,
      field,
      json(oldV),
      json(newV),
      this.ctx.clientId,
    );
  }

  // ---- order ----

  /** An ordered table's `OrderIndex`, each lookup answered from an SQL index. */
  private orderIndex(table: TableName, excludeId = ""): OrderIndex {
    const t = q(table);
    const one = (where: string, order: string, ...args: SqlStorageValue[]) =>
      this.sql
        .exec<{ id: string; order_key: string }>(
          `SELECT id, order_key FROM ${t} WHERE ${where} AND id != ? ${order} LIMIT 1`,
          ...args,
          excludeId,
        )
        .toArray()[0];
    const up = "ORDER BY order_key";
    const down = "ORDER BY order_key DESC";
    return {
      key: (id) => one("id = ?", "", id)?.order_key,
      first: () => one("1", up)?.order_key ?? null,
      last: () => one("1", down)?.order_key ?? null,
      next: (key) => one("order_key > ?", up, key)?.order_key ?? null,
      prev: (key) => one("order_key < ?", down, key)?.order_key ?? null,
      lastInScene: (sceneId) => one("scene_id IS ?", `${down}, id DESC`, sceneId)?.id,
    };
  }

  private orderKey(table: TableName, placement: Placement, excludeId?: string): string {
    try {
      return orderKeyFor(this.orderIndex(table, excludeId), placement);
    } catch (e) {
      if (e instanceof PlacementError) this.fail(e.message);
      throw e;
    }
  }

  // ---- ops ----

  private create(table: TableName, id: string, requested: FieldValues, placement: Placement) {
    let fields = requested;
    if (table === "script_versions" && !this.ctx.script) {
      this.fail("Script versions are created by importing a script", 403);
    }
    const restoring = table === "attachments" && !this.ctx.upload ? this.pendingFile(id) : null;
    if (table === "attachments" && !this.ctx.upload) {
      if (!restoring) this.fail("Files are attached by uploading them", 403);
      // Undo of a delete: the row comes back exactly as it was (the client's fields are
      // ignored), pointing at the same R2 file, which is kept until purged.
      fields = restoring;
    }
    this.checkRole(table, null, fields);
    if (this.getRow(table, id)) this.fail(`${table} ${id} already exists`);
    const row: WireRow = { id };
    for (const [name, spec] of Object.entries(FIELDS[table]) as [string, FieldSpec][]) {
      row[name] = defaultValue(spec);
    }
    row.custom = {};
    row.created_at = this.now;
    for (const [name, value] of Object.entries(fields)) {
      if (name === "custom") {
        row.custom = this.validateCustom(value);
      } else if (name === "created_at" && this.ctx.allowCreatedAt) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          this.fail("created_at must be a number");
        }
        row.created_at = value;
      } else {
        const spec = fieldSpec(table, name);
        if (!spec) this.unknownField(table, name);
        row[name] = this.validate(table, name, spec, value, this.allowAuto(table));
      }
    }
    if (table === "custom_rows" && typeof row.table_id !== "string") {
      this.fail("custom_rows.table_id is required");
    }
    if (table === "shots" && typeof row.shot_list_id !== "string") {
      this.fail("shots.shot_list_id is required");
    }
    if (table === "custom_fields") this.prepareCustomField(id, row, null);
    row.custom = this.checkCustomValues(table, row, row.custom as Record<string, unknown>);
    if (table === "attachments") {
      if (restoring) this.sql.exec("DELETE FROM pending_r2_deletes WHERE attachment_id = ?", id);
      this.prepareAttachment(row);
    }
    if (table === "content_versions") this.prepareVersion(row);
    if (table === "scripts") this.prepareScript(id, row, true);
    if (table === "script_versions") this.prepareScriptVersion(id, row, true);
    if (table === "cue_anchors") this.prepareAnchor(row, true);
    if (table === "surfaces") this.checkParent(id, row.parent_id);
    if (table === "views") {
      if (!isViewTable(row.table)) this.fail("views.table is required");
      row.config =
        "config" in fields
          ? this.sanitizeConfig(row.table, row.config)
          : defaultViewConfig(row.table);
      if (typeof row.owner_user_id === "string")
        this.checkPersonalCap(row.table, row.owner_user_id);
    }
    row.created_by = this.ctx.userId;
    row.updated_at = this.now;
    row.updated_by = this.ctx.userId;
    // Undo of a delete recreates the row under its old id: it keeps its original author and
    // creation time (from this show's own history, never from the client), so a restored
    // note still says who wrote it and sorts where it was. Below editor only for your own
    // rows: the fields are the client's, so reusing the id of someone else's deleted note
    // would put your words under their name.
    const old = table === "attachments" ? null : this.deletedRow(table, id);
    const { role, userId } = this.ctx;
    const was = role === "owner" || role === "editor" || old?.created_by === userId ? old : null;
    if (was) {
      if (typeof was.created_at === "number") row.created_at = was.created_at;
      if (typeof was.created_by === "string") row.created_by = was.created_by;
    }
    let used: Placement | undefined;
    if (isOrderedTable(table)) {
      used = this.createPlacement(table, placement, row.scene_id as string | null | undefined);
      row.order_key = this.orderKey(table, used);
    }
    this.checkRowSize(table, row);
    if (table === "notes" && row.status === DONE_STATUS) {
      const kept = was?.status === DONE_STATUS && typeof was.completed_at === "number";
      row.completed_at = kept ? was.completed_at : this.now;
      row.completed_by = kept ? (was.completed_by ?? null) : this.ctx.userId;
    }

    const cols = Object.keys(row);
    this.sql.exec(
      `INSERT INTO ${q(table)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      ...cols.map((c) => encodeValue(c === "custom" ? undefined : fieldSpec(table, c), row[c])),
    );
    this.log(table, id, "*", undefined, row);
    this.checkFreeFormRow(table, row);
    this.noteCustomWrite(table, row);
    const { id: _id, ...rest } = row;
    this.resolved.push({
      op: "create",
      table,
      id,
      fields: rest,
      ...(used ? { placement: used } : {}),
    });
    if (table === "views") {
      if (typeof row.owner_user_id === "string") this.viewOwners.set(id, row.owner_user_id);
      this.afterViewWrite(id);
    }
    if (table === "content_versions") this.afterVersionWrite(id);
    if (table === "cue_anchors") this.syncCuePage(row);
    if (table === "custom_fields") {
      // A field defined over a key rows already use (free-form values): values that don't
      // fit the field are cleared.
      this.resetFieldDefs();
      this.afterCustomFieldUpdate(null, this.mustGet("custom_fields", id));
    }
  }

  /** The row as it was when `id` was last deleted (its `changes` log entry), or null. */
  private deletedRow(table: TableName, id: string): Record<string, unknown> | null {
    const hit = this.sql
      .exec<{ old: string | null }>(
        `SELECT old FROM changes WHERE "table" = ? AND record_id = ? AND field = '*' AND new IS NULL ORDER BY version DESC LIMIT 1`,
        table,
        id,
      )
      .toArray()[0];
    return hit?.old ? parseJson<Record<string, unknown> | null>(hit.old, null) : null;
  }

  /**
   * Server-set fields a create may carry: attachments (the upload route, or a restore
   * rebuilt from the stored row) and the script route's versions. Updates: only the latter.
   */
  private allowAuto(table: TableName): boolean {
    return table === "attachments" || (table === "script_versions" && !!this.ctx.script);
  }

  // ---- script (R20; src/shared/script.ts, routes/script.ts) ----

  /** One script per show; its current version must be one of its own. */
  private prepareScript(id: string, row: WireRow, creating: boolean): void {
    if (creating) {
      const other = this.sql.exec("SELECT 1 FROM scripts WHERE id != ? LIMIT 1", id).toArray();
      if (other.length > 0) this.fail("The show already has a script");
    }
    const v = row.current_version_id;
    if (typeof v === "string" && this.getRow("script_versions", v)?.script_id !== id) {
      this.fail("scripts.current_version_id must be a version of this script");
    }
  }

  /**
   * A version's server-set fields are well-formed (the route computed them); its
   * `attachment_id` must be the version's own `source_file` upload.
   */
  private prepareScriptVersion(id: string, row: WireRow, creating: boolean): void {
    if (creating) {
      if (typeof row.text_key !== "string") this.fail("script_versions.text_key is required");
      if (!isPageMap(row.page_map)) this.fail("script_versions.page_map is malformed");
      if (!Number.isInteger(row.block_count) || (row.block_count as number) < 1) {
        this.fail("script_versions.block_count must be a positive whole number");
      }
      if (
        typeof row.source !== "string" ||
        !(SCRIPT_SOURCES as readonly string[]).includes(row.source)
      ) {
        this.fail(`script_versions.source must be one of ${SCRIPT_SOURCES.join(", ")}`);
      }
      if (row.imported_at === null) row.imported_at = this.now;
      if (row.position === null) {
        const { p } = this.sql
          .exec<{ p: number | null }>(
            "SELECT max(position) AS p FROM script_versions WHERE script_id = ?",
            row.script_id as string,
          )
          .one();
        row.position = (p ?? 0) + 1;
      }
    } else if ("page_map" in row && !isPageMap(row.page_map)) {
      this.fail("script_versions.page_map is malformed");
    }
    const a = row.attachment_id;
    if (typeof a === "string") {
      const file = this.getRow("attachments", a);
      if (
        file?.table !== "script_versions" ||
        file.record_id !== id ||
        file.field !== SCRIPT_SOURCE_FIELD
      ) {
        this.fail("script_versions.attachment_id must be a file uploaded to this version");
      }
    }
  }

  /**
   * Anchor checks (the DO doesn't have the text; the client's engine checked the rest):
   * one per cue and version; block < the version's block_count; offset/length ≥ 0 (by
   * the field specs); no position only for a "missing" anchor. `page` is derived from the
   * block through the version's page map. Mutates `row` (the full row: create, or the
   * merged row of an update).
   */
  private prepareAnchor(row: WireRow, creating: boolean): void {
    for (const k of ["cue_id", "script_version_id"]) {
      if (typeof row[k] !== "string") this.fail(`cue_anchors.${k} is required`);
    }
    const version = this.mustGet("script_versions", row.script_version_id as string);
    if (creating) {
      const dup = this.sql
        .exec(
          "SELECT 1 FROM cue_anchors WHERE cue_id = ? AND script_version_id = ?",
          row.cue_id as string,
          row.script_version_id as string,
        )
        .toArray();
      if (dup.length > 0) this.fail("That cue already has an anchor in this script version");
      if (row.state === null) row.state = "manual";
    }
    if (row.block === null) {
      if (row.state !== "missing") {
        this.fail('cue_anchors.block is required unless the anchor is "missing"');
      }
      row.offset = null;
      row.length = null;
      row.page = null;
      return;
    }
    const count = Number(version.block_count ?? 0);
    if ((row.block as number) >= count) {
      this.fail(`cue_anchors.block must be less than ${count} (the version's block count)`);
    }
    if (row.offset === null) row.offset = 0;
    if (row.length === null) row.length = 0;
    const map = parseJson<PageMapEntry[]>(version.page_map, []);
    row.page = pageForBlock(map, row.block as number)?.page ?? null;
  }

  /**
   * The page label an anchor gives its cue: undefined when the anchor's version isn't the
   * script's current one (the cue keeps its page), null when it has no position there
   * (a `missing` anchor: an unplaced cue has no page).
   */
  private currentPageLabel(anchor: Record<string, unknown>): string | null | undefined {
    const version = this.getRow("script_versions", anchor.script_version_id as string);
    if (!version) return undefined;
    const script = this.getRow("scripts", version.script_id as string);
    if (script?.current_version_id !== version.id) return undefined;
    if (typeof anchor.block !== "number") return null;
    const map = parseJson<PageMapEntry[]>(version.page_map, []);
    return pageForBlock(map, anchor.block)?.label ?? null;
  }

  /** Cue.page follows an anchor on the current version (data-model.md §Cue). */
  private syncCuePage(anchor: WireRow | DbRow): void {
    const label = this.currentPageLabel(anchor);
    if (label === undefined) return;
    const cue = this.getRow("cues", anchor.cue_id as string);
    if (cue && cue.page !== label) this.write("cues", cue.id as string, cue, { page: label });
  }

  /** The current version changed: every cue anchored in it takes its page from there. */
  private syncCuePages(versionId: string): void {
    const anchors = this.sql
      .exec<DbRow>("SELECT * FROM cue_anchors WHERE script_version_id = ? ORDER BY id", versionId)
      .toArray();
    for (const a of anchors) this.syncCuePage(a);
  }

  /**
   * A deleted attachment whose file is still kept (restorable): the fields to recreate it
   * with (as it was stored), or null.
   */
  private pendingFile(id: string): FieldValues | null {
    const found = this.sql
      .exec<{ row: string }>("SELECT row FROM pending_r2_deletes WHERE attachment_id = ?", id)
      .toArray()[0];
    if (!found) return null;
    const stored = parseJson<Record<string, unknown>>(found.row, {});
    // Only attachments can come back: not a script version's text (never restored), nor a
    // file the purge has claimed (ShowDO.purgeDeletedFiles).
    if (typeof stored.record_id !== "string") return null;
    const out: FieldValues = {};
    for (const k of Object.keys(FIELDS.attachments)) if (k in stored) out[k] = stored[k];
    if (isPlainObject(stored.custom)) out.custom = stored.custom;
    return out;
  }

  /** A new attachment: its record must exist and have that attachment field. */
  private prepareAttachment(row: WireRow): void {
    const { table, field, record_id } = row;
    if (
      typeof table !== "string" ||
      typeof field !== "string" ||
      typeof record_id !== "string" ||
      !(
        isAttachmentField(table, field) ||
        isCustomAttachmentField(this.sql, table, record_id, field)
      )
    ) {
      this.fail(`${String(table)}.${String(field)} is not an attachment field`);
    }
    if (typeof record_id !== "string" || !this.getRow(table as TableName, record_id)) {
      this.fail(`${table} ${String(record_id)} not found`);
    }
    for (const k of ["filename", "content_type", "size", "r2_key"]) {
      if (row[k] === null || row[k] === undefined) this.fail(`attachments.${k} is required`);
    }
    if (row.position === null) {
      const { p } = this.sql
        .exec<{ p: number | null }>(
          'SELECT max(position) AS p FROM attachments WHERE "table" = ? AND record_id = ? AND field = ?',
          table,
          record_id,
          field,
        )
        .one();
      row.position = (p ?? 0) + 1;
    }
  }

  /** A new version: after the content's others; current when the content has none yet. */
  private prepareVersion(row: WireRow): void {
    const contentId = row.content_id;
    if (typeof contentId !== "string") this.fail("content_versions.content_id is required");
    const { p, current } = this.sql
      .exec<{ p: number | null; current: number }>(
        "SELECT max(position) AS p, coalesce(max(is_current), 0) AS current FROM content_versions WHERE content_id = ?",
        contentId,
      )
      .one();
    if (row.position === null) row.position = (p ?? 0) + 1;
    if (!current) row.is_current = true;
  }

  /** Setting `is_current` on a version clears it on the content's other versions. */
  private afterVersionWrite(id: string): void {
    const row = this.getRow("content_versions", id);
    if (row?.is_current !== 1) return;
    const others = this.sql
      .exec<DbRow>(
        "SELECT * FROM content_versions WHERE content_id = ? AND is_current = 1 AND id != ?",
        row.content_id,
        id,
      )
      .toArray();
    for (const o of others)
      this.write("content_versions", o.id as string, o, { is_current: false });
  }

  /** The current version was deleted: the newest remaining one becomes current. */
  private afterVersionDelete(before: DbRow): void {
    if (before.is_current !== 1) return;
    const next = this.sql
      .exec<DbRow>(
        "SELECT * FROM content_versions WHERE content_id = ? ORDER BY position DESC, created_at DESC, id DESC LIMIT 1",
        before.content_id,
      )
      .toArray()[0];
    if (next) this.write("content_versions", next.id as string, next, { is_current: true });
  }

  /** The placement a create really gets (neighbours may have been deleted meanwhile). */
  private createPlacement(
    table: TableName,
    placement: Placement,
    sceneId: string | null | undefined,
  ): Placement {
    const scene = "scene_id" in FIELDS[table] ? (sceneId ?? null) : undefined;
    return effectivePlacement(this.orderIndex(table), placement, scene);
  }

  private checkRowSize(table: TableName, row: WireRow): void {
    if (byteLength(row) > MAX_ROW_BYTES) {
      this.fail(`${table} row would exceed ${MAX_ROW_BYTES / 1024} KiB`);
    }
  }

  /** Apply already-validated changes to one row; logs and emits a resolved op. */
  private write(
    table: TableName,
    id: string,
    before: DbRow,
    changes: WireRow,
    kind: "update" | "move" = "update",
  ) {
    const old = decodeRow(table, before);
    const changed: WireRow = {};
    for (const [k, v] of Object.entries(changes)) {
      if (!sameValue(old[k], v)) changed[k] = v;
    }
    if (Object.keys(changed).length === 0) return;
    if (table === "notes" && "status" in changed) {
      const wasDone = old.status === DONE_STATUS;
      const isDone = changed.status === DONE_STATUS;
      if (isDone && !wasDone) {
        changed.completed_at = this.now;
        changed.completed_by = this.ctx.userId;
      } else if (!isDone && wasDone) {
        changed.completed_at = null;
        changed.completed_by = null;
      }
    }
    for (const [k, v] of Object.entries(changed)) {
      if (k === "custom") {
        const o = (old.custom ?? {}) as Record<string, unknown>;
        const n = v as Record<string, unknown>;
        for (const key of new Set([...Object.keys(o), ...Object.keys(n)])) {
          if (!sameValue(o[key], n[key])) this.log(table, id, `custom.${key}`, o[key], n[key]);
        }
      } else {
        this.log(table, id, k, old[k], v);
      }
    }
    changed.updated_at = this.now;
    changed.updated_by = this.ctx.userId;
    this.checkRowSize(table, { ...old, ...changed });
    const cols = Object.keys(changed);
    this.sql.exec(
      `UPDATE ${q(table)} SET ${cols.map((c) => `${q(c)} = ?`).join(", ")} WHERE id = ?`,
      ...cols.map((c) => encodeValue(c === "custom" ? undefined : fieldSpec(table, c), changed[c])),
      id,
    );
    if ("custom" in changed) this.noteCustomWrite(table, { ...old, ...changed });
    this.resolved.push({ op: kind, table, id, fields: changed });
  }

  private update(table: TableName, id: string, requested: FieldValues) {
    const before = this.mustGet(table, id);
    this.noteViewOwner(table, id, before);
    this.checkRole(table, before);
    let fields = requested;
    // A select field's renamed choices: `renames: [{from, to}]` rewrites the stored values
    // (and views' filters and color rules) in the same batch, before the new choices apply.
    if (table === "custom_fields" && "renames" in fields) {
      const { renames, ...rest } = fields;
      fields = rest;
      this.renameChoices(before, renames);
    }
    const changes: WireRow = {};
    for (const [name, value] of Object.entries(fields)) {
      if (name === "custom") {
        const patch = this.validateCustom(value);
        const checked = this.checkCustomValues(table, before, patch);
        const merged = { ...parseJson<Record<string, unknown>>(before.custom, {}) };
        for (const [k, v] of Object.entries(checked)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        changes.custom = merged;
      } else {
        const spec = fieldSpec(table, name);
        if (!spec) this.unknownField(table, name);
        if (spec.immutable && !sameValue(decodeRow(table, before)[name], value)) {
          this.fail(`${table}.${name} can't be changed`);
        }
        changes[name] = this.validate(
          table,
          name,
          spec,
          value,
          table === "script_versions" && !!this.ctx.script,
        );
      }
    }
    if (table === "scripts") this.prepareScript(id, changes, false);
    if (table === "script_versions") this.prepareScriptVersion(id, changes, false);
    if (table === "cue_anchors") {
      // Checked on the row as it will be; the derived page (and cleared position) join the changes.
      const merged = { ...decodeRow(table, before), ...changes };
      this.prepareAnchor(merged, false);
      for (const k of ["block", "offset", "length", "page"]) changes[k] = merged[k];
    }
    if (table === "views" && "config" in changes) {
      changes.config = this.sanitizeConfig(before.table as ViewTable, changes.config);
    }
    if (table === "custom_fields") {
      const merged = { ...decodeRow(table, before), ...changes };
      this.prepareCustomField(id, merged, before);
      if ("options" in changes) changes.options = merged.options;
    }
    if (table === "surfaces" && "parent_id" in changes) this.checkParent(id, changes.parent_id);
    // Un-currenting the current version hands "current" to the newest other one.
    const successor =
      table === "content_versions" && before.is_current === 1 && changes.is_current === false
        ? this.newestVersion(before.content_id as string, id)
        : undefined;
    if (successor === null) this.fail("The only version of a content item stays current");
    this.write(table, id, before, changes);
    if (table === "custom_fields") {
      this.resetFieldDefs();
      this.afterCustomFieldUpdate(before, this.mustGet("custom_fields", id));
    }
    if ("custom" in changes) this.checkFreeForm(table, id);
    if (table === "views") this.afterViewWrite(id);
    if (table === "content_versions") this.afterVersionWrite(id);
    if (table === "cue_anchors") this.syncCuePage(this.mustGet("cue_anchors", id));
    if (
      table === "scripts" &&
      typeof changes.current_version_id === "string" &&
      changes.current_version_id !== before.current_version_id
    ) {
      this.syncCuePages(changes.current_version_id);
    }
    if (successor)
      this.write("content_versions", successor.id as string, successor, { is_current: true });
  }

  /** The content's newest version other than `except` (highest position), or null. */
  private newestVersion(contentId: string, except: string): DbRow | null {
    return (
      this.sql
        .exec<DbRow>(
          "SELECT * FROM content_versions WHERE content_id = ? AND id != ? ORDER BY position DESC, created_at DESC, id DESC LIMIT 1",
          contentId,
          except,
        )
        .toArray()[0] ?? null
    );
  }

  private move(table: TableName, id: string, placement: Placement) {
    const before = this.mustGet(table, id);
    this.checkRole(table, before);
    if (placement.after === id || placement.before === id)
      this.fail("can't move a row next to itself");
    const order_key = this.orderKey(table, placement, id);
    this.write(table, id, before, { order_key }, "move");
  }

  private delete(op: DeleteOp) {
    const { table, id } = op;
    const before = this.mustGet(table, id);
    this.noteViewOwner(table, id, before);
    this.checkRole(table, before);
    const currentOf =
      table === "script_versions"
        ? this.sql
            .exec<DbRow>("SELECT * FROM scripts WHERE current_version_id = ?", id)
            .toArray()[0]
        : undefined;
    this.remove(table, id, before);
    if (table === "content_versions") this.afterVersionDelete(before);
    if (currentOf) this.afterScriptVersionDelete(currentOf.id as string);
  }

  /** The current script version was deleted: the newest remaining one becomes current. */
  private afterScriptVersionDelete(scriptId: string): void {
    const script = this.getRow("scripts", scriptId);
    const next = this.sql
      .exec<DbRow>(
        "SELECT * FROM script_versions WHERE script_id = ? ORDER BY position DESC, created_at DESC, id DESC LIMIT 1",
        scriptId,
      )
      .toArray()[0];
    if (!script || !next) return;
    this.write("scripts", scriptId, script, { current_version_id: next.id });
    this.syncCuePages(next.id as string);
  }

  /**
   * Delete a row and what depends on it: its links, rows referencing it through a
   * `cascade` ref (a content's versions) and its attachments are deleted; other references
   * to it are cleared. Roles are checked on the row the client named; dependents go with it.
   */
  private remove(table: TableName, id: string, before: DbRow, force = false) {
    if (table === "views" && before.owner_user_id === null && !force) {
      const { n } = this.sql
        .exec<{ n: number }>(
          'SELECT count(*) AS n FROM views WHERE "table" = ? AND owner_user_id IS NULL',
          before.table,
        )
        .one();
      if (n <= 1) this.fail("A table needs at least one shared view");
    }
    // Cascade, as explicit ops so history and clients see every change.
    if (table === "custom_fields") this.removeFieldValues(before);
    if (table === "custom_tables") this.removeCustomTableParts(id);
    this.removeLinkValues(table, id, before);
    for (const spec of Object.values(LINKS) as LinkSpec[]) {
      if (spec.from === table) {
        const rows = this.sql
          .exec<{ t: string }>(
            `SELECT ${q(spec.toCol)} AS t FROM ${q(spec.join)} WHERE ${q(spec.fromCol)} = ? ORDER BY position DESC`,
            id,
          )
          .toArray();
        for (const r of rows) this.removeLink(spec, table, id, linkField(spec), r.t);
      }
      if (spec.to === table) {
        const rows = this.sql
          .exec<{ f: string }>(
            `SELECT ${q(spec.fromCol)} AS f FROM ${q(spec.join)} WHERE ${q(spec.toCol)} = ?`,
            id,
          )
          .toArray();
        for (const r of rows) this.removeLink(spec, spec.from, r.f, linkField(spec), id);
      }
    }
    for (const other of TABLE_NAMES) {
      for (const [name, spec] of Object.entries(FIELDS[other]) as [string, FieldSpec][]) {
        if (spec.type !== "ref" || spec.ref !== table) continue;
        const refs = this.sql
          .exec<DbRow>(`SELECT * FROM ${q(other)} WHERE ${q(name)} = ?`, id)
          .toArray();
        for (const r of refs) {
          if (spec.cascade) this.remove(other, r.id as string, r);
          else this.write(other, r.id as string, r, { [name]: null });
        }
      }
    }
    if (table !== "attachments" && table !== "custom_fields") {
      // Built-in attachment fields and custom ones (`field` = the custom field's key).
      const files = this.sql
        .exec<DbRow>(
          'SELECT * FROM attachments WHERE "table" = ? AND record_id = ? ORDER BY position, id',
          table,
          id,
        )
        .toArray();
      for (const f of files) this.remove("attachments", f.id as string, f);
    }
    if (table === "attachments") {
      // The file stays in R2 for a day so Undo can bring it back; the DO's alarm purges it.
      this.sql.exec(
        "INSERT OR REPLACE INTO pending_r2_deletes (attachment_id, r2_key, size, deleted_at, row) VALUES (?, ?, ?, ?, ?)",
        id,
        before.r2_key,
        Number(before.size) || 0,
        this.now,
        JSON.stringify(decodeRow("attachments", before)),
      );
      this.filesDeleted++;
    }
    if (table === "script_versions" && typeof before.text_key === "string") {
      // The extracted text in R2 goes with the same delay (nothing restores it, but the
      // purge also gives its bytes back to the show's storage count).
      this.sql.exec(
        "INSERT OR REPLACE INTO pending_r2_deletes (attachment_id, r2_key, size, deleted_at, row) VALUES (?, ?, ?, ?, ?)",
        id,
        before.text_key,
        Number(before.text_bytes) || 0,
        this.now,
        JSON.stringify({ script_version_id: id }),
      );
      this.filesDeleted++;
    }
    this.sql.exec(`DELETE FROM ${q(table)} WHERE id = ?`, id);
    this.log(table, id, "*", decodeRow(table, before), undefined);
    this.resolved.push({ op: "delete", table, id });
    if (table === "custom_fields") {
      this.resetFieldDefs();
      this.resanitizeViews(String(before.table));
      this.resanitizeLookupViews(String(before.table));
    }
  }

  // ---- custom fields and custom tables (R9; src/shared/custom-fields.ts) ----

  /** Definitions changed: read them again when next needed. */
  private resetFieldDefs(): void {
    this.fieldDefs = null;
    this.linkRows.clear();
  }

  /** Custom fields of a field table (`cues`, `custom:<id>`), by position. */
  private fieldsOf(fieldTable: string): CustomFieldDef[] {
    if (!this.fieldDefs) this.fieldDefs = loadCustomFields(this.sql);
    return this.fieldDefs.get(fieldTable) ?? [];
  }

  /** The field table a row's custom values belong to, or null (no custom fields there). */
  private fieldTableOf(table: TableName, row: Record<string, unknown> | null): string | null {
    if ((CUSTOM_FIELD_CORE_TABLES as readonly string[]).includes(table)) return table;
    if (table === "custom_rows" && row && typeof row.table_id === "string") {
      return customTableRef(row.table_id);
    }
    return null;
  }

  private fieldFor(table: TableName, recordId: string, key: string): CustomFieldDef | undefined {
    let fieldTable: string | null = null;
    if (table === "custom_rows") {
      const r = this.sql
        .exec<{ t: string }>("SELECT table_id AS t FROM custom_rows WHERE id = ?", recordId)
        .toArray()[0];
      if (r) fieldTable = customTableRef(r.t);
    } else fieldTable = this.fieldTableOf(table, null);
    return fieldTable ? this.fieldsOf(fieldTable).find((f) => f.key === key) : undefined;
  }

  /** A logged create/delete row without its sensitive custom values. */
  private redactRow(table: TableName, v: unknown, recordId: string): unknown {
    if (!isPlainObject(v) || !isPlainObject(v.custom)) return v;
    const fieldTable = this.fieldTableOf(table, v);
    if (!fieldTable) return v;
    const sensitive = new Set(
      this.fieldsOf(fieldTable)
        .filter((f) => f.options.sensitive)
        .map((f) => f.key),
    );
    const hide = Object.keys(v.custom).filter(
      (k) => sensitive.has(k) || this.wasHidden(table, recordId, `custom.${k}`),
    );
    if (hide.length === 0) return v;
    const custom = { ...(v.custom as Record<string, unknown>) };
    for (const k of hide) custom[k] = HIDDEN_VALUE;
    return { ...v, custom };
  }

  /**
   * Whether the last logged write of a record's custom value was hidden (sensitive then): an
   * update of the value, or the whole row (`*`) when it was created with it or deleted.
   */
  private wasHidden(table: TableName, recordId: string, field: string): boolean {
    const last = this.sql
      .exec<{ field: string; old: string | null; new: string | null }>(
        `SELECT field, old, new FROM changes WHERE "table" = ? AND record_id = ? AND field IN (?, '*') ORDER BY version DESC LIMIT 1`,
        table,
        recordId,
        field,
      )
      .toArray()[0];
    if (last?.field !== "*") return last?.new === JSON.stringify(HIDDEN_VALUE);
    const row = parseJson<{ custom?: Record<string, unknown> }>(last.new ?? last.old, {});
    return row.custom?.[field.slice("custom.".length)] === HIDDEN_VALUE;
  }

  /**
   * Check custom values being written to a row against their field definitions: the
   * field's type (as for core fields), link ids existing in the target table; formula and
   * attachment fields aren't stored. Keys without a definition pass (free-form metadata,
   * e.g. an imported note's `created_by_name`). Returns the normalised patch.
   */
  private checkCustomValues(
    table: TableName,
    row: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    const fieldTable = this.fieldTableOf(table, row);
    if (!fieldTable) return patch;
    const defs = this.fieldsOf(fieldTable);
    if (defs.length === 0) return patch;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      const def = defs.find((f) => f.key === k);
      if (!def || v === null) {
        out[k] = v;
        continue;
      }
      if (!isStoredType(def.type)) this.fail(`${table}.custom.${k} is a ${def.type} field`);
      const r = checkCustomValue(def, v);
      if ("error" in r) this.fail(`${table}.custom.${k}: ${r.error}`);
      if (def.type === "link") {
        const target = def.options.target ?? "";
        for (const tid of (r.value as string[] | null) ?? []) {
          if (!this.targetExists(target, tid))
            this.fail(`${table}.custom.${k}: ${target} ${tid} not found`);
        }
      }
      out[k] = r.value;
    }
    return out;
  }

  /** Does record `id` exist in a link target (a core table or `custom:<id>`)? */
  private targetExists(target: string, id: string): boolean {
    const custom = customTableId(target);
    if (custom) {
      return (
        this.sql
          .exec("SELECT 1 FROM custom_rows WHERE id = ? AND table_id = ?", id, custom)
          .toArray().length > 0
      );
    }
    return isTableName(target) && this.getRow(target, id) !== null;
  }

  /**
   * A custom field's definition as it will be stored: its table exists, the key is a slug
   * unique in the table, the type is known, options are well-formed for the type (and a
   * link's target exists). Mutates `row.options` to the cleaned options.
   */
  private prepareCustomField(id: string, row: Record<string, unknown>, before: DbRow | null) {
    if (!isFieldTable(row.table)) {
      this.fail("custom_fields.table must be a core table or custom:<id>");
    }
    const ct = customTableId(row.table);
    if (ct && !this.getRow("custom_tables", ct)) this.fail(`custom table ${ct} not found`);
    if (!before) {
      if (!isCustomKey(row.key)) {
        this.fail("custom_fields.key must be a lowercase slug (a-z, 0-9, _), at most 40 long");
      }
      const dup = this.sql
        .exec(
          'SELECT 1 FROM custom_fields WHERE "table" = ? AND key = ? AND id != ?',
          row.table,
          row.key,
          id,
        )
        .toArray();
      if (dup.length > 0) this.fail(`${row.table} already has a field "${row.key}"`);
    }
    if (!isCustomFieldType(row.type)) this.fail("custom_fields.type is not a field type");
    if (typeof row.label === "string" && row.label.length > 200) {
      this.fail("custom_fields.label is too long");
    }
    const r = checkFieldOptions(row.type, row.options);
    if ("error" in r) this.fail(`custom_fields.options: ${r.error}`);
    const target = r.options.target;
    if (target) {
      const tid = customTableId(target);
      if (tid && !this.getRow("custom_tables", tid)) this.fail(`link target ${target} not found`);
    }
    row.options = r.options;
  }

  /**
   * After a field's type or options changed: values that no longer fit are cleared (a type
   * change between shapes, a removed select choice), as explicit updates.
   */
  private afterCustomFieldUpdate(before: DbRow | null, after: DbRow): void {
    const def = toFieldDef(after);
    const old = before ? toFieldDef(before) : { type: def.type };
    const oldType = old.type;
    const typeChanged = oldType !== def.type;
    if (before && !typeChanged && before.options === after.options) return;
    for (const { table, row } of this.rowsWithKey(def.table, def.key)) {
      const custom = parseJson<Record<string, unknown>>(row.custom, {});
      const v = custom[def.key];
      const next = refitValue(old, def, v);
      if (sameValue(next, v)) continue;
      const merged = { ...custom };
      if (next === null) delete merged[def.key];
      else merged[def.key] = next;
      this.write(table, row.id as string, row, { custom: merged });
    }
    if (typeChanged && oldType === "attachment") this.removeFieldFiles(def.table, def.key);
    // Views that use the field drop what no longer applies (operators, grouping).
    if (before && (typeChanged || def.type === "lookup")) {
      this.resanitizeViews(def.table);
      this.resanitizeLookupViews(def.table);
    }
  }

  /**
   * Views of the other tables that have lookup fields: a lookup's kind (links, choices or
   * values) follows the field it shows, so a field changing or going away elsewhere can
   * leave their filters with operators that no longer apply.
   */
  private resanitizeLookupViews(except: string): void {
    if (!this.fieldDefs) this.fieldDefs = loadCustomFields(this.sql);
    for (const [fieldTable, defs] of this.fieldDefs) {
      if (fieldTable !== except && defs.some((f) => f.type === "lookup")) {
        this.resanitizeViews(fieldTable);
      }
    }
  }

  /** Every view of a field table, re-checked against its fields now (stale parts dropped). */
  private resanitizeViews(fieldTable: string): void {
    if (!isViewTable(fieldTable)) return;
    const views = this.sql
      .exec<DbRow>('SELECT * FROM views WHERE "table" = ? ORDER BY id', fieldTable)
      .toArray();
    for (const v of views) {
      const config = parseJson<unknown>(v.config, null);
      const r = sanitizeViewConfig(
        fieldTable,
        config,
        viewFieldsFor(fieldTable, this.fieldsOf(fieldTable), (t) => this.fieldsOf(t)),
      );
      if ("error" in r) {
        console.warn(`view ${String(v.id)} on ${fieldTable} left as it was: ${r.error}`);
        continue;
      }
      if (sameValue(r.config, config)) continue;
      this.noteViewOwner("views", v.id as string, v);
      this.write("views", v.id as string, v, { config: r.config });
    }
  }

  /** Renamed select choices: stored values and view filters / color rules follow. */
  private renameChoices(field: DbRow, raw: unknown): void {
    const def = toFieldDef(field);
    if (def.type !== "select" && def.type !== "multiselect") {
      this.fail("custom_fields.renames: only select fields have choices");
    }
    if (!Array.isArray(raw) || raw.length > 200) this.fail("custom_fields.renames must be a list");
    const map = new Map<string, string>();
    for (const r of raw) {
      if (
        !isPlainObject(r) ||
        typeof r.from !== "string" ||
        typeof r.to !== "string" ||
        !r.to.trim()
      ) {
        this.fail("custom_fields.renames entries need {from, to}");
      }
      if (r.from !== r.to) map.set(r.from, r.to);
    }
    if (map.size === 0) return;
    const rename = (v: unknown): unknown =>
      typeof v === "string"
        ? (map.get(v) ?? v)
        : Array.isArray(v)
          ? [...new Set(v.map((x) => (typeof x === "string" ? (map.get(x) ?? x) : x)))]
          : v;
    for (const { table, row } of this.rowsWithKey(def.table, def.key)) {
      const custom = parseJson<Record<string, unknown>>(row.custom, {});
      const next = rename(custom[def.key]);
      if (sameValue(next, custom[def.key])) continue;
      this.write(table, row.id as string, row, { custom: { ...custom, [def.key]: next } });
    }
    const key = `custom.${def.key}`;
    const views = this.sql
      .exec<DbRow>('SELECT * FROM views WHERE "table" = ? ORDER BY id', def.table)
      .toArray();
    for (const v of views) {
      const config = parseJson<Record<string, unknown>>(v.config, {});
      const fix = (list: unknown) =>
        Array.isArray(list)
          ? list.map((f) =>
              isPlainObject(f) && f.key === key ? { ...f, value: rename(f.value) } : f,
            )
          : list;
      const next = {
        ...config,
        filters: fix(config.filters),
        colorRules: Array.isArray(config.colorRules)
          ? config.colorRules.map((r) => (isPlainObject(r) ? { ...r, when: fix(r.when) } : r))
          : config.colorRules,
      };
      if (sameValue(next, config)) continue;
      this.noteViewOwner("views", v.id as string, v);
      this.write("views", v.id as string, v, { config: next });
    }
  }

  /** Free-form (undefined) custom keys of a row may take at most 16 KB of JSON together. */
  private checkFreeForm(table: TableName, id: string): void {
    const row = this.getRow(table, id);
    if (row) this.checkFreeFormRow(table, decodeRow(table, row));
  }

  private checkFreeFormRow(table: TableName, row: Record<string, unknown>): void {
    if (!isPlainObject(row.custom)) return;
    const fieldTable = this.fieldTableOf(table, row);
    const defined = new Set(fieldTable ? this.fieldsOf(fieldTable).map((f) => f.key) : []);
    const free = Object.fromEntries(Object.entries(row.custom).filter(([k]) => !defined.has(k)));
    const bytes = byteLength(free);
    if (bytes > MAX_FREE_FORM_BYTES) {
      console.warn(`custom values without a field on ${table} ${String(row.id)}: ${bytes} bytes`);
      this.fail(
        `${table}: custom values without a field may take at most ${MAX_FREE_FORM_BYTES / 1024} KB`,
      );
    }
  }

  /** Rows of a field table whose `custom` holds `key`. */
  private rowsWithKey(fieldTable: string, key: string): { table: TableName; row: DbRow }[] {
    const like = `%${JSON.stringify(key)}%`;
    const tid = customTableId(fieldTable);
    const rows = tid
      ? this.sql
          .exec<DbRow>(
            "SELECT * FROM custom_rows WHERE table_id = ? AND custom LIKE ? ORDER BY order_key, id",
            tid,
            like,
          )
          .toArray()
      : isTableName(fieldTable)
        ? this.sql
            .exec<DbRow>(`SELECT * FROM ${q(fieldTable)} WHERE custom LIKE ? ORDER BY id`, like)
            .toArray()
        : [];
    const table: TableName = tid ? "custom_rows" : (fieldTable as TableName);
    return rows
      .filter((r) => Object.hasOwn(parseJson<Record<string, unknown>>(r.custom, {}), key))
      .map((row) => ({ table, row }));
  }

  /** A deleted custom field: its values leave every row, its files are deleted. */
  private removeFieldValues(field: DbRow): void {
    const def = toFieldDef(field);
    for (const { table, row } of this.rowsWithKey(def.table, def.key)) {
      const custom = { ...parseJson<Record<string, unknown>>(row.custom, {}) };
      delete custom[def.key];
      this.write(table, row.id as string, row, { custom });
    }
    if (def.type === "attachment") this.removeFieldFiles(def.table, def.key);
  }

  /** Files of a custom attachment field. */
  private removeFieldFiles(fieldTable: string, key: string): void {
    const tid = customTableId(fieldTable);
    const files = tid
      ? this.sql
          .exec<DbRow>(
            `SELECT * FROM attachments WHERE "table" = 'custom_rows' AND field = ? AND record_id IN (SELECT id FROM custom_rows WHERE table_id = ?) ORDER BY position, id`,
            key,
            tid,
          )
          .toArray()
      : this.sql
          .exec<DbRow>(
            'SELECT * FROM attachments WHERE "table" = ? AND field = ? ORDER BY position, id',
            fieldTable,
            key,
          )
          .toArray();
    for (const f of files) this.remove("attachments", f.id as string, f);
  }

  /**
   * A deleted custom table takes its fields, the link fields elsewhere that point at it,
   * and its views (its rows go by the `table_id` cascade).
   */
  private removeCustomTableParts(id: string): void {
    const ref = customTableRef(id);
    const fields = this.sql
      .exec<DbRow>(
        `SELECT * FROM custom_fields WHERE "table" = ? OR (type = 'link' AND options LIKE ?) ORDER BY position, id`,
        ref,
        `%${ref}%`,
      )
      .toArray()
      .filter((f) => f.table === ref || toFieldDef(f).options.target === ref);
    for (const f of fields) {
      if (this.getRow("custom_fields", f.id as string))
        this.remove("custom_fields", f.id as string, f);
    }
    const views = this.sql
      .exec<DbRow>('SELECT * FROM views WHERE "table" = ? ORDER BY id', ref)
      .toArray();
    for (const v of views) {
      this.noteViewOwner("views", v.id as string, v);
      this.remove("views", v.id as string, v, true);
    }
  }

  /** Rows whose custom link field `def` may hold `targetId` (`linkRows`), in table order. */
  private rowsLinking(def: CustomFieldDef, targetId: string): { table: TableName; row: DbRow }[] {
    let index = this.linkRows.get(def.id);
    if (!index) {
      index = new Map();
      this.linkRows.set(def.id, index);
      for (const { row } of this.rowsWithKey(def.table, def.key)) {
        const custom = parseJson<Record<string, unknown>>(row.custom, {});
        this.noteLinks(index, row.id as string, custom[def.key]);
      }
    }
    const table = customTableId(def.table) ? "custom_rows" : (def.table as TableName);
    const rows = [...(index.get(targetId) ?? [])]
      .map((id) => this.getRow(table, id))
      .filter((r) => r !== null);
    // As `rowsWithKey` orders them.
    const by = (r: DbRow) => ({
      id: String(r.id),
      order_key: table === "custom_rows" ? String(r.order_key) : "",
    });
    rows.sort((a, b) => compareOrder(by(a), by(b)));
    return rows.map((row) => ({ table, row }));
  }

  private noteLinks(index: Map<string, Set<string>>, rowId: string, value: unknown): void {
    if (!Array.isArray(value)) return;
    for (const target of value) {
      const rows = index.get(target);
      if (rows) rows.add(rowId);
      else index.set(target, new Set([rowId]));
    }
  }

  /** A row's custom values were written: its links join `linkRows` where that's built. */
  private noteCustomWrite(table: TableName, row: Record<string, unknown>): void {
    if (this.linkRows.size === 0 || !isPlainObject(row.custom)) return;
    const fieldTable = this.fieldTableOf(table, row);
    for (const def of fieldTable ? this.fieldsOf(fieldTable) : []) {
      const index = this.linkRows.get(def.id);
      if (index) this.noteLinks(index, String(row.id), row.custom[def.key]);
    }
  }

  /** A deleted record leaves the custom link fields that point at it. */
  private removeLinkValues(table: TableName, id: string, before: DbRow): void {
    const target =
      table === "custom_rows"
        ? customTableRef(String(before.table_id))
        : (CUSTOM_FIELD_CORE_TABLES as readonly string[]).includes(table)
          ? table
          : null;
    if (!target) return;
    if (!this.fieldDefs) this.fieldDefs = loadCustomFields(this.sql);
    for (const defs of this.fieldDefs.values()) {
      for (const def of defs) {
        if (def.type !== "link" || def.options.target !== target) continue;
        for (const { table: t, row } of this.rowsLinking(def, id)) {
          const custom = { ...parseJson<Record<string, unknown>>(row.custom, {}) };
          const list = custom[def.key];
          if (!Array.isArray(list) || !list.includes(id)) continue;
          const next = list.filter((x) => x !== id);
          if (next.length) custom[def.key] = next;
          else delete custom[def.key];
          this.write(t, row.id as string, row, { custom });
        }
      }
    }
  }

  private link(table: TableName, id: string, field: string, targetId: string, position?: number) {
    const spec = linkSpec(table, field);
    if (!spec) this.fail(`${table}.${field} is not a link field`);
    this.checkRole(table, this.mustGet(table, id));
    if (!this.getRow(spec.to, targetId)) this.fail(`${spec.to} ${targetId} not found`);
    const join = q(spec.join);
    const from = q(spec.fromCol);
    const to = q(spec.toCol);
    const exists = this.sql
      .exec(`SELECT 1 FROM ${join} WHERE ${from} = ? AND ${to} = ?`, id, targetId)
      .toArray();
    if (exists.length > 0) return; // already linked: no-op
    const { n } = this.sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM ${join} WHERE ${from} = ?`, id)
      .one();
    const pos = position === undefined ? n : Math.min(position, n);
    this.sql.exec(
      `UPDATE ${join} SET position = position + 1 WHERE ${from} = ? AND position >= ?`,
      id,
      pos,
    );
    this.sql.exec(
      `INSERT INTO ${join} (${from}, ${to}, position) VALUES (?, ?, ?)`,
      id,
      targetId,
      pos,
    );
    this.log(table, id, field, undefined, targetId);
    this.resolved.push({ op: "link", table, id, field, targetId, position: pos });
  }

  private unlink(op: UnlinkOp) {
    const spec = linkSpec(op.table, op.field);
    if (!spec) this.fail(`${op.table}.${op.field} is not a link field`);
    this.checkRole(op.table, this.mustGet(op.table, op.id));
    this.removeLink(spec, op.table, op.id, op.field, op.targetId);
  }

  private removeLink(
    spec: LinkSpec,
    table: TableName,
    id: string,
    field: string,
    targetId: string,
  ) {
    const join = q(spec.join);
    const from = q(spec.fromCol);
    const to = q(spec.toCol);
    const row = this.sql
      .exec<{ position: number }>(
        `SELECT position FROM ${join} WHERE ${from} = ? AND ${to} = ?`,
        id,
        targetId,
      )
      .toArray()[0];
    if (!row) return; // not linked: no-op
    this.sql.exec(`DELETE FROM ${join} WHERE ${from} = ? AND ${to} = ?`, id, targetId);
    this.sql.exec(
      `UPDATE ${join} SET position = position - 1 WHERE ${from} = ? AND position > ?`,
      id,
      row.position,
    );
    this.log(table, id, field, targetId, undefined);
    this.resolved.push({ op: "unlink", table, id, field, targetId });
  }
}

/** The link field name (e.g. "assignees") for a spec. */
function linkField(spec: LinkSpec): string {
  for (const [name, s] of Object.entries(LINKS)) {
    if (s === spec) return name.slice(name.indexOf(".") + 1);
  }
  return "";
}

/** A `custom_fields` row as a definition (options parsed). */
function toFieldDef(row: DbRow): CustomFieldDef {
  return {
    id: String(row.id),
    table: String(row.table),
    key: String(row.key),
    label: typeof row.label === "string" ? row.label : null,
    type: isCustomFieldType(row.type) ? row.type : "text",
    options: parseJson(row.options, {}),
    position: typeof row.position === "number" ? row.position : null,
    width: typeof row.width === "number" ? row.width : null,
  };
}

/** Every custom field, by field table, in position order. */
export function loadCustomFields(sql: SqlStorage): Map<string, CustomFieldDef[]> {
  const out = new Map<string, CustomFieldDef[]>();
  const rows = sql
    .exec<DbRow>('SELECT * FROM custom_fields ORDER BY "table", position, created_at, id')
    .toArray();
  for (const r of rows) {
    const def = toFieldDef(r);
    const list = out.get(def.table) ?? [];
    list.push(def);
    out.set(def.table, list);
  }
  return out;
}

/**
 * Is `field` a custom attachment field of the record's table (`table` a core table, or
 * `custom_rows` for a custom table's row)? Files of such a field are `attachments` rows
 * with `field` = the custom field's key.
 */
export function isCustomAttachmentField(
  sql: SqlStorage,
  table: string,
  recordId: string,
  field: string,
): boolean {
  let fieldTable: string | null = null;
  if (table === "custom_rows") {
    const r = sql
      .exec<{ t: string }>("SELECT table_id AS t FROM custom_rows WHERE id = ?", recordId)
      .toArray()[0];
    if (r) fieldTable = customTableRef(r.t);
  } else if ((CUSTOM_FIELD_CORE_TABLES as readonly string[]).includes(table)) {
    fieldTable = table;
  }
  if (!fieldTable) return false;
  return (
    sql
      .exec(
        `SELECT 1 FROM custom_fields WHERE "table" = ? AND key = ? AND type = 'attachment'`,
        fieldTable,
        field,
      )
      .toArray().length > 0
  );
}

/** `created_by` of rows the DO writes on its own (the seeded default views). */
export const SYSTEM_USER = "system";

/**
 * Gives every data table without a shared view one shared default view (the built-in
 * config from `defaultViewConfig`). Runs when the DO starts, so shows created before views
 * existed get them on first open. Not logged in `changes` and doesn't bump the version: it
 * is the table's initial state, like the seeded select options. Returns how many it made.
 */
export function seedDefaultViews(sql: SqlStorage, now = Date.now()): number {
  let made = 0;
  for (const table of DATA_TABLES) {
    const has = sql
      .exec('SELECT 1 FROM views WHERE "table" = ? AND owner_user_id IS NULL LIMIT 1', table)
      .toArray();
    if (has.length > 0) continue;
    sql.exec(
      'INSERT INTO views (id, custom, created_at, created_by, updated_at, updated_by, "table", name, owner_user_id, is_default, position, config) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, ?)',
      newId(),
      "{}",
      now,
      SYSTEM_USER,
      now,
      SYSTEM_USER,
      table,
      DEFAULT_VIEW_NAMES[table],
      JSON.stringify(defaultViewConfig(table)),
    );
    made++;
  }
  return made;
}

// ---- reads for the snapshot / history endpoints ----

/**
 * The whole show. With `userId`, `views` holds the shared views and that user's own
 * personal ones only (personal views are private); without it (internal use), all views.
 */
export function readSnapshot(sql: SqlStorage, userId?: string): SnapshotResponse {
  const tables = {} as Record<TableName, WireRow[]>;
  for (const table of TABLE_NAMES) {
    const orderBy = isOrderedTable(table) ? "order_key, id" : "created_at, id";
    const rows =
      table === "views" && userId !== undefined
        ? sql.exec<DbRow>(
            `SELECT * FROM views WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY ${orderBy}`,
            userId,
          )
        : sql.exec<DbRow>(`SELECT * FROM ${q(table)} ORDER BY ${orderBy}`);
    tables[table] = rows.toArray().map((r) => decodeRow(table, r));
  }
  const joins = {} as Joins;
  for (const spec of Object.values(LINKS) as LinkSpec[]) {
    const map: Record<string, string[]> = {};
    const rows = sql
      .exec<{ f: string; t: string }>(
        `SELECT ${q(spec.fromCol)} AS f, ${q(spec.toCol)} AS t FROM ${q(spec.join)} ORDER BY f, position`,
      )
      .toArray();
    for (const r of rows) {
      const list = map[r.f] ?? [];
      list.push(r.t);
      map[r.f] = list;
    }
    joins[spec.key] = map;
  }
  return {
    version: currentVersion(sql),
    tables: tables as unknown as SnapshotResponse["tables"],
    joins,
    fieldOptions: loadFieldOptions(sql),
    meta: readShowSettings(sql),
  };
}

/** Show-level settings from the meta row (defaults when the show isn't initialised). */
export function readShowSettings(sql: SqlStorage): ShowSettings {
  const row = sql
    .exec<{ default_unit: string | null }>("SELECT default_unit FROM meta WHERE id = 1")
    .toArray()[0];
  const unit = row?.default_unit ?? null;
  return { default_unit: isUnit(unit) ? unit : null };
}

export interface HistoryQuery {
  table?: string;
  id?: string;
  limit?: number;
}

/** Newest first. `userName` is filled in by the Worker (D1). */
export function readHistory(sql: SqlStorage, query: HistoryQuery, userId?: string): HistoryEntry[] {
  const where: string[] = [];
  const args: SqlStorageValue[] = [];
  if (userId !== undefined) {
    // Personal views are private: only shared views' and your own views' history.
    where.push(
      `NOT ("table" = 'views' AND record_id NOT IN (SELECT id FROM views WHERE owner_user_id IS NULL OR owner_user_id = ?))`,
    );
    args.push(userId);
  }
  if (query.table) {
    where.push('"table" = ?');
    args.push(query.table);
  }
  if (query.id) {
    where.push("record_id = ?");
    args.push(query.id);
  }
  const limit = Math.max(1, Math.min(query.limit ?? 100, 1000));
  return sql
    .exec<{
      version: number;
      ts: number;
      user_id: string;
      table: string;
      record_id: string;
      field: string;
      old: string | null;
      new: string | null;
      client_id: string | null;
    }>(
      `SELECT * FROM changes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY version DESC LIMIT ?`,
      ...args,
      limit,
    )
    .toArray()
    .map((r) =>
      r.table === "attachments" ? { ...r, old: hideKey(r.old), new: hideKey(r.new) } : r,
    )
    .map((r) => ({
      version: r.version,
      ts: r.ts,
      userId: r.user_id,
      userName: null,
      table: r.table as TableName,
      recordId: r.record_id,
      field: r.field,
      old: r.old,
      new: r.new,
      clientId: r.client_id,
    }));
}

/** Deleted attachments' files due for purge at `now`, and when the next one is due. */
export function dueR2Deletes(
  sql: SqlStorage,
  now: number,
): { due: { attachment_id: string; r2_key: string; size: number }[]; next: number | null } {
  const cutoff = now - R2_DELETE_DELAY_MS;
  const due = sql
    .exec<{ attachment_id: string; r2_key: string; size: number }>(
      "SELECT attachment_id, r2_key, size FROM pending_r2_deletes WHERE deleted_at <= ? ORDER BY deleted_at LIMIT 500",
      cutoff,
    )
    .toArray();
  const later = sql
    .exec<{ t: number | null }>(
      "SELECT min(deleted_at) AS t FROM pending_r2_deletes WHERE deleted_at > ?",
      cutoff,
    )
    .one().t;
  return { due, next: later === null ? null : later + R2_DELETE_DELAY_MS };
}

/** History never shows where a file lives in R2 (an attachment row's `r2_key`/`thumb_key`). */
function hideKey(v: string | null): string | null {
  if (v === null) return v;
  const parsed = parseJson<unknown>(v, null);
  if (!isPlainObject(parsed) || !("r2_key" in parsed || "thumb_key" in parsed)) return v;
  const { r2_key: _k, thumb_key: _t, ...rest } = parsed;
  return JSON.stringify(rest);
}
