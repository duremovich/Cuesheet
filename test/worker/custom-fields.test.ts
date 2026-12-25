// M5a: custom fields (every type, link targets, attachment fields, sensitive values),
// custom tables (ops, views, history, snapshot, cascades) and the import of the other
// Airtable CSVs into custom tables.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import breakdownCsv from "../../examples/Breakdown-Grid view.csv?raw";
import calendarCsv from "../../examples/Calendar-Grid view.csv?raw";
import contentCsv from "../../examples/Content-Grid view.csv?raw";
import cueListCsv from "../../examples/Cue List-Video Cue List View.csv?raw";
import directoryCsv from "../../examples/Directory-Grid view.csv?raw";
import milluminCsv from "../../examples/Millumin-Grid view.csv?raw";
import networkCsv from "../../examples/Network-Grid view.csv?raw";
import notesCsv from "../../examples/Notes-NOTES.csv?raw";
import personnelCsv from "../../examples/Personnel-Grid view.csv?raw";
import referenceCsv from "../../examples/Reference Links-Grid view.csv?raw";
import surfacesCsv from "../../examples/Surfaces-Gallery.csv?raw";
import type { Role } from "../../src/shared/api";
import { customTableRef } from "../../src/shared/custom-fields";
import { newId } from "../../src/shared/ids";
import type {
  AnyOp,
  HistoryResponse,
  ImportResponse,
  SnapshotResponse,
} from "../../src/shared/ops";
import type { MutationContext } from "../../src/worker/do/ops-engine";
import { HIDDEN_VALUE } from "../../src/worker/do/ops-engine";
import type { MutateResult } from "../../src/worker/do/ShowDO";
import { api, createShow, loginAdmin, ORIGIN, post } from "./helpers";

const ALL_EXAMPLES: Record<string, string> = {
  "Breakdown-Grid view.csv": breakdownCsv,
  "Personnel-Grid view.csv": personnelCsv,
  "Content-Grid view.csv": contentCsv,
  "Cue List-Video Cue List View.csv": cueListCsv,
  "Notes-NOTES.csv": notesCsv,
  "Surfaces-Gallery.csv": surfacesCsv,
  "Calendar-Grid view.csv": calendarCsv,
  "Directory-Grid view.csv": directoryCsv,
  "Reference Links-Grid view.csv": referenceCsv,
  "Network-Grid view.csv": networkCsv,
  "Millumin-Grid view.csv": milluminCsv,
};

let seq = 0;
async function freshShow() {
  const name = `custom-${Date.now()}-${seq++}`;
  const stub = env.SHOW.get(env.SHOW.idFromName(name));
  await stub.sync(name, name);
  return stub;
}

const ctx = (role: Role = "editor", userId = "u-editor"): MutationContext => ({
  userId,
  role,
  clientId: `client-${userId}`,
});

async function snapshot(stub: { snapshotJson(): Promise<string> }): Promise<SnapshotResponse> {
  return JSON.parse(await stub.snapshotJson()) as SnapshotResponse;
}

function ok(r: MutateResult) {
  if (!r.ok) throw new Error(`mutate failed: ${r.error} (op ${r.opIndex})`);
  return r;
}

function fail(r: MutateResult) {
  if (r.ok) throw new Error("expected the batch to fail");
  return r;
}

const field = (
  table: string,
  key: string,
  type: string,
  options: Record<string, unknown> = {},
  id = newId(),
): AnyOp => ({
  op: "create",
  table: "custom_fields",
  id,
  fields: { table, key, label: key.replace(/_/g, " "), type, options },
});

const setCustom = (table: "cues" | "custom_rows" | "shots", id: string, custom: object): AnyOp => ({
  op: "update",
  table,
  id,
  fields: { custom },
});

describe("custom fields: definitions", () => {
  it("creates, renames, reorders and refuses bad definitions", async () => {
    const stub = await freshShow();
    const id = newId();
    ok(await stub.mutate(ctx(), [field("cues", "camera_move", "text", {}, id)]));
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id, fields: { label: "Camera", position: 3 } },
      ]),
    );
    const snap = await snapshot(stub);
    expect(snap.tables.custom_fields).toMatchObject([
      { id, table: "cues", key: "camera_move", label: "Camera", type: "text", position: 3 },
    ]);
    // Same key on the same table; bad key; unknown table / type; key can't change.
    expect(fail(await stub.mutate(ctx(), [field("cues", "camera_move", "text")])).error).toMatch(
      /already has a field/,
    );
    ok(await stub.mutate(ctx(), [field("scenes", "camera_move", "text")]));
    fail(await stub.mutate(ctx(), [field("cues", "Bad Key", "text")]));
    fail(await stub.mutate(ctx(), [field("views", "x", "text")]));
    fail(await stub.mutate(ctx(), [field("cues", "y", "rainbow")]));
    fail(await stub.mutate(ctx(), [field("cues", "z", "link", { target: "nowhere" })]));
    fail(await stub.mutate(ctx(), [field("cues", "f", "formula", {})]));
    fail(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id, fields: { key: "other" } },
      ]),
    );
  });

  it("is for editors and owners only", async () => {
    const stub = await freshShow();
    for (const role of ["commenter", "viewer"] as const) {
      expect(
        fail(await stub.mutate(ctx(role, `u-${role}`), [field("cues", "x", "text")])).status,
      ).toBe(403);
    }
    ok(await stub.mutate(ctx("owner", "u-owner"), [field("cues", "x", "text")]));
  });
});

