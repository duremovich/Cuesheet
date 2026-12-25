// Importing into a show that has data needs the user's consent, also when the data arrived
// while the import preview was open.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyData } from "../lib/show-state";
import { click, render, wait } from "../test/dom";

const h = vi.hoisted(() => ({ state: null as unknown, refresh: vi.fn(async () => {}) }));
vi.mock("../lib/show-store", () => ({
  useShowStoreInstance: () => ({ clientId: "c", getState: () => h.state, refresh: h.refresh }),
}));
vi.mock("../lib/auth", () => ({
  useApiErrorHandler: () => (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { ApiError, api } from "../lib/api";
import { AirtableImport } from "./AirtableImport";

const RESULT = {
  created: { scenes: 0, cues: 0, content: 0, content_versions: 0, notes: 0, persons: 0 },
  warnings: [],
} as unknown as Awaited<ReturnType<typeof api.importAirtable>>;

const withCue = () => {
  const data = emptyData();
  data.tables.cues.set("q1", { id: "q1" } as never);
  data.order.cues = ["q1"];
  return data;
};

/** Choose a CSV that isn't a core table, so the preview opens. */
async function choose(container: HTMLElement) {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(["Name,Link\nA,https://a.com\n"], "Gear-Grid view.csv");
  file.text ??= async () => "Name,Link\nA,https://a.com\n"; // jsdom has no File.text
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(async () => {
    await wait();
    expect(container.querySelector('[data-testid="import-preview"]')).not.toBeNull();
  });
}
const importButton = (c: HTMLElement) =>
  [...c.querySelectorAll("button")].find((b) => b.textContent === "Import") as HTMLElement;

beforeEach(() => {
  h.state = emptyData();
});
afterEach(() => vi.restoreAllMocks());

describe("importing into a show with data", () => {
  it("data that arrives while the preview is open: asks before appending", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const send = vi.spyOn(api, "importAirtable").mockImplementation(async (_id, _files, opts) => {
      if (!opts?.append) throw new ApiError(409, "Show already has data");
      return RESULT;
    });
    const { container } = render(<AirtableImport showId="s" />);
    await choose(container);
    expect(confirm).not.toHaveBeenCalled();
    h.state = withCue(); // someone else's cue

    click(importButton(container));
    await wait();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toContain("This show already has 1 cue.");
    expect(send.mock.calls.map((c) => c[2]?.append)).toEqual([false]);
    // Declined: nothing imported, the preview is still there.
    expect(container.querySelector('[data-testid="import-result"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    confirm.mockReturnValue(true);
    click(importButton(container));
    await wait();
    expect(send.mock.calls.map((c) => c[2]?.append)).toEqual([false, false, true]);
    expect(container.querySelector('[data-testid="import-result"]')).not.toBeNull();
  });

  it("agreed when choosing the files: appends without asking again", async () => {
    h.state = withCue();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const send = vi.spyOn(api, "importAirtable").mockResolvedValue(RESULT);
    const { container } = render(<AirtableImport showId="s" />);
    await choose(container);
    click(importButton(container));
    await wait();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map((c) => c[2]?.append)).toEqual([true]);
  });
});
