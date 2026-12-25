import { describe, expect, it } from "vitest";
import { newId } from "./ids";
import type { Placement } from "./ops";
import {
  compareOrder,
  effectivePlacement,
  type Keyed,
  keysAfter,
  orderIndex,
  orderKeyFor,
  PlacementError,
} from "./order";

type TestRow = Keyed & { scene_id?: string | null };
const rows = (...keys: string[]): TestRow[] => keys.map((k, i) => ({ id: `id${i}`, order_key: k }));

/** An index over a sorted list; `reads` counts the rows it looked at. */
function index(list: readonly TestRow[], excludeId?: string) {
  const byId = new Map(list.map((r) => [r.id, r]));
  const reads = { n: 0 };
  const ix = orderIndex(
    list.map((r) => r.id),
    (id) => {
      reads.n++;
      return byId.get(id);
    },
    excludeId,
  );
  return Object.assign(ix, { reads });
}

describe("orderKeyFor", () => {
  const list = rows("a0", "a1", "a2");

  it("appends, prepends and inserts between neighbours", () => {
    expect(orderKeyFor(index([]), {})).toBe("a0");
    const end = orderKeyFor(index(list), {});
    expect(end > "a2").toBe(true);
    const start = orderKeyFor(index(list), { after: null });
    expect(start < "a0").toBe(true);
    const mid = orderKeyFor(index(list), { after: "id0" });
    expect(mid > "a0" && mid < "a1").toBe(true);
    const before = orderKeyFor(index(list), { before: "id2" });
    expect(before > "a1" && before < "a2").toBe(true);
    const both = orderKeyFor(index(list), { after: "id0", before: "id1" });
    expect(both > "a0" && both < "a1").toBe(true);
  });

  it("ignores the moved row itself", () => {
    // Moving id0 after id2: neighbours are id2 and nothing.
    expect(orderKeyFor(index(list, "id0"), { after: "id2" }) > "a2").toBe(true);
    // Moving id1 to the start: the first other row is id0.
    expect(orderKeyFor(index(list, "id1"), { after: null }) < "a0").toBe(true);
  });

  it("never lands on a key already in use when neighbours tie", () => {
    const tied = rows("a0", "a1", "a1", "a2");
    const k = orderKeyFor(index(tied), { after: "id1" });
    expect(k > "a1" && k < "a2").toBe(true);
    const k2 = orderKeyFor(index(tied), { before: "id2" });
    expect(k2 > "a0" && k2 < "a1").toBe(true);
  });

  it("throws PlacementError for unknown neighbours", () => {
    expect(() => orderKeyFor(index(list), { after: "nope" })).toThrow(PlacementError);
    expect(() => orderKeyFor(index(list), { before: "nope" })).toThrow(PlacementError);
  });

  it("finds the same neighbours as reading the whole list, looking at a few rows", () => {
    // Keys with ties; every (after, before, moved row) combination, unknown ids included.
    const keys = ["a0", "a1", "a1", "a1V", "a2", "a2", "a2"];
    const all = keys.map((k, i) => ({ id: `id${i}`, order_key: k, scene_id: i % 2 ? "s" : null }));
    const ids = [undefined, null, "nope", ...all.map((r) => r.id)];
    for (const excludeId of [undefined, ...all.map((r) => r.id)]) {
      const list = all.filter((r) => r.id !== excludeId);
      const above = (k: string) => list.find((r) => r.order_key > k)?.order_key ?? null;
      const below = (k: string) => list.findLast((r) => r.order_key < k)?.order_key ?? null;
      const ix = index(all, excludeId);
      expect([ix.first(), ix.last()]).toEqual([list[0]?.order_key, list.at(-1)?.order_key]);
      for (const k of [...new Set(keys), "Zz", "a0V", "a9"]) {
        expect([ix.next(k), ix.prev(k)]).toEqual([above(k), below(k)]);
      }
      for (const id of ids) {
        if (id) expect(ix.key(id)).toBe(list.find((r) => r.id === id)?.order_key);
      }
      for (const scene of ["s", null, "other"]) {
        expect(ix.lastInScene(scene)).toBe(list.findLast((r) => r.scene_id === scene)?.id);
      }
      for (const after of ids) {
        for (const before of ids) {
          const placement = {
            ...(after === undefined ? {} : { after }),
            ...(before === undefined ? {} : { before }),
          } as Placement;
          // Whatever is missing, the placement a create really gets always resolves.
          const used = effectivePlacement(ix, placement, "s");
          expect(list.map((r) => r.order_key)).not.toContain(orderKeyFor(ix, used));
        }
      }
    }

    const keysOf3000 = keysAfter(null, 3000);
    const big = index(rows(...keysOf3000));
    expect(orderKeyFor(big, { after: "id1500" }) > (keysOf3000[1500] as string)).toBe(true);
    expect(big.reads.n).toBeLessThan(40);
  });

  it("keysAfter makes increasing keys", () => {
    const keys = keysAfter("a5", 50);
    expect(keys).toHaveLength(50);
    expect([...keys].sort()).toEqual(keys);
    expect((keys[0] as string) > "a5").toBe(true);
  });
});

describe("compareOrder", () => {
  it("sorts by key then id, byte-wise", () => {
    const sorted = [
      { id: "b", order_key: "a1" },
      { id: "a", order_key: "a1" },
      { id: "c", order_key: "Zz" },
    ].sort(compareOrder);
    expect(sorted.map((r) => r.id)).toEqual(["c", "a", "b"]);
  });
});

describe("newId", () => {
  it("makes UUIDv7s that increase", () => {
    const ids = Array.from({ length: 200 }, () => newId());
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(200);
  });
});
