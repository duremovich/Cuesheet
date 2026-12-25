// Changing a cue's scene also moves it to the end of that scene's group; undoing the change
// puts it back between the cues it was between (the calling order). Pure.
import type { Op } from "../../../shared/ops";
import type { CellEdit } from "../../components/grid/types";
import { UNASSIGNED } from "../../lib/show-selectors";
import { placementFor } from "../shared/ops";
import type { CueView } from "./cueViews";

/** Neighbours remembered on each side (some may be deleted or moved by the time of an undo). */
const NEIGHBOURS = 10;

interface Neighbour {
  id: string;
  group: string | undefined;
}

/** Where a cue was before its scene changed: group ids, and its neighbours, nearest first. */
export interface CuePlace {
  id: string;
  from: string | undefined;
  to: string;
  earlier: Neighbour[];
  later: Neighbour[];
}

/** The cues in show order and their groups, kept up to date as a batch's moves are added. */
export class CueOrder {
  private readonly order: string[];
  private readonly groupIds: string[];
  private readonly groupOf = new Map<string, string>();

  constructor(
    order: readonly string[],
    groups: readonly { id: string; rowIds: readonly string[] }[],
  ) {
    this.order = [...order];
    this.groupIds = groups.map((g) => g.id);
    for (const g of groups) for (const id of g.rowIds) this.groupOf.set(id, g.id);
  }

  group(id: string): string | undefined {
    return this.groupOf.get(id);
  }

  /** The move to the end of group `to`, and where the cue was. */
  toScene(id: string, to: string): { op: Op; place: CuePlace } {
    const place = this.placeOf(id, to);
    return { op: this.moveToEnd(id, to), place };
  }

  /** The move that puts a cue back where `place` says (else at the end of its old group). */
  putBack(place: CuePlace): Op {
    const { id } = place;
    const still = (n: Neighbour) => n.id !== id && this.group(n.id) === n.group;
    const from = place.from ?? UNASSIGNED;
    const after = place.earlier.find(still);
    if (after) return this.move(id, from, { after: after.id });
    const before = place.later.find(still);
    if (before) return this.move(id, from, { before: before.id });
    return this.moveToEnd(id, from);
  }

  private placeOf(id: string, to: string): CuePlace {
    const i = this.order.indexOf(id);
    const near = (ids: string[]) => ids.map((n) => ({ id: n, group: this.group(n) }));
    return {
      id,
      from: this.group(id),
      to,
      earlier: near(this.order.slice(Math.max(0, i - NEIGHBOURS), i).reverse()),
      later: near(this.order.slice(i + 1, i + 1 + NEIGHBOURS)),
    };
  }

  private moveToEnd(id: string, to: string): Op {
    // A scene the groups don't know yet was just created (last in scene order): the end of
    // the show is the end of its group.
    if (!this.groupIds.includes(to)) {
      this.groupIds.push(to);
      return this.move(id, to, {});
    }
    const rows = new Map<string, string[]>(this.groupIds.map((g) => [g, []]));
    for (const c of this.order) rows.get(this.group(c) ?? "")?.push(c);
    const groups = [...rows].map(([g, rowIds]) => ({ id: g, rowIds }));
    return this.move(id, to, placementFor({ groupId: to }, groups, id));
  }

  private move(id: string, to: string, at: { after?: string | null; before?: string | null }): Op {
    this.order.splice(this.order.indexOf(id), 1);
    const i = at.after
      ? this.order.indexOf(at.after) + 1
      : at.before
        ? this.order.indexOf(at.before)
        : this.order.length;
    this.order.splice(i, 0, id);
    this.groupOf.set(id, to);
    return { op: "move", table: "cues", id, ...at };
  }
}

/**
 * The ops for cell edits of cues, as if they had been made one after another: a new scene
 * also puts the cue at the end of that scene's group, so it lands somewhere predictable, and
 * remembers in `places` where it was. An `undo` takes the cue back there.
 */
export function cueEditsOps(
  edits: readonly CellEdit[],
  ctx: {
    view: (id: string) => CueView | undefined;
    editOps: (v: CueView, key: string, value: unknown) => Op[];
    order: () => CueOrder;
    places: Map<string, CuePlace[]>;
    undo?: boolean;
  },
): Op[] {
  const ops: Op[] = [];
  let order: CueOrder | undefined;
  for (const { rowId: id, key, value } of edits) {
    const view = ctx.view(id);
    if (!view) continue;
    ops.push(...ctx.editOps(view, key, value));
    if (key !== "scene") continue;
    const sceneId = (value as { id: string } | null)?.id ?? null;
    if (sceneId === (view.cue.scene_id ?? null)) continue;
    const to = sceneId ?? UNASSIGNED;
    order ??= ctx.order();
    const was = ctx.places.get(id) ?? [];
    const i = ctx.undo ? was.findLastIndex((p) => p.from === to && p.to === order?.group(id)) : -1;
    const back = was[i];
    if (back) {
      was.length = i;
      ops.push(order.putBack(back));
      continue;
    }
    const { op, place } = order.toScene(id, to);
    ops.push(op);
    if (!ctx.undo) ctx.places.set(id, [...was, place]);
  }
  return ops;
}
