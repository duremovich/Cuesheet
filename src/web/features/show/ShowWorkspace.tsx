// The show workspace (/shows/:id/<tab>): header with presence + theme, the tab bar
// (Cues, Scenes, Content, Notes, People), Show settings, ⌘K, toasts, and the active tab.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate, useSearchParams } from "react-router";
import type { MemberDTO, ShowResponse } from "../../../shared/api";
import {
  AirtableImport,
  type AirtableImportHandle,
  IMPORT_LABEL,
} from "../../components/AirtableImport";
import { AppHeader } from "../../components/AppHeader";
import { PresenceIndicator } from "../../components/PresenceIndicator";
import { ApiError, api } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import {
  useShowSocketState,
  useShowStore,
  useShowStoreInstance,
  useViewsFor,
} from "../../lib/show-store";
import { setTheme } from "../../lib/theme";
import pageStyles from "../../pages/pages.module.css";
import { AttachmentsHost } from "../attachments/Attachments";
import { planSortNow } from "../cues/sortNow";
import { customTablesInOrder } from "../custom/model";
import { runActiveExport } from "../export/activeExport";
import { SessionControl } from "../notes/SessionControl";
import { cueSheetUrl, printViewUrl } from "../print/PrintTable";
import { printPresetUrl } from "../print/presets";
import { scriptPrintUrl, scriptUrl } from "../script/links";
import { ScriptSourceProvider } from "../script/source";
import { CommandPalette, goToCommands, type PaletteCommand } from "../search/CommandPalette";
import { Toasts, useToasts } from "../shared/Toasts";
import type { FocusState } from "../shared/useTableChrome";
import { TECH_SHORTCUT_LABEL, techUrl, useTechShortcut } from "../tech/useTechShortcut";
import { ShowSettingsButton } from "./ShowSettings";
import styles from "./ShowWorkspace.module.css";
import { type AnyTabKey, customTabKey, rowUrl, TABS, type TabKey, tabInfo } from "./tabs";
import { errorMessage, type Workspace, WorkspaceContext } from "./workspace";

/** The tab strip: the table tabs, with Script after Cues. */
const NAV: { key: string; label: string }[] = [
  ...TABS.slice(0, 1),
  { key: "script", label: "Script" },
  ...TABS.slice(1),
];

const SHORTCUT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";

/** The mutate endpoint takes at most 1000 ops per batch. */
const MAX_BATCH = 1000;