describe("custom fields: values", () => {
  it("validates every stored type", async () => {
    const stub = await freshShow();
    const cue = newId();
    const person = newId();
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "cues", id: cue, fields: { number: "1" } },
        { op: "create", table: "persons", id: person, fields: { name: "Casey" } },
        field("cues", "t", "text"),
        field("cues", "lt", "longtext"),
        field("cues", "n", "number"),
        field("cues", "cb", "checkbox"),
        field("cues", "sel", "select", { choices: [{ value: "A", color: "red" }, { value: "B" }] }),
        field("cues", "ms", "multiselect", { choices: [{ value: "A" }, { value: "B" }] }),
        field("cues", "d", "date"),
        field("cues", "dt", "datetime"),
        field("cues", "dur", "duration"),
        field("cues", "tc", "timecode"),
        field("cues", "len", "measurement"),
        field("cues", "px", "pixel_size"),
        field("cues", "u", "url"),
        field("cues", "who", "link", { target: "persons" }),
        field("cues", "one", "link", { target: "persons", multiple: false }),
        field("cues", "files", "attachment"),
        field("cues", "calc", "formula", { formula: "{n} * 2" }),
      ]),
    );
    const good = {
      t: "hello",
      lt: "line 1\nline 2",
      n: 4.5,
      cb: true,
      sel: "A",
      ms: ["B", "A"],
      d: "2026-09-30",
      dt: "2026-09-30T19:30",
      dur: "0:01:30.5",
      tc: "01:00:10:12",
      len: 4.5,
      px: { w: 1920, h: 1080 },
      u: "https://example.com/x",
      who: [person],
      one: [person],
    };
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, good)]));
    const snap = await snapshot(stub);
    expect(snap.tables.cues[0]?.custom).toEqual(good);
    // Default select color is gray.
    const sel = snap.tables.custom_fields.find((f) => f.key === "sel");
    expect(sel?.options.choices).toEqual([
      { value: "A", color: "red" },
      { value: "B", color: "gray" },
    ]);

    const bad: Record<string, unknown> = {
      t: 5,
      n: "4",
      cb: "yes",
      sel: "C",
      ms: ["A", "A"],
      d: "2026-02-30",
      dt: "2026-09-30 19:30",
      dur: "90 s",
      tc: "01:00:10",
      len: -1,
      px: { w: 0, h: 5 },
      u: "not a url",
      who: [newId()],
      one: [person, person],
      files: ["x"],
      calc: 3,
    };
    for (const [k, v] of Object.entries(bad)) {
      const r = fail(await stub.mutate(ctx(), [setCustom("cues", cue, { [k]: v })]));
      expect(r.error, k).toMatch(new RegExp(`custom\\.${k}`));
    }
    // null clears; keys without a definition stay free-form.
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { t: null, note_from_import: "x" })]));
    const after = (await snapshot(stub)).tables.cues[0]?.custom;
    expect(after?.t).toBeUndefined();
    expect(after?.note_from_import).toBe("x");
  });

  it("clears values when a field is deleted, retyped or loses a choice; links follow deletes", async () => {
    const stub = await freshShow();
    const [cue, p1, p2] = [newId(), newId(), newId()];
    const [fText, fSel, fLink] = [newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "persons", id: p1, fields: { name: "A" } },
        { op: "create", table: "persons", id: p2, fields: { name: "B" } },
        { op: "create", table: "cues", id: cue, fields: {} },
        field("cues", "t", "text", {}, fText),
        field("cues", "sel", "multiselect", { choices: [{ value: "A" }, { value: "B" }] }, fSel),
        field("cues", "who", "link", { target: "persons" }, fLink),
        setCustom("cues", cue, { t: "x", sel: ["A", "B"], who: [p1, p2] }),
      ]),
    );
    // Text → long text keeps; a removed choice leaves; a deleted person leaves the link.
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: fText, fields: { type: "longtext" } },
        {
          op: "update",
          table: "custom_fields",
          id: fSel,
          fields: { options: { choices: [{ value: "B" }] } },
        },
        { op: "delete", table: "persons", id: p1 },
      ]),
    );
    expect((await snapshot(stub)).tables.cues[0]?.custom).toEqual({
      t: "x",
      sel: ["B"],
      who: [p2],
    });
    // Long text → number clears; deleting the link field clears it.
    const r = ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: fText, fields: { type: "number" } },
        { op: "delete", table: "custom_fields", id: fLink },
      ]),
    );
    expect((await snapshot(stub)).tables.cues[0]?.custom).toEqual({ sel: ["B"] });
    // The cascades are explicit ops (clients replay them).
    expect(r.ops.filter((o) => o.op === "update" && o.table === "cues")).toHaveLength(2);
  });

  it("keeps sensitive values out of history", async () => {
    const stub = await freshShow();
    const cue = newId();
    ok(
      await stub.mutate(ctx(), [
        field("cues", "password", "text", { sensitive: true }),
        { op: "create", table: "cues", id: cue, fields: { custom: { password: "hunter2" } } },
      ]),
    );
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { password: "correct horse" })]));
    ok(await stub.mutate(ctx(), [{ op: "delete", table: "cues", id: cue }]));
    const history = await stub.history({ table: "cues", id: cue });
    const text = JSON.stringify(history);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("correct horse");
    expect(history.find((h) => h.field === "custom.password")).toMatchObject({
      old: JSON.stringify(HIDDEN_VALUE),
      new: JSON.stringify(HIDDEN_VALUE),
    });
    // The value itself is stored (members can reveal it).
  });

  it("attachment custom fields: upload, then files go with the field", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "custom-files");
    const cue = newId();
    const fieldId = newId();
    const m = await post(
      `/api/shows/${show.id}/mutate`,
      {
        clientId: "c",
        ops: [
          { op: "create", table: "cues", id: cue, fields: { number: "1" } },
          field("cues", "storyboard", "attachment", {}, fieldId),
        ],
      },
      admin,
    );
    expect(m.status).toBe(200);
    const bad = await post(
      `/api/shows/${show.id}/attachments/upload-url`,
      {
        table: "cues",
        recordId: cue,
        field: "nope",
        filename: "a.png",
        contentType: "image/png",
        size: 3,
      },
      admin,
    );
    expect(bad.status).toBe(400);
    const res = await post(
      `/api/shows/${show.id}/attachments/upload-url`,
      {
        table: "cues",
        recordId: cue,
        field: "storyboard",
        filename: "board.txt",
        contentType: "text/plain",
        size: 3,
      },
      admin,
    );
    expect(res.status).toBe(200);
    const { uploadUrl } = (await res.json()) as { uploadUrl: string };
    const put = await api(uploadUrl, {
      method: "PUT",
      body: new TextEncoder().encode("abc"),
      headers: { "Content-Type": "text/plain" },
      cookie: admin,
    });
    expect(put.status, await put.clone().text()).toBe(201);
    const stub = env.SHOW.get(env.SHOW.idFromName(show.id));
    let snap = await snapshot(stub);
    expect(snap.tables.attachments).toMatchObject([
      { table: "cues", record_id: cue, field: "storyboard" },
    ]);
    ok(
      await stub.mutate(ctx("owner", "u"), [{ op: "delete", table: "custom_fields", id: fieldId }]),
    );
    snap = await snapshot(stub);
    expect(snap.tables.attachments).toHaveLength(0);
  });
});

