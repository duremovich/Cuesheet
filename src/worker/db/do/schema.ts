// ShowDO SQLite: one database per show, living inside that show's Durable Object.
// After editing, run `pnpm db:generate`; migrations are applied in the DO constructor.
// Column names are the storage names from docs/spec/data-model.md and match the field specs
// in src/shared/tables.ts (keep the two in step; see CLAUDE.md "Adding a field").
// Writes go through the op engine (src/worker/do/ops-engine.ts), not Drizzle.
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** Single row (id = 1) describing the show this object holds. */
export const meta = sqliteTable("meta", {
  id: integer("id").primaryKey(),
  showId: text("show_id").notNull(),
  name: text("name").notNull(),
  createdAt: integer("created_at").notNull(),
  /**
   * Display unit for measurement fields when neither the view nor the user picks one
   * (a Unit from src/shared/units.ts; null = meters). Written by the `meta` op.
   */
  default_unit: text("default_unit"),
});

/** Columns on every core table. `custom` is a JSON object of custom field values. */
const common = () => ({
  id: text("id").primaryKey(),
  custom: text("custom").notNull().default("{}"),
  created_at: integer("created_at").notNull(),
  created_by: text("created_by").notNull(),
  updated_at: integer("updated_at").notNull(),
  updated_by: text("updated_by").notNull(),
});

export const scenes = sqliteTable(
  "scenes",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    number: text("number"),
    name: text("name"),
    act: text("act"),
    location: text("location"),
    time_of_day: text("time_of_day"),
    song: text("song"),
    stage_direction: text("stage_direction"),
    description: text("description"),
    video_overview: text("video_overview"),
  },
  (t) => [index("scenes_order_idx").on(t.order_key)],
);

export const persons = sqliteTable("persons", {
  ...common(),
  name: text("name"),
  role: text("role"),
  group: text("group"),
  email: text("email"),
  phone: text("phone"),
  organization: text("organization"),
  /** D1 users.id when this person has an account. */
  user_id: text("user_id"),
});

export const cues = sqliteTable(
  "cues",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    scene_id: text("scene_id").references(() => scenes.id, { onDelete: "set null" }),
    /** Text, not a number: "0.10", "8.5A" must survive. */
    number: text("number"),
    description: text("description"),
    trigger_type: text("trigger_type"),
    trigger_value: text("trigger_value"),
    sm_call: text("sm_call"),
    lx_cue: text("lx_cue"),
    sq_cue: text("sq_cue"),
    timecode: text("timecode"),
    ae_time: text("ae_time"),
    measure: text("measure"),
    page: text("page"),
    status: text("status"),
    is_section: integer("is_section").notNull().default(0),
  },
  (t) => [index("cues_order_idx").on(t.order_key), index("cues_scene_idx").on(t.scene_id)],
);

export const content = sqliteTable(
  "content",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    scene_id: text("scene_id").references(() => scenes.id, { onDelete: "set null" }),
    name: text("name"),
    description: text("description"),
    creator_id: text("creator_id").references(() => persons.id, { onDelete: "set null" }),
    status: text("status"),
    loop_in: text("loop_in"),
    loop_out: text("loop_out"),
    duration: text("duration"),
    resolution: text("resolution"),
    frame_rate: real("frame_rate"),
    file_path: text("file_path"),
  },
  (t) => [index("content_order_idx").on(t.order_key), index("content_scene_idx").on(t.scene_id)],
);

export const notes = sqliteTable(
  "notes",
  {
    ...common(),
    body: text("body"),
    /** Multi-select: JSON array of option values. */
    type: text("type").notNull().default("[]"),
    priority: text("priority"),
    status: text("status"),
    /**
     * Retired (migration 0009): a note's content is the `note_content` link now. Always
     * null; kept because SQLite can't drop a foreign-key column without rebuilding `notes`
     * (which would cascade through every table referencing it). Not in FIELDS, not on the
     * wire (`RETIRED_COLUMNS` in tables.ts).
     */
    content_id: text("content_id").references(() => content.id, { onDelete: "set null" }),
    scene_id: text("scene_id").references(() => scenes.id, { onDelete: "set null" }),
    session: text("session"),
    completed_by: text("completed_by"),
    completed_at: integer("completed_at"),
  },
  (t) => [index("notes_created_idx").on(t.created_at)],
);

