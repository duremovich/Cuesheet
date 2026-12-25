// A show for component tests: the real store and provider over an in-memory server (the
// client's own op rules), the workspace context and a router. `api.mutate` can be held or
// made to fail; `remote` is someone else's edit arriving.
import { act, type ReactNode, useMemo } from "react";
import { MemoryRouter } from "react-router";
import { type Mock, vi } from "vitest";
import type { AnyOp, SnapshotResponse } from "../../shared/ops";
import { TABLE_NAMES } from "../../shared/tables";
import { type Workspace, WorkspaceContext } from "../features/show/workspace";
import { api } from "../lib/api";
import { applyResolved, emptyData, resolveLocal } from "../lib/show-state";
import {
  type ShowStore,
  ShowStoreProvider,
  useShowStore,
  useShowStoreInstance,
} from "../lib/show-store";
import { type Rendered, render, wait } from "./dom";

class SilentSocket {
  static OPEN = 1;
  readyState = 0;
  send() {}
  close() {}
}

export function fakeShow() {
  const show = {
    data: emptyData(),
    /** Every batch the client sent. */
    sent: [] as AnyOp[][],
    /** Requests wait for this. */
    gate: Promise.resolve() as Promise<unknown>,
    fail: null as Error | null,
    reportError: vi.fn() as Mock,
    toast: vi.fn() as Mock,
    store: null as unknown as ShowStore,
    apply(ops: AnyOp[]) {
      const prevVersion = show.data.version;
      const resolved = resolveLocal(show.data, ops, { userId: "server", now: prevVersion + 1 });
      show.data = {
        ...applyResolved(show.data, resolved),
        version: prevVersion + resolved.length,
      };
      return { prevVersion, version: show.data.version, ops: resolved };
    },
    async remote(ops: AnyOp[]) {
      show.apply(ops);
      await act(() => show.store.refresh());
    },
    async open(ui: ReactNode, url = "/"): Promise<Rendered> {
      const r = render(
        <MemoryRouter initialEntries={[url]}>
          <ShowStoreProvider showId="s" userId="u" show={{ name: "S", currentSession: null }}>
            <Inside>{ui}</Inside>
          </ShowStoreProvider>
        </MemoryRouter>,
      );
      await wait(5);
      return r;
    },
  };

  function Inside({ children }: { children: ReactNode }) {
    show.store = useShowStoreInstance();
    const ready = useShowStore((s) => s.status) === "ready";
    const ws = useMemo<Workspace>(
      () => ({
        showId: "s",
        showName: "S",
        role: "editor",
        userId: "u",
        canEdit: true,
        canComment: true,
        memberNames: new Map(),
        toast: show.toast,
        reportError: show.reportError,
        sortCuesNow: async () => true,
        openImport: () => undefined,
      }),
      [],
    );
    return <WorkspaceContext value={ws}>{ready ? children : null}</WorkspaceContext>;
  }

  vi.stubGlobal("WebSocket", SilentSocket);
  vi.spyOn(api, "snapshot").mockImplementation(async () => {
    const { tables, joins, version, meta } = show.data;
    return {
      version,
      meta,
      fieldOptions: {},
      tables: Object.fromEntries(TABLE_NAMES.map((t) => [t, [...tables[t].values()]])),
      joins: Object.fromEntries(Object.entries(joins).map(([k, m]) => [k, Object.fromEntries(m)])),
    } as unknown as SnapshotResponse;
  });
  vi.spyOn(api, "mutate").mockImplementation(async (_id, req) => {
    show.sent.push(req.ops);
    await show.gate;
    if (show.fail) throw show.fail;
    return show.apply(req.ops);
  });
  return show;
}