describe("custom tables", () => {
  it("rows, links between custom tables, views, history and cascades", async () => {
    const stub = await freshShow();
    const [net, gear] = [newId(), newId()];
    const [r1, r2, g1] = [newId(), newId(), newId()];
    const view = newId();
    ok(
      await stub.mutate(ctx(), [
        {
          op: "create",
          table: "custom_tables",
          id: net,
          fields: { label: "Network", position: 1 },
        },
        { op: "create", table: "custom_tables", id: gear, fields: { label: "Gear", position: 2 } },
        field(customTableRef(net), "name", "text"),
        field(customTableRef(net), "ip", "text"),
        field(customTableRef(gear), "device", "text"),
        field(customTableRef(gear), "network", "link", { target: customTableRef(net) }),
        {
          op: "create",
          table: "views",
          id: view,
          fields: { table: customTableRef(net), name: "All rows", is_default: true },
        },
        {
          op: "create",
          table: "custom_rows",
          id: r1,
          fields: { table_id: net, custom: { name: "Mac" } },
        },
        {
          op: "create",
          table: "custom_rows",
          id: r2,
          fields: { table_id: net, custom: { name: "LED" } },
        },
        {
          op: "create",
          table: "custom_rows",
          id: g1,
          fields: { table_id: gear, custom: { device: "Switch", network: [r1, r2] } },
        },
      ]),
    );
    ok(await stub.mutate(ctx(), [{ op: "move", table: "custom_rows", id: r2, before: r1 }]));
    // A link must point into its target table.
    fail(await stub.mutate(ctx(), [setCustom("custom_rows", g1, { network: [g1] })]));
    // A view config may use the table's custom fields (and nothing else).
    ok(
      await stub.mutate(ctx(), [
        {
          op: "update",
          table: "views",
          id: view,
          fields: {
            config: {
              filters: [{ key: "custom.ip", op: "contains", value: "192" }],
              filterMode: "and",
              sorts: [{ key: "custom.name", dir: "asc" }],
              sortMode: "live",
              group: { key: null },
              fields: [],
              rowHeight: "normal",
              frozenCount: 1,
              colorRules: [],
            },
          },
        },
      ]),
    );
    fail(
      await stub.mutate(ctx(), [
        {
          op: "update",
          table: "views",
          id: view,
          fields: {
            config: {
              filters: [{ key: "number", op: "contains", value: "1" }],
              filterMode: "and",
              sorts: [],
              sortMode: "none",
              group: { key: null },
              fields: [],
              rowHeight: "normal",
              frozenCount: 1,
              colorRules: [],
            },
          },
        },
      ]),
    );
    let snap = await snapshot(stub);
    expect(snap.tables.custom_rows.filter((r) => r.table_id === net).map((r) => r.id)).toEqual([
      r2,
      r1,
    ]);
    const history = await stub.history({ table: "custom_rows", id: g1 });
    expect(history.some((h) => h.field === "*")).toBe(true);

    // Deleting a row leaves the links; deleting the table takes its rows, fields, views and
    // the link field pointing at it.
    ok(await stub.mutate(ctx(), [{ op: "delete", table: "custom_rows", id: r1 }]));
    snap = await snapshot(stub);
    expect(snap.tables.custom_rows.find((r) => r.id === g1)?.custom.network).toEqual([r2]);
    ok(await stub.mutate(ctx(), [{ op: "delete", table: "custom_tables", id: net }]));
    snap = await snapshot(stub);
    expect(snap.tables.custom_rows.map((r) => r.id)).toEqual([g1]);
    expect(snap.tables.custom_rows[0]?.custom).toEqual({ device: "Switch" });
    expect(snap.tables.custom_fields.map((f) => f.key)).toEqual(["device"]);
    expect(snap.tables.views.some((v) => v.table === customTableRef(net))).toBe(false);
  });

  it("a deleted custom field leaves the views that used it", async () => {
    const stub = await freshShow();
    const [t, f, v] = [newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "custom_tables", id: t, fields: { label: "Calendar" } },
        field(customTableRef(t), "status", "select", { choices: [{ value: "Done" }] }, f),
        {
          op: "create",
          table: "views",
          id: v,
          fields: {
            table: customTableRef(t),
            name: "Done",
            config: {
              filters: [{ key: "custom.status", op: "is", value: "Done" }],
              filterMode: "and",
              sorts: [],
              sortMode: "none",
              group: { key: "custom.status" },
              fields: [{ key: "custom.status", width: 120 }],
              rowHeight: "normal",
              frozenCount: 1,
              colorRules: [],
            },
          },
        },
        { op: "delete", table: "custom_fields", id: f },
        // Saving the view again drops the stale references instead of failing.
        {
          op: "update",
          table: "views",
          id: v,
          fields: {
            config: {
              filters: [{ key: "custom.status", op: "is", value: "Done" }],
              filterMode: "and",
              sorts: [],
              sortMode: "none",
              group: { key: "custom.status" },
              fields: [{ key: "custom.status" }],
              rowHeight: "tall",
              frozenCount: 1,
              colorRules: [],
            },
          },
        },
      ]),
    );
    const view = (await snapshot(stub)).tables.views.find((x) => x.id === v);
    expect(view?.config).toMatchObject({
      filters: [],
      group: { key: null },
      fields: [],
      rowHeight: "tall",
    });
  });

  it("a deleted field leaves a view that froze every column, which stays savable", async () => {
    const stub = await freshShow();
    const [t, v, f] = [newId(), newId(), newId()];
    const ref = customTableRef(t);
    const config = {
      filters: [{ key: "custom.c", op: "is", value: "x" }],
      filterMode: "and",
      sorts: [],
      sortMode: "none",
      group: { key: null },
      fields: [],
      rowHeight: "auto",
      frozenCount: 3,
      colorRules: [],
    };
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "custom_tables", id: t, fields: { label: "Gear" } },
        field(ref, "a", "text"),
        field(ref, "b", "text"),
        field(ref, "c", "text", {}, f),
        { op: "create", table: "views", id: v, fields: { table: ref, name: "All", config } },
      ]),
    );
    ok(await stub.mutate(ctx(), [{ op: "delete", table: "custom_fields", id: f }]));
    const stored = (await snapshot(stub)).tables.views.find((x) => x.id === v)?.config;
    expect(stored).toMatchObject({ filters: [], frozenCount: 2 });
    // Saving it from a tab that still has the old config works too.
    ok(await stub.mutate(ctx(), [{ op: "update", table: "views", id: v, fields: { config } }]));
  });

  it("views can't name a custom table that doesn't exist", async () => {
    const stub = await freshShow();
    fail(
      await stub.mutate(ctx(), [
        {
          op: "create",
          table: "views",
          id: newId(),
          fields: { table: customTableRef(newId()), name: "x" },
        },
      ]),
    );
  });
});