/**
 * Projection surfaces, LED walls and regions of them (data-model.md §Surface). Lengths are
 * meters (measurement fields); PPI, pixel pitch, aspect and throw width are computed on the
 * client (src/web/features/surfaces/formulas.ts). `images` (attachments) arrive with M3a.
 */
export const surfaces = sqliteTable(
  "surfaces",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    name: text("name"),
    /** Millumin channel/layer, "CH02.1". */
    channel: text("channel"),
    /** The surface this is a region of (no cycles; the op engine checks). */
    parent_id: text("parent_id"),
    width: real("width"),
    height: real("height"),
    pixel_width: real("pixel_width"),
    pixel_height: real("pixel_height"),
    throw_distance: real("throw_distance"),
    lens_ratio: real("lens_ratio"),
    description: text("description"),
  },
  (t) => [
    index("surfaces_order_idx").on(t.order_key),
    index("surfaces_parent_idx").on(t.parent_id),
  ],
);

// Join tables for many-to-many links. `position` keeps chip order stable.
export const cue_content = sqliteTable(
  "cue_content",
  {
    cue_id: text("cue_id")
      .notNull()
      .references(() => cues.id, { onDelete: "cascade" }),
    content_id: text("content_id")
      .notNull()
      .references(() => content.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.cue_id, t.content_id] }),
    index("cue_content_content_idx").on(t.content_id),
  ],
);

export const cue_assignees = sqliteTable(
  "cue_assignees",
  {
    cue_id: text("cue_id")
      .notNull()
      .references(() => cues.id, { onDelete: "cascade" }),
    person_id: text("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.cue_id, t.person_id] }),
    index("cue_assignees_person_idx").on(t.person_id),
  ],
);

export const note_cues = sqliteTable(
  "note_cues",
  {
    note_id: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    cue_id: text("cue_id")
      .notNull()
      .references(() => cues.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ columns: [t.note_id, t.cue_id] }), index("note_cues_cue_idx").on(t.cue_id)],
);

export const note_assignees = sqliteTable(
  "note_assignees",
  {
    note_id: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    person_id: text("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.note_id, t.person_id] }),
    index("note_assignees_person_idx").on(t.person_id),
  ],
);

export const note_content = sqliteTable(
  "note_content",
  {
    note_id: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    content_id: text("content_id")
      .notNull()
      .references(() => content.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.note_id, t.content_id] }),
    index("note_content_content_idx").on(t.content_id),
  ],
);

export const scene_surfaces = sqliteTable(
  "scene_surfaces",
  {
    scene_id: text("scene_id")
      .notNull()
      .references(() => scenes.id, { onDelete: "cascade" }),
    surface_id: text("surface_id")
      .notNull()
      .references(() => surfaces.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scene_id, t.surface_id] }),
    index("scene_surfaces_surface_idx").on(t.surface_id),
  ],
);

export const content_surfaces = sqliteTable(
  "content_surfaces",
  {
    content_id: text("content_id")
      .notNull()
      .references(() => content.id, { onDelete: "cascade" }),
    surface_id: text("surface_id")
      .notNull()
      .references(() => surfaces.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.content_id, t.surface_id] }),
    index("content_surfaces_surface_idx").on(t.surface_id),
  ],
);

/**
 * Saved views (R16/R17). `config` is a JSON ViewConfig (src/shared/views.ts). Shared views
 * have `owner_user_id` null; personal ones belong to that user. The DO gives a data table
 * with no shared view (a show created before views existed) its default view when it
 * starts; the op engine refuses to delete a table's last shared view.
 */
export const views = sqliteTable(
  "views",
  {
    ...common(),
    table: text("table").notNull(),
    name: text("name"),
    owner_user_id: text("owner_user_id"),
    is_default: integer("is_default").notNull().default(0),
    position: real("position"),
    config: text("config").notNull().default("{}"),
  },
  (t) => [index("views_table_idx").on(t.table)],
);

/**
 * Content versions (R10): "V03" records per content item. Exactly one per content item has
 * `is_current` (the op engine clears the others in the same batch). Deleting the content
 * deletes its versions. Migration 0004 also seeds `content_versions.status` options.
 */
export const content_versions = sqliteTable(
  "content_versions",
  {
    ...common(),
    content_id: text("content_id")
      .notNull()
      .references(() => content.id, { onDelete: "cascade" }),
    /** Text so "V03a" works. */
    version: text("version"),
    /** `YYYY-MM-DD`. */
    date: text("date"),
    rendered_by: text("rendered_by").references(() => persons.id, { onDelete: "set null" }),
    changes: text("changes"),
    file_path: text("file_path"),
    is_current: integer("is_current").notNull().default(0),
    status: text("status"),
    position: real("position"),
  },
  (t) => [index("content_versions_content_idx").on(t.content_id)],
);

