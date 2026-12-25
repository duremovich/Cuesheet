import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Column, Group, SortSpec } from "../../components/grid/types";
import { render } from "../../test/dom";
import { Gallery } from "./Gallery";

interface R {
  id: string;
  name: string;
  length: number | null;
}
const row = (id: string, length: number | null): R => ({ id, name: id.toUpperCase(), length });
const name: Column<R> = { key: "name", title: "Name", type: "text", getValue: (r) => r.name };
const length: Column<R> = {
  key: "length",
  title: "Length",
  type: "number",
  getValue: (r) => r.length,
};

function cards(groups: Group<R>[], sort?: SortSpec[]) {
  const { container } = render(
    <Gallery<R>
      aria-label="Content (gallery)"
      groups={groups}
      sort={sort}
      // "length" is hidden in the view, which can still sort by it.
      columns={[name]}
      sortColumns={[name, length]}
      rowId={(r) => r.id}
      titleKey="name"
      title={(r) => r.name}
      image={() => undefined}
      showId="s"
    />,
  );
  return [...container.querySelectorAll("[data-card-id]")].map((e) =>
    e.getAttribute("data-card-id"),
  );
}

describe("Gallery", () => {
  // jsdom has no layout: give the scroll box a height so the virtualizer renders the cards.
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(5000);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const groups: Group<R>[] = [
    { id: "g1", title: "One", rows: [row("a", 3), row("b", 1), row("c", null)] },
    { id: "g2", title: "Two", rows: [row("d", 2), row("e", 0)] },
  ];
  it("keeps show order without a sort", () => {
    expect(cards(groups)).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("applies the view's live sort within each group", () => {
    expect(cards(groups, [{ key: "length", dir: "asc" }])).toEqual(["b", "a", "c", "e", "d"]);
  });
});
