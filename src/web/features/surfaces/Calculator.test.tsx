// The calculator's text fields: Escape writes nothing, and a field you only passed through
// never writes back over someone else's change.
import { act, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { press, render, setInputValue } from "../../test/dom";

const h = vi.hoisted(() => ({
  surface: {} as Record<string, unknown>,
  writes: [] as unknown[],
  redraw: () => {},
}));
vi.mock("../show/workspace", () => ({
  useWorkspace: () => ({ canEdit: true, userId: "u", reportError: () => {} }),
}));
vi.mock("../../lib/show-store", () => ({
  useShowStoreInstance: () => ({
    mutate: async (ops: { fields: Record<string, unknown> }[]) => {
      h.writes.push(ops[0]?.fields);
      h.surface = { ...h.surface, ...ops[0]?.fields };
      h.redraw();
    },
  }),
  useShowStore: (select: (s: unknown) => unknown) =>
    select({ tables: { surfaces: new Map([["s", h.surface]]) } }),
}));

import { SurfaceCalculator } from "./Calculator";

function Calc() {
  const [, set] = useState({});
  h.redraw = () => set({});
  return <SurfaceCalculator surfaceId="s" unit="m" />;
}
const input = (id: string) =>
  document.querySelector(`[data-testid="calc-${id}"]`) as HTMLInputElement;

beforeEach(() => {
  h.surface = { id: "s", width: 4, height: 2, pixel_width: 1000, pixel_height: 500 };
  h.writes = [];
  render(<Calc />);
});

it("Escape reverts the field and writes nothing; Enter still commits", () => {
  act(() => input("width").focus());
  setInputValue(input("width"), "9");
  press("Escape");
  expect(h.writes).toEqual([]);
  expect(input("width").value).toBe("4.00 m");
  act(() => input("width").focus());
  setInputValue(input("width"), "5");
  press("Enter");
  expect(h.writes).toEqual([{ width: 5 }]);
});

it("leaving an untouched field doesn't undo a change someone else made meanwhile", () => {
  act(() => input("height").focus());
  act(() => {
    h.surface = { ...h.surface, height: 3 };
    h.redraw();
  });
  act(() => input("height").blur());
  expect(h.writes).toEqual([]);
  expect(input("height").value).toBe("3.00 m");
});