/**
 * Files attached to a record's attachment field (R13), stored in R2 under `r2_key`
 * (`shows/<showId>/<id>/<filename>`). Rows are created by the upload route, never by
 * clients; deleting the row (or its record) deletes the R2 objects after commit.
 */
export const attachments = sqliteTable(
  "attachments",
  {
    ...common(),
    table: text("table").notNull(),
    record_id: text("record_id").notNull(),
    field: text("field").notNull().default("attachments"),
    filename: text("filename").notNull(),
    content_type: text("content_type").notNull(),
    size: integer("size").notNull(),
    r2_key: text("r2_key").notNull(),
    width: integer("width"),
    height: integer("height"),
    thumb_key: text("thumb_key"),
    position: real("position"),
  },
  (t) => [index("attachments_record_idx").on(t.table, t.record_id)],
);

/**
 * The show's script (R20; at most one per show, the op engine checks). `current_version_id`
 * is the version used for Cue.page and printing; deleting it makes the newest other
 * version current. No foreign key (scripts ↔ versions would be circular); the engine
 * clears it.
 */
export const scripts = sqliteTable("scripts", {
  ...common(),
  title: text("title"),
  current_version_id: text("current_version_id"),
});

/**
 * One imported version of the script. The extracted text (a ScriptText, src/shared/script.ts)
 * is gzipped JSON in R2 at `text_key`, never here (DO rows are capped; scripts are big).
 * `page_map` (JSON `[{startBlock, page, label}]`) lets the engine derive pages from blocks.
 * Created only by POST /script/versions; the original file is an attachment
 * (`script_versions.source_file`) whose id the client then sets in `attachment_id`.
 */
export const script_versions = sqliteTable(
  "script_versions",
  {
    ...common(),
    script_id: text("script_id")
      .notNull()
      .references(() => scripts.id, { onDelete: "cascade" }),
    label: text("label"),
    attachment_id: text("attachment_id"),
    imported_at: integer("imported_at"),
    source: text("source"),
    confidence: real("confidence"),
    text_key: text("text_key"),
    /** Bytes of the gzipped text in R2 (counted in `shows.storage_bytes`). */
    text_bytes: integer("text_bytes"),
    block_count: integer("block_count"),
    page_count: integer("page_count"),
    page_map: text("page_map").notNull().default("[]"),
    /** Anchor counts by state after re-anchoring (JSON). */
    stats: text("stats").notNull().default("{}"),
    position: real("position"),
  },
  (t) => [index("script_versions_script_idx").on(t.script_id)],
);

/**
 * Where a cue sits in one script version (decision 0004): block/offset/length in the
 * version's joined text, the quote and ≤ 32 characters of context either side. `page`
 * (physical, 1-based) is derived from `block` by the engine. Block/offset/length are null
 * only for a `missing` anchor. One per cue and version.
 */
export const cue_anchors = sqliteTable(
  "cue_anchors",
  {
    ...common(),
    cue_id: text("cue_id")
      .notNull()
      .references(() => cues.id, { onDelete: "cascade" }),
    script_version_id: text("script_version_id")
      .notNull()
      .references(() => script_versions.id, { onDelete: "cascade" }),
    block: integer("block"),
    offset: integer("offset"),
    length: integer("length"),
    quote: text("quote"),
    prefix: text("prefix"),
    suffix: text("suffix"),
    page: integer("page"),
    state: text("state"),
    confidence: real("confidence"),
  },
  (t) => [
    uniqueIndex("cue_anchors_cue_version_idx").on(t.cue_id, t.script_version_id),
    index("cue_anchors_version_idx").on(t.script_version_id),
  ],
);

/**
 * Custom field definitions (R9; src/shared/custom-fields.ts). `table` is a core table name
 * or `custom:<customTableId>`; `key` is unique per table and names the value in each row's
 * `custom` JSON. `options` is JSON (select choices, link target, formula, sensitive…).
 */
