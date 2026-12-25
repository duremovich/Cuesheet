// Delete rows from a grid with an Undo toast (every table tab): send the delete, keep what
// the server says it did (the cascade), and offer Undo for a while, which rebuilds it all
// from the state before the delete (`deleteRestoreOps`).
import type { AnyResolvedOp, Op } from "../../../shared/ops";
import type { TableName } from "../../../shared/tables";
import type { ShowStore } from "../../lib/show-store";
import type { useWorkspace } from "../show/workspace";
import { chunkOps, mutateInBatches } from "./ops";
import { deleteRestoreOps } from "./restore";

/** How long a delete's Undo stays in the toast (as for a note card's ×). */
export const DELETE_UNDO_MS = 8000;

type Workspace = Pick<ReturnType<typeof useWorkspace>, "toast" | "reportError">;

/**
 * Resolves true once the delete landed (false: it failed, or part of a very large one did,
 * and was reported; the part that landed still gets its Undo).
 */
export async function deleteWithUndo(
  store: ShowStore,
  ws: Workspace,
  ops: Op[],
  count: number,
  noun: { one: string; other: string },
): Promise<boolean> {
  if (ops.length === 0) return Promise.resolve(false);
  const before = store.getState();
  const what = count === 1 ? `the ${noun.one}` : `the ${noun.other}`;
  const batches = chunkOps(ops);
  const results = await Promise.allSettled(batches.map((b) => store.mutateResolved(b)));
  const resolved: AnyResolvedOp[] = [];
  let failed: { error: unknown } | null = null;
  let landed = 0;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      resolved.push(...r.value);
      landed += batches[i]?.length ?? 0;
    } else failed ??= { error: r.reason };
  });
  if (landed > 0) {
    const n = failed ? landed : count;
    ws.toast(`Deleted ${n} ${n === 1 ? noun.one : noun.other}.`, "info", {
      duration: DELETE_UNDO_MS,
      action: {
        label: "Undo",
        run: () => {
          const now = store.getState();
          const live = (t: TableName, id: string) => (now.tables[t] as Map<string, object>).get(id);
          const undo = deleteRestoreOps(before, resolved, live);
          void mutateInBatches((b) => store.mutate(b), undo).catch((e: unknown) =>
            ws.reportError(e, `restore ${what}`),
          );
        },
      },
    });
  }
  if (failed) ws.reportError((failed as { error: unknown }).error, `delete ${what}`);
  return !failed;
}
