// Table tabs over a real store: how they print (a view's live sort, dividers, an open row on
// a share link), what a new note gets, how surfaces are deleted, the cue panel's thumbnails.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../shared/ids";
import type { Op } from "../../../shared/ops";
import { defaultViewConfig } from "../../../shared/views";
import { cleanup, click, pointerDown, press, wait } from "../../test/dom";
import { fakeShow } from "../../test/show";
import { CueGrid } from "../cues/CueGrid";
import { NotesGrid } from "../notes/NotesGrid";
import { PeopleGrid } from "../people/PeopleGrid";
import { PrintModeContext } from "../print/PrintShell";
import { ShareContext, type ShareMode } from "../share/context";
import { SurfaceGrid } from "../surfaces/SurfaceGrid";
import { CueContentCards } from "./CueContentCards";

vi.mock("../script/source", () => {
  const snap = { scripts: new Map(), versions: new Map(), anchors: new Map() };
  return {
    useScriptSnapshot: () => snap,
    useScriptVersions: () => ({ script: null, versions: [], currentId: null }),
  };
});

let show: ReturnType<typeof fakeShow>;
beforeEach(() => {
  localStorage.clear();
  show = fakeShow();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const $ = (selector: string) => document.querySelector(selector) as HTMLElement;
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];

/** A shared view of `table` with a live sort. */
function sortedView(table: "cues" | "persons", key: string, dir: "asc" | "desc"): string {
  const id = newId();
  const config = { ...defaultViewConfig(table), sorts: [{ key, dir }], sortMode: "live" };
  show.apply([
    {
      op: "create",
      table: "views",
      id,
      fields: { table, name: "Sorted", is_default: true, config },
    },
  ] as Op[]);
  return id;
}

const cue = (scene: string, number: string | null, fields: object = {}): Op => ({
  op: "create",
  table: "cues",
  id: newId(),
  fields: { scene_id: scene, number, ...fields },
});
const scene = (id: string, number: string): Op => ({
  op: "create",
  table: "scenes",
  id,
  fields: { number, name: `Scene ${number}` },
});

describe("printing a view", () => {
  it("cues: the live sort applies within each scene; dividers aren't counted", async () => {
    const [a, b] = [newId(), newId()];
    show.apply([
      scene(a, "1"),
      scene(b, "2"),
      cue(a, "3"),
      cue(a, "1"),
      cue(a, null, { is_section: true, description: "PRESHOW" }),
      cue(b, "10"),
      cue(b, "2"),
    ]);
    const view = sortedView("cues", "number", "asc");
    await show.open(
      <PrintModeContext value={true}>
        <CueGrid />
      </PrintModeContext>,
      `/?view=${view}`,
    );
    const groups = $$('[data-testid="print-group"]').map((g) =>
      [...g.querySelectorAll('[data-testid="print-row"]')].map(
        (r) => r.querySelector("td")?.textContent,
      ),
    );
    expect(groups).toEqual([
      ["1", "3"],
      ["2", "10"],
    ]);
    expect($('[data-testid="print-view"]').textContent).toContain("4 cues");
    expect($('[data-testid="print-group"] thead').textContent).toContain("(2)");
  });

  it("other tables: the live sort applies", async () => {
    show.apply(
      ["Bo", "Cy", "Al"].map((name) => ({
        op: "create",
        table: "persons",
        id: newId(),
        fields: { name },
      })),
    );
    const view = sortedView("persons", "name", "desc");
    await show.open(
      <PrintModeContext value={true}>
        <PeopleGrid />
      </PrintModeContext>,
      `/?view=${view}`,
    );
    expect($$('[data-testid="print-row"] td:first-child').map((c) => c.textContent)).toEqual([
      "Cy",
      "Bo",
      "Al",
    ]);
  });

  it("an open row on a live share follows edits, and closes when the row goes", async () => {
    const id = newId();
    show.apply([{ op: "create", table: "persons", id, fields: { name: "Al", role: "LD" } }]);
    const share: ShareMode = { token: "t", kind: "view", label: null, options: {} };
    await show.open(
      <ShareContext value={share}>
        <PrintModeContext value={true}>
          <PeopleGrid />
        </PrintModeContext>
      </ShareContext>,
    );
    click($('[data-testid="share-open-row"]'));
    const details = () => $('[data-testid="share-row-details"]');
    expect(details().textContent).toContain("LD");
    await show.remote([{ op: "update", table: "persons", id, fields: { role: "Designer" } }]);
    expect(details().textContent).toContain("Designer");
    await show.remote([{ op: "delete", table: "persons", id }]);
    expect(details()).toBeNull();
  });
});

it("a note added in the Notes grid gets the show's current session", async () => {
  await show.open(<NotesGrid />);
  act(() => show.store.setShow({ name: "S", currentSession: "Tech 3" }));
  click($$("button").find((b) => b.textContent === "+ Add note") as HTMLElement);
  await wait(5);
  expect([...show.data.tables.notes.values()].map((n) => n.session)).toEqual(["Tech 3"]);
});

it("deleting a surface asks in the grid's strip, naming what happens to its regions", async () => {
  const native = vi.fn(() => true);
  vi.stubGlobal("confirm", native);
  const [wall, region] = [newId(), newId()];
  show.apply([
    { op: "create", table: "surfaces", id: wall, fields: { name: "C WALL" } },
    { op: "create", table: "surfaces", id: region, fields: { name: "DOOR", parent_id: wall } },
  ]);
  await show.open(<SurfaceGrid />);
  pointerDown($(`[data-row-id="${wall}"] [data-testid="row-number"]`));
  click($(`[data-row-id="${wall}"] [data-testid="row-number"]`));
  press("Delete");
  const strip = $('[role="alertdialog"]');
  expect(strip.textContent).toContain(
    "Delete surface C WALL? 1 region becomes a top-level surface.",
  );
  expect(show.data.tables.surfaces.size).toBe(2);
  click(
    [...strip.querySelectorAll("button")].find(
      (b) => b.textContent === "Delete surface",
    ) as Element,
  );
  await wait(5);
  expect([...show.data.tables.surfaces.keys()]).toEqual([region]);
  expect(native).not.toHaveBeenCalled();
});

it("the cue panel's content card shows the thumbnail the content has now", async () => {
  const [q, content, one, two] = [newId(), newId(), newId(), newId()];
  const image = (id: string, position: number): Op => ({
    op: "create",
    table: "attachments",
    id,
    fields: {
      table: "content",
      record_id: content,
      field: "attachments",
      filename: `${position}.png`,
      content_type: "image/png",
      size: 1,
      width: 10,
      height: 10,
      position,
    },
  });
  show.apply([
    { op: "create", table: "cues", id: q, fields: {} },
    { op: "create", table: "content", id: content, fields: { name: "VAMP" } },
    { op: "link", table: "cues", id: q, field: "content", targetId: content },
    image(one, 1),
    image(two, 2),
  ]);
  await show.open(<CueContentCards cueId={q} />);
  const src = () => $('[data-testid="content-card"] img').getAttribute("src");
  expect(src()).toContain(`${one}/thumb`);
  // One that won't load falls back to the original, for that file only.
  act(() => {
    $('[data-testid="content-card"] img').dispatchEvent(new Event("error"));
  });
  expect(src()).toMatch(new RegExp(`${one}$`));
  await show.remote([{ op: "delete", table: "attachments", id: one }]);
  expect(src()).toContain(`${two}/thumb`);
});
