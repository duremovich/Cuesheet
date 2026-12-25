// Show-order keys (docs/decisions/0003-row-order-fractional-index.md). The server and the
// client compute keys with this same function so optimistic inserts land where the server
// will put them. Keys compare as plain strings (byte order), never with localeCompare.
import { generateKeyBetween } from "fractional-indexing";
import type { Placement } from "./ops";

export interface Keyed {
  id: string;
  order_key: string;
}

/** Sort comparator for show order: order_key, then id (ids are time-ordered). */
export function compareOrder(a: Keyed, b: Keyed): number {
  if (a.order_key !== b.order_key) return a.order_key < b.order_key ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class PlacementError extends Error {}

/**
 * What placing a row needs to know about an ordered table, in show order. Lookups rather than
 * the list of rows, so a batch of a thousand placements doesn't read the whole table for
 * each: the server answers them from its indexes, the client from its sorted ids
 * (`orderIndex`). A row being moved is left out: it doesn't count as its own neighbour.
 */
export interface OrderIndex {
  /** A row's key; undefined when there's no such row. */
  key(id: string): string | undefined;
  /** The lowest / highest key; null when there are no rows. */
  first(): string | null;
  last(): string | null;
  /** The nearest key above / below one (rows sharing `key` are skipped). */
  next(key: string): string | null;
  prev(key: string): string | null;
  /** The last row with this scene_id. */
  lastInScene(sceneId: string | null): string | undefined;
}

/** An `OrderIndex` over ids sorted by `compareOrder`. `excludeId`: the row being moved. */
export function orderIndex(
  ids: readonly string[],
  get: (id: string) => (Keyed & { scene_id?: string | null }) | undefined,
  excludeId?: string,
): OrderIndex {
  const keyAt = (i: number) => get(ids[i] as string)?.order_key as string;
  /** The first index whose key is above `key` (`orEqual`: or equal to it). */
  const bound = (key: string, orEqual: boolean) => {
    let lo = 0;
    let hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const k = keyAt(mid);
      if (k > key || (orEqual && k === key)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const from = (i: number, step: 1 | -1) => {
    const at = ids[i] === excludeId ? i + step : i;
    return at >= 0 && at < ids.length ? keyAt(at) : null;
  };
  return {
    key: (id) => (id === excludeId ? undefined : get(id)?.order_key),
    first: () => from(0, 1),
    last: () => from(ids.length - 1, -1),
    next: (key) => from(bound(key, false), 1),
    prev: (key) => from(bound(key, true) - 1, -1),
    lastInScene: (sceneId) =>
      ids.findLast((id) => id !== excludeId && (get(id)?.scene_id ?? null) === sceneId),
  };
}

/**
 * Where a *create* actually goes when its neighbour no longer exists (e.g. another user
 * deleted it just before our batch arrived): a missing `after` falls back to `before` if
 * that still exists, then to the end of the new row's scene (`sceneId`, for cues and
 * content: right after the last row with the same scene_id), then to the end of the table.
 * A missing `before` falls back the same way. Placements that resolve are returned as is.
 */
export function effectivePlacement(
  rows: OrderIndex,
  placement: Placement,
  sceneId?: string | null,
): Placement {
  const exists = (id: string | null | undefined) =>
    id === undefined || id === null || rows.key(id) !== undefined;
  const { after, before } = placement;
  if (exists(after) && exists(before)) return placement;
  if (after != null && exists(after)) return { after };
  if (before != null && exists(before)) return { before };
  if (sceneId !== undefined) {
    const last = rows.lastInScene(sceneId);
    if (last !== undefined) return { after: last };
  }
  return {};
}

/**
 * The key for a row placed per `placement` among `rows`. Keys already in use are never
 * returned, so the server never gives two rows the same key. Two users inserting "after X"
 * at the same moment both keep their rows: the server applies them in turn, and the later
 * one gets a key between X and the earlier one, so it lands directly after X, before the
 * earlier insert.
 */
export function orderKeyFor(rows: OrderIndex, placement: Placement): string {
  const { after, before } = placement;
  let lo: string | null;
  let hi: string | null;
  if (after !== undefined && after !== null) {
    lo = rows.key(after) ?? null;
    if (lo === null) throw new PlacementError(`after: no row ${after}`);
    hi = rows.next(lo);
    if (before !== undefined && before !== null) {
      // Both given: honour `before` too when it really is further down.
      const b = rows.key(before);
      if (b === undefined) throw new PlacementError(`before: no row ${before}`);
      if (b > lo && (hi === null || b < hi)) hi = b;
    }
  } else if (after === null) {
    lo = null;
    hi = rows.first();
  } else if (before !== undefined && before !== null) {
    hi = rows.key(before) ?? null;
    if (hi === null) throw new PlacementError(`before: no row ${before}`);
    lo = rows.prev(hi);
  } else {
    lo = rows.last();
    hi = null;
  }
  return generateKeyBetween(lo, hi);
}

/** `n` increasing keys after `lastKey` (for bulk appends such as import). */
export function keysAfter(lastKey: string | null, n: number): string[] {
  const out: string[] = [];
  let prev = lastKey;
  for (let i = 0; i < n; i++) {
    prev = generateKeyBetween(prev, null);
    out.push(prev);
  }
  return out;
}
