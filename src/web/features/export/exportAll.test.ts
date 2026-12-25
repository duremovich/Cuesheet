import JSZip from "jszip";
import { expect, it } from "vitest";
import { newId } from "../../../shared/ids";
import type { Op } from "../../../shared/ops";
import { applyResolved, emptyData, resolveLocal, type ShowData } from "../../lib/show-state";
import { newCustomTableOps } from "../custom/model";
import { exportAllTables, exportZip } from "./exportAll";

function build(...batches: ((d: ShowData) => Op[])[]): ShowData {
  let d = emptyData();
  for (const ops of batches) {
    d = applyResolved(d, resolveLocal(d, ops(d), { userId: "u", now: 1 }));
  }
  return { ...d, version: 7 };
}
const table = (label: string) => (d: ShowData) => newCustomTableOps(d, label).ops;
const files = (d: ShowData) =>
  exportAllTables(d)
    .filter((t) => t.table.startsWith("custom:"))
    .map((t) => t.file);

const showWithSecrets = () => {
  const scene = newId();
  return build(
    () => [
      { op: "create", table: "scenes", id: scene, fields: { number: "101", name: "Open, wide" } },
      {
        op: "create",
        table: "custom_fields",
        id: newId(),
        fields: { table: "scenes", key: "mood", label: "Mood", type: "text", options: {} },
      },
      {
        op: "create",
        table: "custom_fields",
        id: newId(),
        fields: {
          table: "scenes",
          key: "wifi",
          label: "Wifi",
          type: "text",
          options: { sensitive: true },
        },
      },
    ],
    () => [
      {
        op: "update",
        table: "scenes",
        id: scene,
        fields: { custom: { mood: "calm", wifi: "hunter2" } },
      },
      { op: "create", table: "cues", id: newId(), fields: { number: "1", scene_id: scene } },
    ],
    table("Gear"),
  );
};

const unzip = async (d: ShowData, opts?: { includeSensitive?: boolean }) =>
  JSZip.loadAsync(await (await exportZip(d, "Hot", opts)).arrayBuffer());

it("the zip has a CSV per table and a manifest that describes them", async () => {
  const zip = await unzip(showWithSecrets());
  const names = [
    "Scenes.csv",
    "Cues.csv",
    "Content.csv",
    "Content versions.csv",
    "Surfaces.csv",
    "Notes.csv",
    "People.csv",
    "Shot lists.csv",
    "Shots.csv",
    "Gear.csv",
  ];
  expect(Object.keys(zip.files).sort()).toEqual([...names, "manifest.json"].sort());
  const manifest = JSON.parse((await zip.file("manifest.json")?.async("string")) ?? "");
  expect(manifest).toMatchObject({ show: "Hot", version: 7, includesSensitive: false });
  expect(manifest.tables.map((t: { file: string }) => t.file)).toEqual(names);
  expect(manifest.tables[0]).toMatchObject({ table: "scenes", label: "Scenes", rows: 1 });
  expect(manifest.tables[0].columns).toContain("Mood");

  const scenes = (await zip.file("Scenes.csv")?.async("string")) ?? "";
  expect(scenes.startsWith("\uFEFFid,")).toBe(true);
  expect(scenes).toContain('"Open, wide"');
  expect(scenes).toContain("calm");
  // References read as names.
  expect(await zip.file("Cues.csv")?.async("string")).toMatch(/101/);
});

it("sensitive fields are left out unless asked for", async () => {
  const d = showWithSecrets();
  const read = async (opts?: { includeSensitive?: boolean }) => {
    const zip = await unzip(d, opts);
    return Promise.all(Object.values(zip.files).map((f) => f.async("string"))).then((t) =>
      t.join("\n"),
    );
  };
  const plain = await read();
  expect(plain).not.toContain("hunter2");
  expect(plain).not.toContain("Wifi");
  expect(await read({ includeSensitive: true })).toContain("hunter2");
});

it("file names are unique, also for tables with the same (very long) name", () => {
  expect(files(build(table("Gear"), table("Gear"), table("Cues")))).toEqual([
    "Gear.csv",
    "Gear 2.csv",
    "Cues 2.csv",
  ]);
  const long = "Long name ".repeat(14); // 140 characters
  const got = files(build(table(long), table(long), table(long)));
  expect(new Set(got).size).toBe(3);
  expect(got[1]).toMatch(/ 2\.csv$/);
  expect(got[2]).toMatch(/ 3\.csv$/);
  for (const f of got) expect(f.length).toBeLessThanOrEqual(124);
});
