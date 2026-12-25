// The hook's rebuild triggers: a formula reading a linked record follows that record's own
// links, which live in the show's joins.
import { act, useState } from "react";
import { expect, it, vi } from "vitest";
import type { CustomFieldRow } from "../../../shared/tables";
import { emptyData, type ShowData } from "../../lib/show-state";
import { render } from "../../test/dom";

const h = vi.hoisted(() => ({ state: {} as unknown, redraw: () => {} }));
vi.mock("../show/workspace", () => ({ useWorkspace: () => ({ showId: "s" }) }));
vi.mock("../../lib/show-store", () => ({
  useShowStoreInstance: () => STORE,
  useShowStore: (select: (s: unknown) => unknown) => select(h.state),
}));
const STORE = { getState: () => h.state };

import { useCustomColumns } from "./useCustomColumns";

const field = (key: string, type: string, options: object) =>
  ({ id: key, table: "notes", key, label: key, type, options, position: 0 }) as CustomFieldRow;
const note = { id: "n1", custom: { who: ["q1"] } };
const rows = [note];
const base: never[] = [];

function Cell() {
  const [, set] = useState({});
  h.redraw = () => set({});
  const { columns } = useCustomColumns<typeof note>({
    fieldTable: "notes",
    table: "notes",
    rowOf: (v) => v,
    editable: true,
    baseColumns: base,
    rows,
  });
  return <p>{String(columns.find((c) => c.key === "custom.count")?.getValue(note))}</p>;
}

it("a formula over a linked record's links follows a change of those links", () => {
  const d = emptyData();
  d.tables.notes.set("n1", note as never);
  d.tables.cues.set("q1", { id: "q1", number: "1", custom: {} } as never);
  d.tables.content.set("a", { id: "a", name: "A", custom: {} } as never);
  for (const f of [
    field("who", "link", { target: "cues" }),
    field("count", "formula", { formula: "COUNT(who.content)" }),
  ]) {
    d.tables.custom_fields.set(f.id, f);
  }
  h.state = d;
  const { container } = render(<Cell />);
  expect(container.textContent).toBe("0");
  // Linking content to the cue changes the joins only.
  const next: ShowData = { ...d, joins: { ...d.joins, cueContent: new Map([["q1", ["a"]]]) } };
  act(() => {
    h.state = next;
    h.redraw();
  });
  expect(container.textContent).toBe("1");
});