describe("import: the whole example base", () => {
  it("core tables plus five custom tables (Calendar, Directory, Reference Links, Network, Millumin)", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "import-everything");
    const form = new FormData();
    for (const [name, text] of Object.entries(ALL_EXAMPLES)) {
      form.append("files", new File([text], name, { type: "text/csv" }));
    }
    const res = await api(`/api/shows/${show.id}/import/airtable`, {
      method: "POST",
      body: form,
      cookie: admin,
      headers: { Origin: ORIGIN },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as ImportResponse;
    expect(body.created).toMatchObject({ cues: 120, custom_tables: 5 });
    const stub = env.SHOW.get(env.SHOW.idFromName(show.id));
    const snap = await snapshot(stub);
    const byLabel = (label: string) => {
      const t = snap.tables.custom_tables.find((x) => x.label === label);
      const ref = customTableRef(t?.id ?? "");
      return {
        fields: Object.fromEntries(
          snap.tables.custom_fields.filter((f) => f.table === ref).map((f) => [f.key, f.type]),
        ),
        rows: snap.tables.custom_rows.filter((r) => r.table_id === t?.id),
      };
    };
    const calendar = byLabel("Calendar");
    expect(calendar.fields).toMatchObject({
      milestone: "text",
      date: "date",
      attachments: "attachment",
    });
    expect(calendar.rows.find((r) => r.custom.milestone === "Opening")?.custom.date).toBe(
      "2026-09-24",
    );
    expect(byLabel("Directory").fields).toMatchObject({ name: "text", link: "url" });
    expect(byLabel("Millumin").fields).toMatchObject({ notes: "text", toggle: "checkbox" });
    expect(byLabel("Reference Links").rows).toHaveLength(11);
  });
});