export const custom_fields = sqliteTable(
  "custom_fields",
  {
    ...common(),
    table: text("table").notNull(),
    key: text("key").notNull(),
    label: text("label"),
    type: text("type").notNull(),
    options: text("options").notNull().default("{}"),
    position: real("position"),
    width: real("width"),
  },
  (t) => [uniqueIndex("custom_fields_table_key_idx").on(t.table, t.key)],
);

/** User-made tables (R9); their rows are `custom_rows`, their fields custom fields. */
export const custom_tables = sqliteTable("custom_tables", {
  ...common(),
  key: text("key"),
  label: text("label"),
  icon: text("icon"),
  position: real("position"),
  primary_field_key: text("primary_field_key"),
});

/** Rows of all custom tables; values in `custom`. Show order per table by `order_key`. */
export const custom_rows = sqliteTable(
  "custom_rows",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    table_id: text("table_id")
      .notNull()
      .references(() => custom_tables.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("custom_rows_order_idx").on(t.order_key),
    index("custom_rows_table_idx").on(t.table_id),
  ],
);

/** Shot lists for video shoots (R14). */
export const shot_lists = sqliteTable("shot_lists", {
  ...common(),
  name: text("name"),
  shoot_date: text("shoot_date"),
  location: text("location"),
  notes: text("notes"),
  position: real("position"),
});

/** Shots (R14): ordered like cues, grouped by `group` text; `resolution` is `{w, h}` JSON. */
export const shots = sqliteTable(
  "shots",
  {
    ...common(),
    order_key: text("order_key").notNull(),
    shot_list_id: text("shot_list_id")
      .notNull()
      .references(() => shot_lists.id, { onDelete: "cascade" }),
    number: text("number"),
    group: text("group"),
    description: text("description"),
    framing: text("framing"),
    camera: text("camera"),
    lens: text("lens"),
    resolution: text("resolution"),
    frame_rate: real("frame_rate"),
    duration: text("duration"),
    status: text("status"),
  },
  (t) => [index("shots_order_idx").on(t.order_key), index("shots_list_idx").on(t.shot_list_id)],
);

export const shot_talent = sqliteTable(
  "shot_talent",
  {
    shot_id: text("shot_id")
      .notNull()
      .references(() => shots.id, { onDelete: "cascade" }),
    person_id: text("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shot_id, t.person_id] }),
    index("shot_talent_person_idx").on(t.person_id),
  ],
);

export const shot_content = sqliteTable(
  "shot_content",
  {
    shot_id: text("shot_id")
      .notNull()
      .references(() => shots.id, { onDelete: "cascade" }),
    content_id: text("content_id")
      .notNull()
      .references(() => content.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shot_id, t.content_id] }),
    index("shot_content_content_idx").on(t.content_id),
  ],
);

/**
 * R2 objects of deleted attachments, kept for 24 h so Undo can bring a file back (a
 * restore recreates the row with the same id and removes it from here). The DO's alarm
 * purges older ones from R2 and only then gives the bytes back to `shows.storage_bytes`.
 */
export const pending_r2_deletes = sqliteTable(
  "pending_r2_deletes",
  {
    attachment_id: text("attachment_id").primaryKey(),
    r2_key: text("r2_key").notNull(),
    size: integer("size").notNull(),
    deleted_at: integer("deleted_at").notNull(),
    /**
     * The deleted row (JSON, as stored): a restore recreates exactly this. Replaced by a
     * marker once the purge claims the file (it can't be restored from then on).
     */
    row: text("row").notNull(),
  },
  (t) => [index("pending_r2_deletes_at_idx").on(t.deleted_at)],
);

/** Per-show select options (`table.field` → values). Seeded by migration 0002. */
export const field_options = sqliteTable(
  "field_options",
  {
    table: text("table").notNull(),
    field: text("field").notNull(),
    value: text("value").notNull(),
    color: text("color").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ columns: [t.table, t.field, t.value] })],
);

/**
 * Change history: one row per changed field (create/delete: one row with field "*").
 * A batch's version is the highest `version` it wrote.
 */
export const changes = sqliteTable(
  "changes",
  {
    version: integer("version").primaryKey({ autoIncrement: true }),
    ts: integer("ts").notNull(),
    user_id: text("user_id").notNull(),
    table: text("table").notNull(),
    record_id: text("record_id").notNull(),
    field: text("field").notNull(),
    /** JSON-encoded; null = absent. */
    old: text("old"),
    new: text("new"),
    client_id: text("client_id"),
  },
  (t) => [index("changes_record_idx").on(t.table, t.record_id)],
);
