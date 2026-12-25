// The calculator's text fields: Escape writes nothing, and a field you only passed through
// never writes back over someone else's change.
import { act, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { click, press, render, setInputValue } from "../../test/dom";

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

it("a refused PPI doesn't become the locked one", () => {
  click(document.querySelector('[aria-label="Keep the PPI fixed"]') as HTMLElement);
  const type = (id: string, text: string) => {
    act(() => input(id).focus());
    setInputValue(input(id), text);
    press("Enter");
  };
  type("ppi", "9000000");
  expect(h.writes).toEqual([]);
  press("Escape");
  // Still the PPI the lock was put on at: twice the width, twice the pixels.
  type("width", "8");
  expect(h.writes).toEqual([{ width: 8, pixel_width: 2000 }]);
});

it("a comma that isn't a thousands separator is refused", () => {
  act(() => input("ppi").focus());
  setInputValue(input("ppi"), "1,5");
  press("Enter");
  expect(input("ppi").getAttribute("aria-invalid")).toBe("true");
  expect(h.writes).toEqual([]);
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