describe("import: other CSVs become custom tables", () => {
  it("types guessed, sensitive passwords, unmapped core columns as custom fields", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "import-custom");
    const personnel = `${personnelCsv.trimEnd().split("\n")[0]},Shirt size\r\nAlex Doe,Actor,alex@example.com,,Example Theatre,checked,,,M\r\n`;
    const form = new FormData();
    form.append("files", new File([networkCsv], "Network-Grid view.csv", { type: "text/csv" }));
    form.append(
      "files",
      new File([referenceCsv], "Reference Links-Grid view.csv", { type: "text/csv" }),
    );
    form.append("files", new File([personnel], "Personnel-Grid view.csv", { type: "text/csv" }));
    form.append(
      "mapping",
      JSON.stringify({
        columns: [
          {
            file: "Personnel-Grid view.csv",
            column: "Shirt size",
            label: "Shirt size",
            type: "select",
          },
        ],
        tables: [{ file: "Reference Links-Grid view.csv", label: "Links" }],
      }),
    );
    const res = await api(`/api/shows/${show.id}/import/airtable`, {
      method: "POST",
      body: form,
      cookie: admin,
      headers: { Origin: ORIGIN },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ImportResponse;
    expect(body.created.custom_tables).toBe(2);
    expect(body.created.persons).toBe(1);
    const stub = env.SHOW.get(env.SHOW.idFromName(show.id));
    const snap = await snapshot(stub);
    const tables = snap.tables.custom_tables.map((t) => t.label);
    expect(tables).toEqual(["Network", "Links"]);
    const network = snap.tables.custom_tables.find((t) => t.label === "Network");
    const ref = customTableRef(network?.id ?? "");
    const fields = Object.fromEntries(
      snap.tables.custom_fields.filter((f) => f.table === ref).map((f) => [f.key, f]),
    );
    expect(fields.ip?.type).toBe("text");
    expect(fields.password).toMatchObject({ type: "text", options: { sensitive: true } });
    expect(fields.type?.type).toBe("select");
    expect(network?.primary_field_key).toBe("name");
    const rows = snap.tables.custom_rows.filter((r) => r.table_id === network?.id);
    expect(rows.length).toBeGreaterThan(3);
    expect(rows[0]?.custom).toMatchObject({ name: "Novastar LED Processor", ip: "192.168.11.163" });
    // A default view for each custom table.
    expect(snap.tables.views.filter((v) => v.table === ref)).toHaveLength(1);
    // Reference links: URL and checkbox columns.
    const links = snap.tables.custom_tables.find((t) => t.label === "Links");
    const linkFields = snap.tables.custom_fields.filter(
      (f) => f.table === customTableRef(links?.id ?? ""),
    );
    expect(linkFields.find((f) => f.key === "notes")?.type).toBe("url");
    expect(linkFields.find((f) => f.key === "pin")?.type).toBe("checkbox");
    // Personnel's extra column became a select custom field with a value.
    const shirt = snap.tables.custom_fields.find((f) => f.table === "persons");
    expect(shirt).toMatchObject({ key: "shirt_size", type: "select" });
    expect(snap.tables.persons[0]?.custom).toMatchObject({ shirt_size: "M" });
    // Passwords never reach the history.
    const history = (await (
      await api(`/api/shows/${show.id}/history?table=custom_rows&limit=1000`, { cookie: admin })
    ).json()) as HistoryResponse;
    expect(JSON.stringify(history)).not.toContain("REDACTED");
  });
});

