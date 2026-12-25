// The Cues tab: the cue list on the live store (R1–R5a). Grouped by scene, show order by
// default, optional live sort by number, "Sort now", ghost numbers and duplicate warnings.
import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { newId } from "../../../shared/ids";
import type { Op } from "../../../shared/ops";
import { DataGrid } from "../../components/grid";
import type {
  CellDecoration,
  CellEdit,
  Column,
  InsertPosition,
  MenuItem,
} from "../../components/grid/types";
import { sceneIdForGroup, UNASSIGNED, ViewCache } from "../../lib/show-selectors";
import type { ShowState } from "../../lib/show-store";
import { useShowStore, useShowStoreInstance } from "../../lib/show-store";
import { useCustomColumns } from "../custom/useCustomColumns";
import { CUE_SHEET_COLUMNS } from "../print/cueSheet";
import { usePrintMode } from "../print/PrintShell";
import { PrintTable, PrintViewLink } from "../print/PrintTable";
import { scriptUrl } from "../script/links";
import { anchorWarnings } from "../script/markers";
import { scriptPanelTab } from "../script/ScriptTab";
import { useScriptSnapshot, useScriptVersions } from "../script/source";
import { BulkEditDialog, type BulkEditRequest, bulkOps, rowIdsOf } from "../shared/BulkEdit";
import { deleteWithUndo } from "../shared/deleteWithUndo";
import { groupOrder, mutateInBatches, placementFor } from "../shared/ops";
import { RowPanel } from "../shared/RowPanel";
import { SelectionBar, sameIds, useSelectionTargets } from "../shared/SelectionBar";
import { TableFrame, ToolbarButton } from "../shared/TableFrame";
import styles from "../shared/TableFrame.module.css";
import { useGridScrollMemory } from "../shared/useGridScrollMemory";
import { GRID_ACTIONS, useTableChrome } from "../shared/useTableChrome";
import { useWorkspace } from "../show/workspace";
import type { FieldDef } from "../views/evaluate";
import { type SortPreset, useViewConfig } from "../views/useViewConfig";
import { cueColumns, cueEditOps } from "./columns";
import { cueNumberHints, hintsEqual, type InsertAnchor } from "./cueNumbers";
import {
  buildCueViews,
  type CueView,
  cueGroups,
  hintOrder,
  openNotesByCue,
  openNotesByScene,
} from "./cueViews";
import { CueOrder, type CuePlace, cueEditsOps } from "./sceneMoves";

const SORT_PRESETS: SortPreset[] = [
  { label: "Sort by cue number (live)", sorts: [{ key: "number", dir: "asc" }] },
];

const selectState = (s: ShowState) => s;
const cueRowOf = (v: CueView) => v.cue;
const isSectionView = (v: CueView) => v.cue.is_section;
const NO_RULES: never[] = [];
const CUE_NOUN = { one: "cue", other: "cues" };

