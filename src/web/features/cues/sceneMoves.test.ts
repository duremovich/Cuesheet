import { beforeEach, describe, expect, it } from "vitest";
import type { Op } from "../../../shared/ops";
import type { CueRow } from "../../../shared/tables";
import type { CellEdit } from "../../components/grid/types";
import { UNASSIGNED } from "../../lib/show-selectors";
import { applyResolved, emptyData, resolveLocal } from "../../lib/show-state";
import { cueEditOps } from "./columns";
import type { CueView } from "./cueViews";
import { CueOrder, type CuePlace, cueEditsOps } from "./sceneMoves";

let data = emptyData();
let places = new Map<string, CuePlace[]>();
const run = (ops: Op[]) => {
  data = applyResolved(data, resolveLocal(data, ops, { userId: "u", now: 1 }));
};
const cue = (id: string) => data.tables.cues.get(id) as CueRow;
const inScene = (g: string) =>
  data.order.cues.filter((id) => (cue(id).scene_id ?? UNASSIGNED) === g);
const order = () =>
  new CueOrder(
    data.order.cues,
    [UNASSIGNED, "A", "B"].map((id) => ({ id, rowIds: inScene(id) })),
  );
const edit = (edits: CellEdit[], undo = false) =>
  run(
    cueEditsOps(edits, {
      view: (id) => ({ id, cue: cue(id) }) as CueView,
      editOps: cueEditOps,
      order,
      places,
      undo,
    }),
  );
const scene = (rowId: string, id: string | null): CellEdit => ({
  rowId,
  key: "scene",
  value: id && { id, label: id },
});
const show = () => [inScene("A").join(" "), inScene("B").join(" ")];

beforeEach(() => {
  data = emptyData();
  places = new Map();
  run([
    { op: "create", table: "scenes", id: "A", fields: {} },
    { op: "create", table: "scenes", id: "B", fields: {} },
    ...["a1", "a2", "a3", "b1", "b2"].map(
      (id): Op => ({
        op: "create",
        table: "cues",
        id,
        fields: { scene_id: id.startsWith("a") ? "A" : "B" },
      }),
    ),
  ]);
});

describe("changing cues' scenes", () => {
  it("one batch gives the same order as the edits one after another", () => {
    const edits = [scene("a1", "B"), scene("a2", "B"), scene("b1", "A")];
    const start = data;
    for (const e of edits) edit([e]);
    const oneByOne = show();
    expect(oneByOne).toEqual(["a3 b1", "b2 a1 a2"]);
    data = start;
    edit(edits);
    expect(show()).toEqual(oneByOne);
  });

  it("undo puts each cue back in its place; redo and undo again too", () => {
    const start = data.order.cues;
    const edits = [scene("a1", null), scene("a2", null), scene("b1", null)];
    const undo = [scene("b1", "B"), scene("a2", "A"), scene("a1", "A")];
    for (let i = 0; i < 2; i++) {
      edit(edits);
      expect(inScene(UNASSIGNED)).toEqual(["a1", "a2", "b1"]);
      edit(undo, true);
      expect(data.order.cues).toEqual(start);
      expect(show()).toEqual(["a1 a2 a3", "b1 b2"]);
    }
  });

  it("undo uses the nearest neighbour still there", () => {
    edit([scene("a3", "B")]);
    run([{ op: "delete", table: "cues", id: "a2" }]);
    edit([scene("a3", "A")], true);
    expect(show()).toEqual(["a1 a3", "b1 b2"]);
    // Set by hand (not an undo), the scene still puts it at the end.
    edit([scene("a1", "B")]);
    edit([scene("a1", "A")]);
    expect(show()).toEqual(["a3 a1", "b1 b2"]);
  });
});
