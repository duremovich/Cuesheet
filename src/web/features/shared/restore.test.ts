import { describe, expect, it, vi } from "vitest";
import { newId } from "../../../shared/ids";
import type { AnyOp, AnyResolvedOp, Op } from "../../../shared/ops";
import type { TableName } from "../../../shared/tables";
import { applyResolved, emptyData, resolveLocal, type ShowData } from "../../lib/show-state";
import type { ShowStore } from "../../lib/show-store";
import { DELETE_UNDO_MS, deleteWithUndo } from "./deleteWithUndo";
import { MAX_OPS_PER_BATCH } from "./ops";
import { deleteRestoreOps } from "./restore";
import type { ToastOptions } from "./Toasts";

const create = (table: TableName, id: string, fields: Record<string, unknown>): Op => ({
  op: "create",
  table,
  id,
  fields,
});

/** A show on its own (the client's optimistic rules, which mirror the engine's). */
function show() {
  const s = {
    data: emptyData(),
    run(ops: AnyOp[]): AnyResolvedOp[] {
      const resolved = resolveLocal(s.data, ops, { userId: "u", now: 1 });
      s.data = applyResolved(s.data, resolved);
      return resolved;
    },
    undo(before: ShowData, resolved: AnyResolvedOp[]) {
      const live = (t: TableName, id: string) => (s.data.tables[t] as Map<string, object>).get(id);
      s.run(deleteRestoreOps(before, resolved, live));
    },
  };
  return s;
}

describe("undo of a delete after someone else edited the rows it touched", () => {
  const [ada, bob, cy, cue, s1, s2] = Array.from({ length: 6 }, () => newId()) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const seed = (multiple = true) => {
    const s = show();
    s.run([
      create("custom_fields", newId(), {
        table: "cues",
        key: "ops",
        label: "Operators",
        type: "link",
        options: { target: "persons", multiple },
      }),
      create("persons", ada, { name: "Ada" }),
      create("persons", bob, { name: "Bob" }),
      create("persons", cy, { name: "Cy" }),
      create("scenes", s1, { name: "One" }),
      create("scenes", s2, { name: "Two" }),
      create("cues", cue, {
        number: "1",
        scene_id: s1,
        custom: { ops: multiple ? [ada, bob] : [ada], gear: "old" },
      }),
    ]);
    return s;
  };
  const edit = (fields: Record<string, unknown>): Op => ({
    op: "update",
    table: "cues",
    id: cue,
    fields,
  });
  const custom = (s: ReturnType<typeof show>) => s.data.tables.cues.get(cue)?.custom;

  it("joins the restored id to the link list as it is now, and leaves other values", () => {
    const s = seed();
    const before = s.data;
    const resolved = s.run([{ op: "delete", table: "persons", id: ada }]);
    s.run([edit({ custom: { ops: [bob, cy], gear: "new" } })]);
    s.undo(before, resolved);
    expect(custom(s)).toEqual({ ops: [ada, bob, cy], gear: "new" });
  });

  it("puts ids deleted together back in their old order", () => {
    const s = seed();
    const before = s.data;
    const resolved = s.run([
      { op: "delete", table: "persons", id: ada },
      { op: "delete", table: "persons", id: bob },
    ]);
    s.undo(before, resolved);
    expect(custom(s)).toEqual({ ops: [ada, bob], gear: "old" });
  });

  it("doesn't take a single link back from the record that replaced it", () => {
    const s = seed(false);
    const before = s.data;
    const resolved = s.run([{ op: "delete", table: "persons", id: ada }]);
    s.run([edit({ custom: { ops: [cy] } })]);
    s.undo(before, resolved);
    expect(custom(s)).toEqual({ ops: [cy], gear: "old" });
  });

  it("puts a cleared scene back only while it's still cleared", () => {
    for (const moved of [false, true]) {
      const s = seed();
      const before = s.data;
      const resolved = s.run([{ op: "delete", table: "scenes", id: s1 }]);
      if (moved) s.run([edit({ scene_id: s2 })]);
      s.undo(before, resolved);
      expect(s.data.tables.scenes.has(s1)).toBe(true);
      expect(s.data.tables.cues.get(cue)?.scene_id).toBe(moved ? s2 : s1);
    }
  });
});

describe("deleteWithUndo", () => {
  it("offers Undo for the part of a very large delete that landed", async () => {
    const s = show();
    const ids = Array.from({ length: MAX_OPS_PER_BATCH + 2 }, () => newId());
    s.run(ids.map((id, i) => create("persons", id, { name: `P${i}` })));
    let calls = 0;
    const store = {
      getState: () => s.data,
      mutate: async (ops: AnyOp[]) => void s.run(ops),
      mutateResolved: async (ops: AnyOp[]) => {
        if (++calls === 2) throw new Error("offline");
        return s.run(ops);
      },
    } as unknown as ShowStore;
    const toast = vi.fn<(m: string, k?: string, o?: ToastOptions) => void>();
    const reportError = vi.fn();
    const ops = ids.map((id): Op => ({ op: "delete", table: "persons", id }));
    const noun = { one: "person", other: "people" };

    const done = await deleteWithUndo(store, { toast, reportError }, ops, ids.length, noun);
    expect(done).toBe(false);
    expect(reportError).toHaveBeenCalledWith(new Error("offline"), "delete the people");
    expect(s.data.tables.persons.size).toBe(2);
    const [message, , opts] = toast.mock.calls[0] ?? [];
    expect(message).toBe(`Deleted ${MAX_OPS_PER_BATCH} people.`);
    expect(opts?.duration).toBe(DELETE_UNDO_MS);
    opts?.action?.run();
    await vi.waitFor(() => expect(s.data.tables.persons.size).toBe(ids.length));
  });
});
