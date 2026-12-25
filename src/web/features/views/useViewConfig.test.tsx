// Saving views: a failed "Save view" keeps the draft, personal views each save on their own.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../shared/ids";
import type { Column } from "../../components/grid/types";
import { ApiError } from "../../lib/api";
import { cleanup, wait } from "../../test/dom";
import { fakeShow } from "../../test/show";
import { resetDraftCache } from "./drafts";
import { useViewConfig, type ViewActions, type ViewSetup } from "./useViewConfig";

const COLUMNS: Column<string>[] = [
  { key: "number", title: "#", type: "text", getValue: (v) => v },
  { key: "description", title: "Description", type: "text", getValue: (v) => v },
];
const SETUP = {
  table: "cues",
  columns: COLUMNS,
  rows: [],
  rowId: (v: string) => v,
} as unknown as ViewSetup<string>;

let show: ReturnType<typeof fakeShow>;
let actions: ViewActions;
function Tab() {
  const { toolbar } = useViewConfig(SETUP);
  actions = findActions(toolbar) as ViewActions;
  return <>{toolbar}</>;
}
/** The toolbar's `actions` prop, wherever ViewBar sits in the element. */
function findActions(node: unknown): ViewActions | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findActions(n);
      if (hit) return hit;
    }
    return null;
  }
  const props = (node as { props?: { actions?: ViewActions; children?: unknown } } | null)?.props;
  return props ? (props.actions ?? findActions(props.children)) : null;
}

const height = (rowHeight: "tall" | "compact") =>
  act(() => actions.update((c) => ({ ...c, rowHeight })));
const has = (testId: string) => !!document.querySelector(`[data-testid="${testId}"]`);
const saved = (id: string) =>
  (show.data.tables.views.get(id)?.config as { rowHeight?: string } | undefined)?.rowHeight;
const view = (id: string, fields: Record<string, unknown>) =>
  show.apply([
    { op: "create", table: "views", id, fields: { table: "cues", config: {}, ...fields } },
  ]);
/** A held request, and its release. */
const hold = () => {
  let release = () => {};
  show.gate = new Promise<void>((r) => {
    release = r;
  });
  return () => release();
};

beforeEach(() => {
  localStorage.clear();
  resetDraftCache();
  show = fakeShow();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Save view on a shared view", () => {
  let id: string;
  beforeEach(async () => {
    id = newId();
    view(id, { name: "All cues", owner_user_id: null, is_default: true });
    await show.open(<Tab />);
    height("tall");
    expect(has("view-dirty")).toBe(true);
  });

  it("keeps the draft when the save fails, and saves it the next time", async () => {
    show.fail = new TypeError("Failed to fetch");
    act(() => actions.save());
    await wait(5);
    expect(show.reportError).toHaveBeenCalled();
    expect(has("view-dirty")).toBe(true);
    expect(Object.keys(localStorage).some((k) => k.startsWith("cuesheet.viewdraft."))).toBe(true);

    show.fail = null;
    act(() => actions.save());
    await wait(5);
    expect(saved(id)).toBe("tall");
    expect(has("view-dirty")).toBe(false);
    expect(Object.keys(localStorage).some((k) => k.startsWith("cuesheet.viewdraft."))).toBe(false);
  });

  it("still sees that someone else saved the view while ours was failing", async () => {
    const release = hold();
    show.fail = new TypeError("Failed to fetch");
    act(() => actions.save());
    await wait();
    await show.remote([
      { op: "update", table: "views", id, fields: { config: { rowHeight: "compact" } } },
    ]);
    release();
    await wait(5);
    expect(has("view-conflict")).toBe(true);
  });

  it("a change made while saving is a draft of what was saved, not a conflict", async () => {
    const release = hold();
    act(() => actions.save());
    await wait();
    expect(has("view-dirty")).toBe(false);
    height("compact");
    release();
    await wait(5);
    expect(saved(id)).toBe("tall");
    expect(has("view-dirty")).toBe(true);
    expect(has("view-conflict")).toBe(false);
    act(() => actions.discard());
    expect(has("view-dirty")).toBe(false);
  });

  it("duplicating keeps the draft when it fails, drops it when it works", async () => {
    show.fail = new TypeError("Failed to fetch");
    act(() => actions.duplicate("Copy", false));
    await wait(5);
    expect(has("view-dirty")).toBe(true);
    show.fail = null;
    act(() => actions.duplicate("Copy", false));
    await wait(5);
    act(() => actions.select(id));
    await wait();
    expect(has("view-dirty")).toBe(false);
  });
});

describe("personal views", () => {
  it("saves both of two views changed in quick succession", async () => {
    const [a, b] = [newId(), newId()];
    view(a, { name: "A", owner_user_id: "u" });
    view(b, { name: "B", owner_user_id: "u" });
    await show.open(<Tab />, `/?view=${a}`);
    height("tall");
    act(() => actions.select(b));
    height("compact");
    await wait(500);
    expect([saved(a), saved(b)]).toEqual(["tall", "compact"]);
  });

  it("saves the changed view, not the one on screen, when the show is left at once", async () => {
    const [a, b] = [newId(), newId()];
    view(a, { name: "A", owner_user_id: "u" });
    view(b, { name: "B", owner_user_id: "u" });
    const r = await show.open(<Tab />, `/?view=${a}`);
    height("tall");
    act(() => actions.select(b));
    r.unmount();
    await wait(5);
    expect(saved(a)).toBe("tall");
  });

  const stored = () => Object.keys(localStorage).some((k) => k.startsWith("cuesheet.viewdraft."));
  /** The page goes away with the save cut off, and is loaded again. */
  const reloadCutOff = async (a: string, meanwhile?: () => void) => {
    const r = await show.open(<Tab />, `/?view=${a}`);
    height("tall");
    show.fail = new TypeError("Failed to fetch");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await wait(5);
    expect(saved(a)).toBeUndefined();
    r.unmount();
    await wait(5);
    resetDraftCache(); // a new page: only localStorage is left
    show.fail = null;
    meanwhile?.();
    await show.open(<Tab />, `/?view=${a}`);
    await wait(5);
  };

  it("a save cut off by leaving the page is sent again by the next load", async () => {
    const a = newId();
    view(a, { name: "A", owner_user_id: "u" });
    await reloadCutOff(a);
    expect(saved(a)).toBe("tall");
    expect(stored()).toBe(false);
  });

  it("sent again, it keeps what was saved from elsewhere meanwhile", async () => {
    const a = newId();
    view(a, { name: "A", owner_user_id: "u" });
    await reloadCutOff(a, () =>
      show.apply([{ op: "update", table: "views", id: a, fields: { config: { frozenCount: 1 } } }]),
    );
    expect(show.data.tables.views.get(a)?.config).toMatchObject({
      rowHeight: "tall",
      frozenCount: 1,
    });
  });

  it("a refused save goes back to what's saved and isn't sent again", async () => {
    const a = newId();
    view(a, { name: "A", owner_user_id: "u" });
    await show.open(<Tab />, `/?view=${a}`);
    show.fail = new ApiError(400, "no");
    height("tall");
    await wait(500);
    expect(show.reportError).toHaveBeenCalledTimes(1);
    expect(stored()).toBe(false);
    expect(show.sent).toHaveLength(1);
  });
});
