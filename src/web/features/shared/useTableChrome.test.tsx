import { act, useLayoutEffect } from "react";
import { createMemoryRouter, RouterProvider, useSearchParams } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DataGridHandle } from "../../components/grid/types";
import { render } from "../../test/dom";
import { useTableChrome } from "./useTableChrome";

vi.mock("../show/workspace", () => ({ useWorkspace: () => ({ toast: vi.fn(), showId: "s" }) }));
vi.mock("../../lib/show-store", () => ({
  useShowStoreInstance: () => ({ subscribe: () => () => undefined }),
}));

const focusRow = vi.fn();
let chrome: ReturnType<typeof useTableChrome>;
/** Called as each URL row lands, before the hook's own effects see it. */
let onLanded: (row: string | null) => void = () => undefined;

function Tab() {
  chrome = useTableChrome({ tab: "cues", columns: [], ready: true, hasRow: () => true });
  chrome.grid.current = { focusRow } as unknown as DataGridHandle;
  const row = useSearchParams()[0].get("cue");
  useLayoutEffect(() => onLanded(row), [row]);
  return null;
}

describe("useTableChrome: the row in the URL", () => {
  beforeEach(() => {
    focusRow.mockClear();
    onLanded = () => undefined;
  });
  const open = () => {
    const router = createMemoryRouter([{ path: "/", element: <Tab /> }], {
      initialEntries: ["/?cue=a"],
    });
    render(<RouterProvider router={router} />);
    focusRow.mockClear();
    return router;
  };

  it("doesn't jump back when an earlier write lands after you moved on (quick ↓↓)", async () => {
    const router = open();
    onLanded = (row) => {
      if (row === "b") chrome.onActiveRowChange("c");
    };
    await act(async () => chrome.onActiveRowChange("b"));
    expect(router.state.location.search).toBe("?cue=c");
    expect(focusRow).not.toHaveBeenCalled();

    // Once settled, a link to that row is a jump again.
    await act(async () => router.navigate("/?cue=b"));
    expect(focusRow).toHaveBeenCalledWith("b");
  });

  it("focuses a row someone else put in the URL", async () => {
    const router = open();
    await act(async () => router.navigate("/?cue=d"));
    expect(focusRow).toHaveBeenCalledWith("d");
  });
});