// ---- Review fixes: choice renames, type/target changes, free-form keys, history ----

const viewConfig = (patch: Record<string, unknown> = {}) => ({
  filters: [],
  filterMode: "and",
  sorts: [],
  sortMode: "none",
  group: { key: null },
  fields: [],
  rowHeight: "normal",
  frozenCount: 1,
  colorRules: [],
  ...patch,
});

describe("custom fields: changes that rewrite values and views", () => {
  it("renaming a choice rewrites the rows and the views' filters and color rules", async () => {
    const stub = await freshShow();
    const [cue, cue2, f, v] = [newId(), newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        field("cues", "cam", "select", { choices: [{ value: "A" }, { value: "B" }] }, f),
        { op: "create", table: "cues", id: cue, fields: { custom: { cam: "A" } } },
        { op: "create", table: "cues", id: cue2, fields: { custom: { cam: "B" } } },
        {
          op: "create",
          table: "views",
          id: v,
          fields: {
            table: "cues",
            name: "Cam A",
            config: viewConfig({
              filters: [{ key: "custom.cam", op: "anyOf", value: ["A", "B"] }],
              colorRules: [
                {
                  when: [{ key: "custom.cam", op: "is", value: "A" }],
                  mode: "and",
                  target: "row",
                  color: "red",
                },
              ],
            }),
          },
        },
      ]),
    );
    ok(
      await stub.mutate(ctx(), [
        {
          op: "update",
          table: "custom_fields",
          id: f,
          fields: {
            options: { choices: [{ value: "Alpha" }, { value: "B" }] },
            renames: [{ from: "A", to: "Alpha" }],
          },
        },
      ]),
    );
    const snap = await snapshot(stub);
    expect(snap.tables.cues.find((c) => c.id === cue)?.custom.cam).toBe("Alpha");
    expect(snap.tables.cues.find((c) => c.id === cue2)?.custom.cam).toBe("B");
    const config = snap.tables.views.find((x) => x.id === v)?.config as {
      filters: { value: unknown }[];
      colorRules: { when: { value: unknown }[] }[];
    };
    expect(config.filters[0]?.value).toEqual(["Alpha", "B"]);
    expect(config.colorRules[0]?.when[0]?.value).toBe("Alpha");
    // Renames only for select fields.
    const t = newId();
    ok(await stub.mutate(ctx(), [field("cues", "t", "text", {}, t)]));
    fail(
      await stub.mutate(ctx(), [
        {
          op: "update",
          table: "custom_fields",
          id: t,
          fields: { renames: [{ from: "a", to: "b" }] },
        },
      ]),
    );
  });

  it("a type change keeps select → text values and drops what views can't use any more", async () => {
    const stub = await freshShow();
    const [cue, f, ms, v] = [newId(), newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        field("cues", "cam", "select", { choices: [{ value: "A" }] }, f),
        field("cues", "tags", "multiselect", { choices: [{ value: "x" }, { value: "y" }] }, ms),
        {
          op: "create",
          table: "cues",
          id: cue,
          fields: { custom: { cam: "A", tags: ["x", "y"] } },
        },
        {
          op: "create",
          table: "views",
          id: v,
          fields: {
            table: "cues",
            name: "By cam",
            config: viewConfig({
              group: { key: "custom.cam" },
              filters: [
                { key: "custom.cam", op: "anyOf", value: ["A"] },
                { key: "custom.cam", op: "isNotEmpty" },
              ],
              sorts: [{ key: "custom.cam", dir: "asc" }],
            }),
          },
        },
      ]),
    );
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: f, fields: { type: "text", options: {} } },
        { op: "update", table: "custom_fields", id: ms, fields: { type: "longtext", options: {} } },
      ]),
    );
    const snap = await snapshot(stub);
    expect(snap.tables.cues[0]?.custom).toEqual({ cam: "A", tags: "x, y" });
    const config = snap.tables.views.find((x) => x.id === v)?.config;
    // anyOf doesn't apply to text; grouping by text isn't possible; the rest stays.
    expect(config).toMatchObject({
      group: { key: null },
      filters: [{ key: "custom.cam", op: "isNotEmpty" }],
      sorts: [{ key: "custom.cam", dir: "asc" }],
    });
  });

  it("a link's new target clears it; many → one keeps the first", async () => {
    const stub = await freshShow();
    const [cue, p1, p2, s1, f, g] = [newId(), newId(), newId(), newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "persons", id: p1, fields: { name: "A" } },
        { op: "create", table: "persons", id: p2, fields: { name: "B" } },
        { op: "create", table: "scenes", id: s1, fields: { name: "S" } },
        field("cues", "who", "link", { target: "persons" }, f),
        field("cues", "crew", "link", { target: "persons" }, g),
        {
          op: "create",
          table: "cues",
          id: cue,
          fields: { custom: { who: [p1, p2], crew: [p2, p1] } },
        },
      ]),
    );
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: f, fields: { options: { target: "scenes" } } },
        {
          op: "update",
          table: "custom_fields",
          id: g,
          fields: { options: { target: "persons", multiple: false } },
        },
      ]),
    );
    expect((await snapshot(stub)).tables.cues[0]?.custom).toEqual({ crew: [p2] });
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { who: [s1] })]));
  });

  it("free-form keys are capped; a field defined over one keeps only fitting values", async () => {
    const stub = await freshShow();
    const [a, b] = [newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        { op: "create", table: "cues", id: a, fields: { custom: { size: "12" } } },
        { op: "create", table: "cues", id: b, fields: { custom: { size: 12 } } },
      ]),
    );
    const r = fail(await stub.mutate(ctx(), [setCustom("cues", a, { blob: "x".repeat(17_000) })]));
    expect(r.error).toMatch(/at most 16 KB/);
    ok(await stub.mutate(ctx(), [field("cues", "size", "number")]));
    const snap = await snapshot(stub);
    expect(snap.tables.cues.find((c) => c.id === a)?.custom).toEqual({});
    expect(snap.tables.cues.find((c) => c.id === b)?.custom).toEqual({ size: 12 });
  });

  it("values written while sensitive stay hidden in history after the flag is removed", async () => {
    const stub = await freshShow();
    const [cue, f] = [newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        field("cues", "pin", "text", { sensitive: true }, f),
        { op: "create", table: "cues", id: cue, fields: {} },
      ]),
    );
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { pin: "1234" })]));
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: f, fields: { options: {} } },
      ]),
    );
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { pin: "5678" })]));
    const history = await stub.history({ table: "cues", id: cue });
    const text = JSON.stringify(history);
    expect(text).not.toContain("1234");
    expect(text).toContain("5678");
  });

  it("so do values the row was created with (imported passwords)", async () => {
    const stub = await freshShow();
    const [cue, gone, f] = [newId(), newId(), newId()];
    const make = (id: string, pin: string): AnyOp => ({
      op: "create",
      table: "cues",
      id,
      fields: { custom: { pin } },
    });
    ok(
      await stub.mutate(ctx(), [
        field("cues", "pin", "text", { sensitive: true }, f),
        make(cue, "1234"),
        make(gone, "4321"),
      ]),
    );
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: f, fields: { options: {} } },
      ]),
    );
    ok(
      await stub.mutate(ctx(), [
        setCustom("cues", cue, { pin: "5678" }),
        { op: "delete", table: "cues", id: gone },
        make(gone, "4321"), // Undo
      ]),
    );
    ok(await stub.mutate(ctx(), [setCustom("cues", cue, { pin: "9999" })]));
    const text = JSON.stringify(await stub.history({ table: "cues" }));
    expect(text).not.toContain("1234");
    expect(text).not.toContain("4321");
    // Written after the flag went: logged as usual.
    expect(text.match(/5678/g)).toHaveLength(2);
  });
});

