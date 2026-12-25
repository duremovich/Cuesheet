// Resolving a large batch locally: the same result as one op at a time, `data` untouched,
// and each table copied once rather than once per op (a 1,000-op batch used to block the
// page for most of a second).
import { describe, expect, it, vi } from "vitest";
import type { AnyOp, AnyResolvedOp } from "../../shared/ops";
import { keysAfter } from "../../shared/order";
import type { AnyRow } from "../../shared/tables";
import { applyResolved, emptyData, resolveLocal, type ShowData } from "./show-state";

const ctx = { userId: "u", now: 5 };

function show(n: number): ShowData {
  const d = emptyData();
  const cues = new Map<string, AnyRow>();
  const notes = new Map<string, AnyRow>();
  const versions = new Map<string, AnyRow>();
  const base = { custom: {}, created_at: 1, created_by: "u", updated_at: 1, updated_by: "u" };
  const keys = keysAfter(null, n);
  for (let i = 0; i < n; i++) {
    const ref = { ref: [`q${i}`, `q${(i + 1) % n}`] };
    cues.set(`q${i}`, { ...base, id: `q${i}`, order_key: keys[i], scene_id: null } as never);
    notes.set(`n${i}`, { ...base, id: `n${i}`, scene_id: null, custom: ref } as never);
    const v = { id: `v${i}`, content_id: `c${i}`, position: 1, is_current: true };
    versions.set(v.id, { ...base, ...v } as never);
    d.tables.content.set(`c${i}`, { ...base, id: `c${i}`, order_key: keys[i] } as never);
    d.joins.cueContent.set(`q${i}`, [`c${i}`]);
    d.joins.noteCues.set(`n${i}`, [`q${i}`, `q${(i + 1) % n}`]);
  }
  Object.assign(d.tables, { cues, notes, content_versions: versions });
  d.order.cues = [...cues.keys()];
  d.order.content = [...d.tables.content.keys()];
  const field = { table: "notes", key: "ref", type: "link", options: { target: "cues" } };
  d.tables.custom_fields.set("f", { ...base, id: "f", ...field } as never);
  return d;
}

/** Everything in a state, comparable (joins without regard to which row was linked first). */
function dump(d: ShowData) {
  const sorted = (m: ReadonlyMap<string, unknown>) =>
    [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    tables: Object.fromEntries(Object.entries(d.tables).map(([k, m]) => [k, sorted(m)])),
    order: d.order,
    joins: Object.fromEntries(Object.entries(d.joins).map(([k, m]) => [k, sorted(m)])),
  };
}

function mixedBatch(n: number): AnyOp[] {
  const ops: AnyOp[] = [];
  for (let i = 0; i < n; i += 4) {
    ops.push(
      {
        op: "create",
        table: "cues",
        id: `x${i}`,
        fields: {},
        after: i % 3 ? `q${i}` : `x${i - 4}`,
      },
      { op: "move", table: "cues", id: `q${i + 1}`, before: `x${i}` },
      {
        op: "update",
        table: "notes",
        id: `n${i + 2}`,
        fields: { custom: { ref: [`x${i}`, `q${i}`] } },
      },
      { op: "link", table: "notes", id: `n${i + 3}`, field: "cues", targetId: `x${i}` },
      { op: "unlink", table: "cues", id: `q${i + 1}`, field: "content", targetId: `c${i + 1}` },
      { op: "create", table: "content_versions", id: `y${i}`, fields: { content_id: `c${i}` } },
      { op: "delete", table: "cues", id: `q${i}` },
    );
    if (i % 3 === 0) ops.push({ op: "delete", table: "cues", id: `x${i}` });
    if (i % 5 === 0) ops.push({ op: "delete", table: "content", id: `c${i}` });
    if (i % 7 === 0) ops.push({ op: "delete", table: "content_versions", id: `v${i + 1}` });
  }
  return ops;
}

describe("resolveLocal: large batches", () => {
  it("gives what resolving one op at a time gives, and leaves `data` alone", () => {
    const data = show(80);
    const before = structuredClone(dump(data));
    const ops = mixedBatch(80);

    const whole = applyResolved(data, resolveLocal(data, ops, ctx));
    let step = data;
    const single: AnyResolvedOp[] = [];
    for (const op of ops) {
      const resolved = resolveLocal(step, [op], ctx);
      single.push(...resolved);
      step = applyResolved(step, resolved);
    }
    expect(dump(whole)).toEqual(dump(step));
    expect(resolveLocal(data, ops, ctx)).toHaveLength(single.length);
    expect(dump(data)).toEqual(before);
    // Nothing points at a deleted cue any more.
    const left = JSON.stringify([
      [...whole.joins.noteCues.values()],
      [...whole.tables.notes.values()].map((r) => r.custom),
    ]);
    expect(left).not.toContain('"q0"');
    expect(left).not.toContain('"x0"');
  });

  it("reads whole tables a fixed number of times, however many ops there are", () => {
    const data = show(1000);
    const count = (ops: AnyOp[]) => {
      let n = 0;
      const { values, [Symbol.iterator]: iterate } = Map.prototype;
      const spies = [
        vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<string, never>) {
          if (this.size > 300) n++;
          return values.call(this);
        }),
        vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
          this: Map<string, never>,
        ) {
          if (this.size > 300) n++;
          return iterate.call(this);
        }),
      ];
      applyResolved(data, resolveLocal(data, ops, ctx));
      for (const s of spies) s.mockRestore();
      return n;
    };
    const few = count(mixedBatch(40));
    expect(count(mixedBatch(400))).toBe(few);
    expect(few).toBeGreaterThan(0);
    expect(few).toBeLessThan(40);
  });
});