export function ShowWorkspace({ data }: { data: ShowResponse }) {
  const { user } = useAuth();
  const socket = useShowSocketState();
  const store = useShowStoreInstance();
  const navigate = useNavigate();
  const showId = data.show.showId;
  const { items: toasts, toast, dismiss } = useToasts();
  const importer = useRef<AirtableImportHandle>(null);
  // The role can change while the show is open (the owner changes it): the server tells
  // this user's sockets and the store keeps it; editability follows without a reload.
  const role = useShowStore((s) => s.role) ?? data.role;
  // "loading" until the first snapshot is in, then "ready" (or "error"); e2e waits on it.
  const storeStatus = useShowStore((s) => s.status);
  const canEdit = role === "owner" || role === "editor";
  // Name and session can change while the show is open (`{type:"show"}`).
  const showName = useShowStore((s) => s.show?.name) ?? data.show.name;
  // Null once it's cleared, whatever it was when the show was opened.
  const currentSession = useShowStore((s) =>
    s.show ? s.show.currentSession : (data.show.currentSession ?? null),
  );
  const [searchParams] = useSearchParams();
  const currentCue = searchParams.get("cue");
  // ⌘/Ctrl+Shift+. anywhere in the show: tech mode at the current cue.
  useTechShortcut(showId, currentCue);

  // Members (for note authors, and Show settings). Loaded again when Show settings opens or
  // changes them, when someone we can't name (or with a new name) comes online, and after a
  // dropped connection. A failed load keeps the list there was.
  const [members, setMembers] = useState<MemberDTO[] | null>(null);
  const loadMembers = useCallback(() => {
    api
      .members(showId)
      .then((r) => setMembers(r.members))
      .catch(() => undefined);
  }, [showId]);
  useEffect(loadMembers, [loadMembers]);
  const memberNames = useMemo(
    () => new Map((members ?? []).map((m) => [m.userId, m.name])),
    [members],
  );
  const strangers = members
    ? (socket.users ?? [])
        .filter((u) => !u.id.startsWith("share:") && memberNames.get(u.id) !== u.name)
        .map((u) => `${u.id} ${u.name}`)
        .join()
    : "";
  useEffect(() => {
    if (strangers) loadMembers();
  }, [strangers, loadMembers]);
  const wasOffline = useRef(false);
  useEffect(() => {
    if (socket.status === "disconnected") wasOffline.current = true;
    else if (socket.status === "connected" && wasOffline.current) {
      wasOffline.current = false;
      loadMembers();
    }
  }, [socket.status, loadMembers]);

  const reportError = useCallback(
    (e: unknown, what: string) => {
      const reason = e instanceof ApiError || e instanceof Error ? errorMessage(e) : String(e);
      toast(`Couldn't ${what}: ${reason}`, "error");
    },
    [toast],
  );

  const sortCuesNow = useCallback(async () => {
    const state = store.getState();
    const cues = state.order.cues.flatMap((id) => state.tables.cues.get(id) ?? []);
    const plan = planSortNow(cues);
    if (plan.ops.length === 0) {
      toast("The cue list is already in cue-number order.");
      return true;
    }
    if (plan.unnumbered > 0) {
      const n = plan.unnumbered;
      const ok = window.confirm(
        `${n} ${n === 1 ? "cue has" : "cues have"} no number and will go to the end of the show. Sort anyway?`,
      );
      if (!ok) return false;
    }
    try {
      for (let i = 0; i < plan.ops.length; i += MAX_BATCH) {
        await store.mutate(plan.ops.slice(i, i + MAX_BATCH));
      }
      toast("Show order now follows cue numbers.");
      return true;
    } catch (e) {
      reportError(e, "sort the cue list");
      return false;
    }
  }, [store, toast, reportError]);

  const workspace = useMemo<Workspace>(
    () => ({
      showId,
      showName,
      role,
      userId: user?.id ?? "",
      canEdit,
      canComment: canEdit || role === "commenter",
      memberNames,
      toast,
      reportError,
      sortCuesNow,
      openImport: () => importer.current?.open(),
    }),
    [showId, showName, role, user, canEdit, memberNames, toast, reportError, sortCuesNow],
  );

  // Keep the active tab visible when the tab strip scrolls (phones).
  const tabStrip = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the tab (path) changes
  useEffect(() => {
    const strip = tabStrip.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!strip || !tab) return;
    const left =
      tab.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (left + tab.offsetWidth > strip.scrollLeft + strip.clientWidth)
      strip.scrollLeft = left + tab.offsetWidth - strip.clientWidth;
  }, [pathname]);

  const firstRole = useRef(role);
  useEffect(() => {
    if (role !== firstRole.current) toast(`Your role in this show is now ${role}.`);
    firstRole.current = role;
  }, [role, toast]);

  // ⌘K / Ctrl+K anywhere in the show.
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const go = useCallback(
    (tab: TabKey) => navigate(`/shows/${encodeURIComponent(showId)}/${tab}`),
    [navigate, showId],
  );
  // Custom tables (R9) are tabs after the core ones.
  const customTableMap = useShowStore((s) => s.tables.custom_tables);
  const customTables = useMemo(() => customTablesInOrder(customTableMap), [customTableMap]);
  const nav = useMemo(
    () => [
      ...NAV,
      ...customTables.map((t) => ({ key: customTabKey(t.id), label: t.label || "Untitled table" })),
    ],
    [customTables],
  );
  // "Switch view: <name>" for the tab you're on (its shared views, then yours).
  const segments = pathname.split("/");
  const pathTab:
    | { key: AnyTabKey; label: string; viewTable: ReturnType<typeof tabInfo>["viewTable"] }
    | undefined =
    segments[3] === "tables" && segments[4] && customTableMap.has(segments[4])
      ? {
          key: customTabKey(segments[4]),
          label: customTableMap.get(segments[4])?.label || "Table",
          viewTable: tabInfo(customTabKey(segments[4])).viewTable,
        }
      : (() => {
          const t = TABS.find((x) => segments[3] === x.key);
          return t ? { key: t.key, label: t.label, viewTable: t.table } : undefined;
        })();
  const tabViews = useViewsFor(pathTab?.viewTable ?? "cues", user?.id ?? "");
  const viewCommands = useMemo<PaletteCommand[]>(
    () =>
      pathTab
        ? [...tabViews.shared, ...tabViews.mine].map((v) => ({
            id: `view-${v.id}`,
            label: `Switch view: ${v.name || "Untitled view"}`,
            run: () =>
              navigate(
                `/shows/${encodeURIComponent(showId)}/${pathTab.key}?view=${encodeURIComponent(v.id)}`,
              ),
          }))
        : [],
    [pathTab, tabViews, navigate, showId],
  );
  const commands = useMemo<PaletteCommand[]>(
    () => [
      ...viewCommands,
      ...(currentCue
        ? [
            {
              id: "show-in-script",
              label: "Show in script",
              run: () => navigate(scriptUrl(showId, currentCue)),
            },
          ]
        : []),
      { id: "go-script", label: "Go to Script", run: () => navigate(scriptUrl(showId)) },
      {
        id: "print-script",
        label: "Print calling script",
        run: () => navigate(scriptPrintUrl(showId)),
      },
      {
        id: "print-cuesheet",
        label: "Print SM cue sheet",
        run: () => navigate(cueSheetUrl(showId)),
      },
      {
        id: "print-notes-person",
        label: currentSession
          ? `Print notes by person (${currentSession})`
          : "Print notes by person",
        run: () => navigate(printPresetUrl(showId, "by-person", { session: currentSession })),
      },
      {
        id: "print-notes-cue",
        label: currentSession ? `Print notes by cue (${currentSession})` : "Print notes by cue",
        run: () => navigate(printPresetUrl(showId, "by-cue", { session: currentSession })),
      },
      {
        id: "print-content",
        label: "Print content list",
        run: () => navigate(printPresetUrl(showId, "content")),
      },
      {
        id: "print-surfaces",
        label: "Print surface sheet",
        run: () => navigate(printPresetUrl(showId, "surfaces")),
      },
      ...(pathTab && !pathTab.key.startsWith("tables/")
        ? [
            {
              id: "print-view",
              label: `Print this view (${pathTab.label})`,
              run: () =>
                navigate(printViewUrl(showId, pathTab.key as TabKey, searchParams.get("view"))),
            },
          ]
        : []),
      ...(pathTab
        ? [
            {
              id: "export-view",
              label: `Export this view as CSV (${pathTab.label})`,
              run: () => {
                if (!runActiveExport()) toast("Open a table to export its view.");
              },
            },
          ]
        : []),
      ...customTables.map((t) => ({
        id: `go-table-${t.id}`,
        label: `Go to ${t.label || "Untitled table"}`,
        run: () => navigate(`/shows/${encodeURIComponent(showId)}/${customTabKey(t.id)}`),
      })),
      ...(canEdit
        ? [
            {
              id: "sort-now",
              label: "Sort now by cue number",
              run: () => void workspace.sortCuesNow(),
            },
          ]
        : []),
      ...goToCommands(go),
      {
        id: "tech",
        label: "Tech mode",
        hint: TECH_SHORTCUT_LABEL,
        run: () => navigate(techUrl(showId, currentCue)),
      },
      {
        id: "quick",
        label: "Quick add a note",
        run: () =>
          navigate(
            `/shows/${encodeURIComponent(showId)}/quick${currentCue ? `?cue=${encodeURIComponent(currentCue)}` : ""}`,
          ),
      },
      {
        id: "theme",
        label: "Toggle theme",
        run: () => setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"),
      },
      ...(canEdit
        ? [{ id: "import", label: IMPORT_LABEL, run: () => workspace.openImport() }]
        : []),
    ],
    [
      canEdit,
      go,
      workspace,
      navigate,
      showId,
      currentCue,
      viewCommands,
      pathTab,
      searchParams,
      currentSession,
      customTables,
      toast,
    ],
  );
  const onPick = useCallback(
    (tab: AnyTabKey, id: string) => {
      const state: FocusState = { focus: id };
      navigate(rowUrl(showId, tab, id), { state });
    },
    [navigate, showId],
  );

  // Print layouts (/print/…, /script/print) render alone: no header, tabs or palette.
  if (/\/print(\/|$)/.test(pathname)) {
    return (
      <WorkspaceContext.Provider value={workspace}>
        <ScriptSourceProvider store={store} showId={showId}>
          <Outlet />
          <Toasts items={toasts} dismiss={dismiss} />
        </ScriptSourceProvider>
      </WorkspaceContext.Provider>
    );
  }

  return (
    <WorkspaceContext.Provider value={workspace}>
      <ScriptSourceProvider store={store} showId={showId}>
        <div
          className={styles.workspace}
          data-testid="show-workspace"
          data-store-status={storeStatus}
        >
          <AppHeader>
            <h1 className={pageStyles.showTitle} data-testid="show-name" title={showName}>
              {showName}
            </h1>
            <PresenceIndicator {...socket} self={role === "viewer"} />
            {/* Tech mode and quick-add have their own session control. */}
            {!/\/(tech|quick)$/.test(pathname) && <SessionControl compact />}
          </AppHeader>
          <nav className={styles.nav} aria-label="Show">
            <div className={styles.tabs} ref={tabStrip}>
              {nav.map((t) => (
                <NavLink
                  key={t.key}
                  to={t.key}
                  className={({ isActive }) =>
                    isActive ? `${styles.tab} ${styles.activeTab}` : styles.tab
                  }
                >
                  {t.label}
                </NavLink>
              ))}
            </div>
            <div className={styles.navActions}>
              <Link
                className={styles.navButton}
                to={`/shows/${encodeURIComponent(showId)}/quick${currentCue ? `?cue=${encodeURIComponent(currentCue)}` : ""}`}
                data-small-only=""
                aria-label="Quick add a note"
                title="Quick add a note"
              >
                <span aria-hidden="true">＋</span>
              </Link>
              <Link
                className={styles.navButton}
                to={techUrl(showId, currentCue)}
                aria-current={pathname.endsWith("/tech") ? "page" : undefined}
                title={`Tech mode (${TECH_SHORTCUT_LABEL})`}
                aria-keyshortcuts="Control+Shift+Period Meta+Shift+Period"
              >
                Tech
              </Link>
              <button
                type="button"
                className={styles.navButton}
                onClick={() => setPaletteOpen(true)}
                aria-keyshortcuts="Control+K Meta+K"
                title="Search (⌘K / Ctrl+K)"
                aria-label="Search"
              >
                <span aria-hidden="true">⌕</span>{" "}
                <span className={styles.navButtonText}>Search</span>{" "}
                <kbd className={styles.kbd}>{SHORTCUT}</kbd>
              </button>
              <ShowSettingsButton members={members} onMembersChanged={loadMembers} />
            </div>
          </nav>
          {canEdit && (
            <div className={styles.importRow}>
              <AirtableImport showId={showId} ref={importer} />
            </div>
          )}
          <main className={styles.main}>
            <Outlet />
          </main>
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            commands={commands}
            onPick={onPick}
          />
          <AttachmentsHost />
          <Toasts items={toasts} dismiss={dismiss} />
        </div>
      </ScriptSourceProvider>
    </WorkspaceContext.Provider>
  );
}