describe("custom tables: import twice", () => {
  it("a show with custom-table rows counts as having data (409 without append)", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "import-twice");
    const send = (q = "") => {
      const form = new FormData();
      form.append("files", new File([networkCsv], "Network-Grid view.csv", { type: "text/csv" }));
      return api(`/api/shows/${show.id}/import/airtable${q}`, {
        method: "POST",
        body: form,
        cookie: admin,
        headers: { Origin: ORIGIN },
      });
    };
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(409);
    expect((await send("?append=1")).status).toBe(200);
  });

  it("unreadable values of a chosen type are left empty with a warning", async () => {
    const admin = await loginAdmin();
    const show = await createShow(admin, "import-unreadable");
    const form = new FormData();
    form.append(
      "files",
      new File(['Name,Length,Tags\nA,4.5m,"x, y"\nB,soon,z\n'], "Gear-Grid view.csv", {
        type: "text/csv",
      }),
    );
    form.append(
      "mapping",
      JSON.stringify({
        tables: [
          { file: "Gear-Grid view.csv", types: { Length: "measurement", Tags: "multiselect" } },
        ],
      }),
    );
    const res = await api(`/api/shows/${show.id}/import/airtable`, {
      method: "POST",
      body: form,
      cookie: admin,
      headers: { Origin: ORIGIN },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as ImportResponse;
    expect(body.warnings).toContain(
      "Gear: Length: 1 value couldn't be read as measurement; left empty",
    );
    const snap = await snapshot(env.SHOW.get(env.SHOW.idFromName(show.id)));
    expect(snap.tables.custom_rows.map((r) => r.custom)).toEqual([
      { name: "A", length: 4.5, tags: ["x", "y"] },
      { name: "B", tags: ["z"] },
    ]);
  });
});

