// The table tabs on a real store (cues, and people for the generic TableGrid): edits of several cells are one batch, a refused one rolls
// back and is reported, and undoing a scene change restores the calling order.
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { newId } from "../../../shared/ids";
import type { MutateRequest, Op } from "../../../shared/ops";
import { type CueRow, TABLE_NAMES } from "../../../shared/tables";
import { applyResolved, emptyData, resolveLocal } from "../../lib/show-state";
import { type ShowStoreImpl, ShowStoreProvider, useShowStoreInstance } from "../../lib/show-store";
import { cleanup, click, clipboardEvent, pointerDown, press, render, wait } from "../../test/dom";
import { WorkspaceContext } from "../show/workspace";

const server = vi.hoisted(() => ({
  mutate: null as unknown as (req: unknown) => unknown,
}));
vi.mock("../../lib/api", async (original) => {
  const real = await original<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      ...real.api,
      snapshot: async () => ({
        version: 0,
        tables: Object.fromEntries(TABLE_NAMES.map((t) => [t, []])),
        joins: {},
        fieldOptions: {},
        meta: emptyData().meta,
      }),
      mutate: async (_showId: string, req: unknown) => server.mutate(req),
    },
  };
});
vi.mock("../../lib/useShowSocket", () => ({
  useShowSocket: () => ({ status: "connected", people: 1, clients: 1 }),
}));
vi.mock("../script/source", () => {
  const snap = { scripts: new Map(), versions: new Map(), anchors: new Map() };
  return {
    useScriptSnapshot: () => snap,
    useScriptVersions: () => ({ script: null, versions: [], currentId: null }),
  };
});

import { CueGrid } from "../cues/CueGrid";
import { PeopleGrid } from "../people/PeopleGrid";

const sent: Op[][] = [];
let refuse = false;
let store: ShowStoreImpl;
const toast = vi.fn();
const reportError = vi.fn();
const names = new Map<string, string>();

function Probe() {
  store = useShowStoreInstance() as ShowStoreImpl;
  return null;
}

/** Opens a tab in the show workspace. */
function open(Tab: () => ReactNode) {
  cleanup();
  render(
    <MemoryRouter>
      <WorkspaceContext.Provider
        value={{
          showId: "show",
          showName: "Show",
          role: "editor",
          userId: "u",
          canEdit: true,
          canComment: true,
          memberNames: new Map(),
          toast,
          reportError,
          sortCuesNow: async () => true,
          openImport: () => {},
        }}
      >
        <ShowStoreProvider showId="show" userId="u">
          <Probe />
          <Tab />
        </ShowStoreProvider>
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  let data = emptyData();
  server.mutate = (req) => {
    const { ops } = req as MutateRequest;
    if (refuse) throw new Error("refused");
    sent.push(ops as Op[]);
    const prevVersion = data.version;
    const resolved = resolveLocal(data, ops, { userId: "s", now: 1 });
    data = { ...applyResolved(data, resolved), version: prevVersion + 1 };
    return { prevVersion, version: data.version, ops: resolved };
  };
  names.clear();
  const id = (name: string) => {
    const x = newId();
    names.set(x, name);
    return x;
  };
  const [A, B] = [id("A"), id("B")];
  refuse = false;
  toast.mockClear();
  reportError.mockClear();
  open(CueGrid);
  await wait();
  await act(() =>
    store.mutate([
      { op: "create", table: "scenes", id: A, fields: { number: "1", name: "A" } },
      { op: "create", table: "scenes", id: B, fields: { number: "2", name: "B" } },
      ...["a1", "a2", "a3", "b1"].map(
        (n): Op => ({
          op: "create",
          table: "cues",
          id: id(n),
          fields: { description: n, scene_id: n.startsWith("a") ? A : B },
        }),
      ),
    ]),
  );
  sent.length = 0;
});