export function CueGrid() {
  const ws = useWorkspace();
  const store = useShowStoreInstance();
  const state = useShowStore(selectState);
  const { tables, order, joins, fieldOptions } = state;
  const editable = ws.canEdit;
  const print = usePrintMode();
  const printLayout = useSearchParams()[0].get("layout");
  const navigate = useNavigate();

  // --- Rows and groups ---
  const cache = useRef(new ViewCache<CueView>()).current;
  // biome-ignore lint/correctness/useExhaustiveDependencies: recomputed when the inputs change
  const views = useMemo(
    () => buildCueViews(state, cache, ws.showId),
    [
      tables.cues,
      tables.content,
      tables.persons,
      tables.scenes,
      tables.content_versions,
      tables.attachments,
      order.cues,
      joins.cueContent,
      joins.cueAssignees,
      ws.showId,
    ],
  );
  const viewsById = useMemo(() => new Map(views.map((v) => [v.id, v])), [views]);
  const viewsRef = useRef(viewsById);
  viewsRef.current = viewsById;
  const scenes = useMemo(
    () => order.scenes.flatMap((id) => tables.scenes.get(id) ?? []),
    [order.scenes, tables.scenes],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: recomputed when notes / links change
  const openNotes = useMemo(
    () => openNotesByScene(state),
    [tables.notes, joins.noteCues, tables.cues],
  );
  const groups = useMemo(() => cueGroups(scenes, views, openNotes), [scenes, views, openNotes]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  const coreColumns = useMemo(
    () => cueColumns({ store, fieldOptions, editable }),
    [store, fieldOptions, editable],
  );
  // Custom fields (R9) after the cue's own columns.
  const custom = useCustomColumns<CueView>({
    fieldTable: "cues",
    table: "cues",
    rowOf: cueRowOf,
    editable,
    baseColumns: coreColumns,
    rows: views,
  });
  const baseColumns = custom.columns;
  const customEdit = custom.editOps;
  const editOps = useCallback(
    (v: CueView, key: string, value: unknown) =>
      customEdit(v, key, value) ?? cueEditOps(v, key, value),
    [customEdit],
  );
  // The saved view (below) decides whether a row is shown; the chrome asks it first.
  const revealRef = useRef<((id: string) => "shown" | "pending" | "missing") | null>(null);
  const chrome = useTableChrome({
    tab: "cues",
    columns: baseColumns,
    ready: state.status === "ready",
    hasRow: useCallback((id: string) => viewsRef.current.has(id), []),
    reveal: useCallback((id: string) => revealRef.current?.(id) ?? "shown", []),
  });

  // --- The saved view: filters, grouping, sort, fields, colors ---
  // biome-ignore lint/correctness/useExhaustiveDependencies: recomputed when notes / links change
  const openByCue = useMemo(() => openNotesByCue(state), [tables.notes, joins.noteCues]);
  const extraFields = useMemo<FieldDef<CueView>[]>(
    () => [
      {
        key: "open_notes",
        title: "Open notes",
        type: "number",
        getValue: (v) => openByCue.get(v.id) ?? 0,
      },
    ],
    [openByCue],
  );
  const sortNow = useMemo(
    () => ({ label: "Sort now by cue number", run: ws.sortCuesNow }),
    [ws.sortCuesNow],
  );
  const vc = useViewConfig<CueView>({
    table: "cues",
    focusRow: useCallback((id: string) => chrome.grid.current?.focusRow(id), [chrome.grid]),
    columns: baseColumns,
    extraFields,
    rowId: (v) => v.id,
    rows: views,
    groups,
    nativeGroupKey: "scene",
    editOps,
    sortPresets: SORT_PRESETS,
    sortNow,
    fieldTable: "cues",
    exportTitle: "Cues",
    isSection: isSectionView,
  });
  const vcRef = useRef(vc);
  vcRef.current = vc;
  revealRef.current = vc.reveal;
  const scroll = useGridScrollMemory({
    showId: ws.showId,
    tab: "cues",
    viewId: vc.viewId,
    sig: vc.scrollSig,
    ready: state.status === "ready",
    chrome,
  });
  const shownGroups = vc.groups;
  const shownRows = vc.rows;

  // --- Cue number hints (ghost midpoint, duplicates) ---
  const sort = vc.sort;
  const anchors = useRef(new Map<string, InsertAnchor>());
  const prevHints = useRef<Map<string, CellDecoration>>(new Map());
  // Over ALL cues (show order, or the full sorted order under a live sort), never the
  // filtered display: a filter mustn't change the suggested number or hide a duplicate.
  const hints = useMemo(() => {
    const display = hintOrder(groups, sort, baseColumns);
    const next = cueNumberHints(
      display.map((v) => ({
        id: v.id,
        number: v.cue.number,
        isSection: v.cue.is_section,
        description: v.cue.description,
      })),
      sort ? anchors.current : undefined,
    );
    if (hintsEqual(prevHints.current, next)) return prevHints.current;
    prevHints.current = next;
    return next;
  }, [groups, sort, baseColumns]);
  // Cues whose anchor in the current script version changed or went missing (ux.md §New
  // script version): a warning on the number until resolved.
  const scriptSnap = useScriptSnapshot();
  const { currentId: scriptVersion } = useScriptVersions();
  const prevWarnings = useRef<Map<string, CellDecoration>>(new Map());
  const scriptWarnings = useMemo(() => {
    const next = anchorWarnings(scriptSnap.anchors, scriptVersion);
    if (hintsEqual(prevWarnings.current, next)) return prevWarnings.current;
    prevWarnings.current = next;
    return next;
  }, [scriptSnap.anchors, scriptVersion]);
  const cellDecoration = useCallback(
    (v: CueView, key: string) =>
      key === "number" ? (hints.get(v.id) ?? scriptWarnings.get(v.id)) : undefined,
    [hints, scriptWarnings],
  );

  // --- Callbacks → ops ---
  const report = ws.reportError;
  const send = useCallback(
    (ops: Op[], what: string) => {
      if (ops.length === 0) return Promise.resolve();
      return mutateInBatches((b) => store.mutate(b), ops).catch((e: unknown) => {
        report(e, what);
        throw e;
      });
    },
    [store, report],
  );

  /** The cues in show order with their groups, as they are now. */
  const cueOrder = useCallback(
    () => new CueOrder([...viewsRef.current.keys()], groupOrder(groupsRef.current)),
    [],
  );
  /** Where cues were before their scene was changed here, so undo can put them back. */
  const places = useRef(new Map<string, CuePlace[]>());
  const editsToOps = useCallback(
    (edits: CellEdit[], undo = false) =>
      cueEditsOps(edits, {
        view: (id) => viewsRef.current.get(id),
        editOps,
        order: cueOrder,
        places: places.current,
        undo,
      }),
    [editOps, cueOrder],
  );
  // Rejections reach the grid's onError (toast below).
  const onEdit = useCallback(
    (rowId: string, key: string, value: unknown) =>
      store.mutate(editsToOps([{ rowId, key, value }])),
    [store, editsToOps],
  );
  // A paste, a cleared range, an undo: one batch.
  const onEdits = useCallback(
    (edits: CellEdit[], { replay }: { replay?: "undo" | "redo" }) =>
      mutateInBatches((b) => store.mutate(b), editsToOps(edits, replay === "undo")),
    [store, editsToOps],
  );
  const findRow = useCallback((id: string) => viewsRef.current.get(id), []);

  // --- Bulk edit (S8): "Set field for selection…" / "Move to scene…" ---
  const [bulk, setBulk] = useState<BulkEditRequest | null>(null);
  const applyBulk = (rowIds: readonly string[], column: Column<CueView>, value: unknown) => {
    const rows = rowIds.flatMap((id) => viewsRef.current.get(id) ?? []);
    const { ops, undo } = bulkOps<CueView>({
      rows,
      rowId: (v) => v.id,
      column,
      value,
      editOps,
    });
    const moved: CuePlace[] = [];
    if (column.key === "scene") {
      // Like editing the Scene cell: the cues go to the end of that scene, in their order.
      const groupId = (value as { id: string } | null)?.id ?? UNASSIGNED;
      const order = cueOrder();
      for (const v of rows) {
        const { op, place } = order.toScene(v.id, groupId);
        ops.push(op);
        moved.push(place);
      }
    }
    if (ops.length === 0) return;
    const n = rows.length;
    mutateInBatches((b) => store.mutate(b), ops)
      .then(() => {
        // Done with these cues: drop the selection (unless you've moved on to another one).
        if (sameIds(targetsRef.current, rowIds)) chrome.grid.current?.clearSelection();
        ws.toast(`Set ${column.title} on ${n} ${n === 1 ? "cue" : "cues"}`, "info", {
          action: {
            label: "Undo",
            run: () => {
              const order = cueOrder();
              const back = moved
                .filter((p) => viewsRef.current.has(p.id))
                .reverse()
                .map((p) => order.putBack(p));
              void send(
                [...undo((id) => viewsRef.current.get(id)), ...back],
                "undo the change",
              ).catch(() => undefined);
            },
          },
        });
      })
      .catch((e: unknown) => report(e, "change the cues"));
  };

  const selection = useSelectionTargets(viewsById);
  const targetsRef = useRef(selection.targets);
  targetsRef.current = selection.targets;
  const selectedViews = useMemo(
    () => selection.targets.flatMap((id) => viewsById.get(id) ?? []),
    [selection.targets, viewsById],
  );

  const insert = useCallback(
    (at: InsertPosition, fields: Record<string, unknown> = {}) => {
      const id = newId();
      const v = vcRef.current;
      // An insert that doesn't match the view's filter stays until you leave it.
      v.hold(id);
      const pos = v.mapPosition(at);
      let sceneId = sceneIdForGroup(pos.groupId);
      if (sceneId === undefined) {
        const n = viewsRef.current.get(pos.afterRowId ?? pos.beforeRowId ?? "");
        sceneId = n?.cue.scene_id ?? null;
      }
      if (sort && (pos.afterRowId || pos.beforeRowId)) {
        anchors.current.set(id, {
          ...(pos.afterRowId ? { after: pos.afterRowId } : {}),
          ...(pos.beforeRowId ? { before: pos.beforeRowId } : {}),
        });
      }
      void send(
        [
          {
            op: "create",
            table: "cues",
            id,
            fields: { scene_id: sceneId, ...fields },
            ...placementFor(pos, groupOrder(groupsRef.current)),
          },
          ...v.groupOps(id, at),
        ],
        "add the cue",
      ).catch(() => undefined);
      return id;
    },
    [send, sort],
  );
  const onInsert = useCallback((pos: InsertPosition) => insert(pos), [insert]);

  const onMove = useCallback(
    (id: string, at: InsertPosition) => {
      const view = viewsRef.current.get(id);
      if (!view) return;
      const pos = vcRef.current.mapPosition(at);
      const ops: Op[] = [
        { op: "move", table: "cues", id, ...placementFor(pos, groupOrder(groupsRef.current), id) },
      ];
      const sceneId = sceneIdForGroup(pos.groupId);
      if (sceneId !== undefined && sceneId !== (view.cue.scene_id ?? null)) {
        ops.push({ op: "update", table: "cues", id, fields: { scene_id: sceneId } });
      }
      ops.push(...vcRef.current.groupOps(id, at, view));
      void send(ops, "move the cue").catch(() => undefined);
    },
    [send],
  );

  const onDelete = useCallback(
    (ids: string[]) => {
      const ops: Op[] = ids
        .filter((id) => viewsRef.current.has(id))
        .map((id) => ({ op: "delete", table: "cues", id }));
      void deleteWithUndo(store, ws, ops, ops.length, CUE_NOUN);
    },
    [store, ws],
  );

  const onActiveRowChange = chrome.onActiveRowChange;
  const lastActive = useRef<string | null>(null);
  const onActive = useCallback(
    (id: string | null) => {
      // A held insert settles once you leave it; its anchor no longer says where it is.
      const prev = lastActive.current;
      if (prev && prev !== id) anchors.current.delete(prev);
      lastActive.current = id;
      vcRef.current.trackActive(id);
      onActiveRowChange(id);
    },
    [onActiveRowChange],
  );

  const extraMenuItems = useCallback(
    (ctx: { rowId: string; selectedRowIds: string[] }): MenuItem[] => {
      const { rowId } = ctx;
      if (!viewsRef.current.has(rowId)) return [];
      const items: MenuItem[] = [
        { label: "Show in script", onSelect: () => navigate(scriptUrl(ws.showId, rowId)) },
      ];
      if (editable) {
        items.push(
          {
            label: "Set field for selection…",
            onSelect: () => setBulk({ rowIds: rowIdsOf(ctx) }),
          },
          {
            label: "Move to scene…",
            onSelect: () =>
              setBulk({ rowIds: rowIdsOf(ctx), field: "scene", title: "Move to scene" }),
          },
        );
        items.push({
          label: "Insert section divider below",
          onSelect: () => {
            const id = insert({ afterRowId: rowId }, { is_section: true, description: "SECTION" });
            chrome.grid.current?.focusRow(id, "description");
          },
        });
      }
      return items;
    },
    [insert, chrome.grid, navigate, ws.showId, editable],
  );

  const addCueAtEnd = () => {
    const last = vc.groups?.at(-1);
    const id = insert(last ? { groupId: last.id } : {});
    chrome.grid.current?.focusRow(id);
  };

  const cueCount = views.filter((v) => !v.cue.is_section).length;
  const shownCues = (shownGroups?.flatMap((g) => g.rows) ?? shownRows ?? []).filter(
    (v) => !v.cue.is_section,
  ).length;
  const panelView = chrome.panelRow ? viewsById.get(chrome.panelRow) : undefined;

  if (print && printLayout === "cuesheet") {
    return (
      <PrintTable<CueView>
        tab="cues"
        title="SM cue sheet"
        variant="cuesheet"
        columns={CUE_SHEET_COLUMNS}
        groups={groups}
        colorRules={NO_RULES}
        rowId={(v) => v.id}
        viewId={null}
        sectionLabel={(v) => (v.cue.is_section ? (v.cue.description ?? "") : null)}
      />
    );
  }
  if (print) {
    return (
      <PrintTable<CueView>
        tab="cues"
        columns={vc.columns}
        rows={shownRows}
        groups={shownGroups}
        sort={sort}
        sortColumns={vc.sortColumns}
        colorRules={vc.colorRules}
        rowId={(v) => v.id}
        viewId={vc.viewId}
        sectionLabel={(v) => (v.cue.is_section ? (v.cue.description ?? "") : null)}
      />
    );
  }

  return (
    <TableFrame
      title="Cues"
      testId="cue-list"
      selectionBar={
        selection.targets.length > 1 ? (
          <SelectionBar<CueView>
            grid={chrome.grid}
            targets={selection.targets}
            rows={selectedViews}
            columns={baseColumns}
            plural="cues"
            canEdit={editable}
            canDelete={editable}
            onQuickSet={applyBulk}
            onSetField={(rowIds) => setBulk({ rowIds })}
          />
        ) : null
      }
      toolbar={
        <>
          <span className="muted" data-testid="cue-count">
            {vc.filtered ? `${shownCues} of ` : ""}
            {cueCount} {cueCount === 1 ? "cue" : "cues"}
          </span>
          {vc.toolbar}
          <PrintViewLink tab="cues" viewId={vc.viewId} />
          {editable && (
            <ToolbarButton
              onClick={addCueAtEnd}
              disabled={state.status !== "ready"} // no grid to focus yet (see TableGrid)
              title="Add a cue at the end of the show"
            >
              + Add cue
            </ToolbarButton>
          )}
        </>
      }
      notice={
        cueCount === 0 ? (
          <p className={styles.empty} data-testid="cue-empty">
            No cues yet.{" "}
            {editable ? "Add one with + Add cue, or import Airtable CSVs from Show settings." : ""}
          </p>
        ) : null
      }
      panel={
        panelView ? (
          <CuePanel
            view={panelView}
            columns={chrome.columns}
            onClose={chrome.closePanel}
            onStep={chrome.stepPanel}
            onEdit={(key, value) => onEdit(panelView.id, key, value)}
          />
        ) : null
      }
    >
      <div {...vc.wrapProps}>
        <DataGrid<CueView>
          ref={chrome.grid}
          aria-label="Cue list"
          columns={vc.columns}
          rowId={(v) => v.id}
          {...(shownGroups ? { groups: shownGroups } : { rows: shownRows ?? [] })}
          isSection={(v) => v.cue.is_section}
          sectionLabelKey="description"
          sort={sort}
          sortColumns={vc.sortColumns}
          rowHeight={vc.rowHeight}
          colorRules={vc.colorRules}
          cellDecoration={cellDecoration}
          collapsed={vc.collapsed}
          onCollapsedChange={vc.onCollapsedChange}
          onColumnResize={vc.onColumnResize}
          onColumnMove={vc.onColumnMove}
          onActiveRowChange={onActive}
          onOpenRow={chrome.onOpenRow}
          {...(chrome.onEscape ? { onEscape: chrome.onEscape } : {})}
          addRowLabel="Add cue"
          scrollRestore={scroll.scrollRestore}
          onScrollPositionChange={scroll.onScrollPositionChange}
          onEdit={onEdit}
          onEdits={onEdits}
          findRow={findRow}
          extraMenuItems={extraMenuItems}
          onTargetRowsChange={selection.onTargetRowsChange}
          deleteUndoable
          rowNoun={CUE_NOUN}
          {...(editable ? { onInsert, onMove, onDelete } : {})}
          onError={(e, action) => report(e, GRID_ACTIONS[action])}
        />
      </div>
      {bulk && (
        <BulkEditDialog<CueView>
          request={bulk}
          columns={baseColumns}
          rows={bulk.rowIds.flatMap((id) => viewsById.get(id) ?? [])}
          onApply={(column, value) => applyBulk(bulk.rowIds, column, value)}
          onClose={() => setBulk(null)}
        />
      )}
    </TableFrame>
  );
}

function CuePanel({
  view,
  columns,
  onClose,
  onStep,
  onEdit,
}: {
  view: CueView;
  columns: Column<CueView>[];
  onClose: () => void;
  onStep: (delta: number) => void;
  onEdit: (key: string, value: unknown) => Promise<void> | undefined;
}) {
  const extraTabs = useMemo(() => [scriptPanelTab(view.id, "grid")], [view.id]);
  const title = view.cue.is_section
    ? `Section: ${view.cue.description ?? ""}`
    : view.cue.number
      ? `Cue ${view.cue.number}`
      : "Cue (no number)";
  return (
    <RowPanel
      title={title}
      row={view}
      columns={columns}
      table="cues"
      recordId={view.id}
      onEdit={onEdit}
      extraTabs={extraTabs}
      onClose={onClose}
      onStep={onStep}
    />
  );
}