describe("lookup fields", () => {
  it("store options only, refuse values, and views filter them by what they show", async () => {
    const stub = await freshShow();
    const [mood, look, v, note] = [newId(), newId(), newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        field("cues", "mood", "select", { choices: [{ value: "Calm" }, { value: "Storm" }] }, mood),
        field("notes", "cue_mood", "lookup", { link: "cues", field: "custom.mood", junk: 1 }, look),
        field("notes", "cue_content", "lookup", { link: "cues", field: "content" }),
        { op: "create", table: "notes", id: note, fields: { body: "x" } },
      ]),
    );
    let snap = await snapshot(stub);
    expect(snap.tables.custom_fields.find((f) => f.id === look)?.options).toEqual({
      link: "cues",
      field: "custom.mood",
    });
    // Needs both names; never stored.
    fail(await stub.mutate(ctx(), [field("notes", "half", "lookup", { link: "cues" })]));
    expect(
      fail(
        await stub.mutate(ctx(), [
          { op: "update", table: "notes", id: note, fields: { custom: { cue_mood: ["Calm"] } } },
        ]),
      ).error,
    ).toMatch(/lookup field/);

    // A lookup of a select filters like choices; of a link like links (an operator that
    // doesn't apply is dropped, as for any custom field).
    ok(
      await stub.mutate(ctx(), [
        {
          op: "create",
          table: "views",
          id: v,
          fields: {
            table: "notes",
            name: "Calm",
            config: viewConfig({
              filters: [
                { key: "custom.cue_mood", op: "contains", value: "C" },
                { key: "custom.cue_mood", op: "anyOf", value: ["Calm"] },
                { key: "custom.cue_content", op: "anyOf", value: [newId()] },
              ],
              group: { key: "custom.cue_mood" },
            }),
          },
        },
      ]),
    );
    snap = await snapshot(stub);
    expect(snap.tables.views.find((x) => x.id === v)?.config).toMatchObject({
      filters: [
        { key: "custom.cue_mood", op: "anyOf" },
        { key: "custom.cue_content", op: "anyOf" },
      ],
      group: { key: "custom.cue_mood" },
    });

    // The looked-up field becomes text on the cues: the notes view drops what no longer fits.
    ok(
      await stub.mutate(ctx(), [
        { op: "update", table: "custom_fields", id: mood, fields: { type: "text", options: {} } },
      ]),
    );
    snap = await snapshot(stub);
    expect(snap.tables.views.find((x) => x.id === v)?.config).toMatchObject({
      filters: [{ key: "custom.cue_content", op: "anyOf" }],
      group: { key: null },
    });
  });

  it("a deleted link or field leaves the lookup in place (a #NAME value on the client)", async () => {
    const stub = await freshShow();
    const [venue, look] = [newId(), newId()];
    ok(
      await stub.mutate(ctx(), [
        field("cues", "venue", "link", { target: "persons" }, venue),
        field("cues", "venue_role", "lookup", { link: "custom.venue", field: "role" }, look),
      ]),
    );
    ok(await stub.mutate(ctx(), [{ op: "delete", table: "custom_fields", id: venue }]));
    const snap = await snapshot(stub);
    expect(snap.tables.custom_fields.map((f) => f.id)).toEqual([look]);
  });
});