const cues = () => store.order.cues.map((id) => store.tables.cues.get(id) as CueRow);
/** "a1:A a2:- ...": the cues in show order with their scenes. */
const show = () =>
  cues()
    .map((c) => `${names.get(c.id)}:${names.get(c.scene_id ?? "") ?? "-"}`)
    .join(" ");
const cell = (name: string, key: string) => {
  const id = [...names].find(([, n]) => n === name)?.[0];
  const el = document.querySelector(`[data-row-id="${id}"] [data-col="${key}"]`);
  if (!el) throw new Error(`no cell ${name}:${key}`);
  return el;
};
const START = "a1:A a2:A a3:A b1:B";

it("clearing two cues' scenes is one batch; undo puts them back in their places", async () => {
  expect(show()).toBe(START);
  pointerDown(cell("a2", "scene"));
  press("ArrowDown", { shift: true });
  press("Delete");
  await wait();
  expect(show()).toBe("a2:- a3:- a1:A b1:B");
  expect(sent).toHaveLength(1);
  press("z", { mod: true });
  await wait();
  expect(show()).toBe(START);
  expect(sent).toHaveLength(2);
});

it("undo of a bulk Move to scene restores the order", async () => {
  act(() => {
    cell("a2", "description").dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((m) =>
    m.textContent?.startsWith("Move to scene"),
  );
  click(item as Element);
  // No scene picked: Unassigned.
  const apply = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Apply to"),
  );
  click(apply as Element);
  await wait();
  expect(show()).toBe("a2:- a1:A a3:A b1:B");
  act(() => toast.mock.lastCall?.[2].action.run());
  await wait();
  expect(show()).toBe(START);
});

it("a paste is one batch; a refused one rolls back every cell and is reported", async () => {
  const paste = (text: string) => {
    pointerDown(cell("a1", "description"));
    const { event } = clipboardEvent("paste", { "text/plain": text });
    act(() => {
      cell("a1", "description").dispatchEvent(event);
    });
  };
  const descriptions = () => cues().map((c) => c.description);
  paste("one\ntwo\nthree");
  await wait();
  expect(sent).toHaveLength(1);
  expect(descriptions()).toEqual(["one", "two", "three", "b1"]);
  refuse = true;
  paste("x\ny\nz");
  await wait();
  expect(descriptions()).toEqual(["one", "two", "three", "b1"]);
  expect(reportError).toHaveBeenCalledTimes(1);
});

it("the other tabs: a paste is one batch, and undo reaches a row its edit filtered out", async () => {
  open(PeopleGrid);
  await wait();
  const [p1, p2] = [newId(), newId()];
  names.set(p1, "p1").set(p2, "p2");
  await act(() =>
    store.mutate([
      { op: "create", table: "persons", id: p1, fields: { name: "Pat One" } },
      { op: "create", table: "persons", id: p2, fields: { name: "Pat Two" } },
      {
        op: "create",
        table: "views",
        id: newId(),
        fields: {
          table: "persons",
          name: "Pats",
          is_default: true,
          config: { filters: [{ key: "name", op: "contains", value: "Pat" }] },
        },
      },
    ]),
  );
  sent.length = 0;
  const people = () => [p1, p2].map((id) => store.tables.persons.get(id)?.name);
  pointerDown(cell("p1", "name"));
  const { event } = clipboardEvent("paste", { "text/plain": "Sam\nPat Three" });
  act(() => {
    cell("p1", "name").dispatchEvent(event);
  });
  await wait();
  expect(sent).toHaveLength(1);
  expect(people()).toEqual(["Sam", "Pat Three"]);
  pointerDown(cell("p2", "name"));
  await wait();
  expect(() => cell("p1", "name")).toThrow();
  press("z", { mod: true });
  await wait();
  expect(sent).toHaveLength(2);
  expect(people()).toEqual(["Pat One", "Pat Two"]);
  expect(cell("p1", "name").textContent).toBe("Pat One");
});
