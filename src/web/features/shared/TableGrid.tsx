// A table tab built from a small per-table config (columns + how edits, inserts, moves and
// deletes become ops). Scenes, Content, Notes and People use it; the cue list has its own
// component (ghost numbers, sort menu) but the same pieces.
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import type { FormulaRecord } from "../../../shared/formula";
import { newId } from "../../../shared/ids";
import type { Op } from "../../../shared/ops";
import type { AttachmentRow, CustomValues } from "../../../shared/tables";
import type { Unit } from "../../../shared/units";
import type { ViewConfig } from "../../../shared/views";
import { DataGrid } from "../../components/grid";
import type {
  CellDecoration,
  CellEdit,
  Column,
  Group,
  InsertPosition,
  MenuItem,
} from "../../components/grid/types";
import { useShowStore, useShowStoreInstance } from "../../lib/show-store";
import { openLightbox } from "../attachments/state";
import { useCustomColumns } from "../custom/useCustomColumns";
import { usePrintMode } from "../print/PrintShell";
import { PrintTable, PrintViewLink } from "../print/PrintTable";
import { type AnyTabKey, isCustomTab, tabInfo } from "../show/tabs";
import { useWorkspace } from "../show/workspace";
import type { FieldDef } from "../views/evaluate";
import { Gallery } from "../views/Gallery";
import { DATE_FIELDS, NATIVE_GROUP_KEY } from "../views/tableDefaults";
import { useViewConfig } from "../views/useViewConfig";
import { BulkEditDialog, type BulkEditRequest, bulkOps, rowIdsOf } from "./BulkEdit";
import { deleteWithUndo } from "./deleteWithUndo";
import { mutateInBatches } from "./ops";
import { type PanelSection, type PanelTab, RowPanel } from "./RowPanel";
import { SelectionBar, sameIds, useSelectionTargets } from "./SelectionBar";
import { TableFrame, ToolbarButton } from "./TableFrame";
import { useGridScrollMemory } from "./useGridScrollMemory";
import { GRID_ACTIONS, useTableChrome } from "./useTableChrome";

export interface TableConfig<V> {
  tab: AnyTabKey;
  title: string;
  /** Grid name for screen readers ("Scene list"). */
  label: string;
  /** Singular noun for messages and the add button ("scene"). */
  noun: string;
  /** Plural for the row count (default: noun + "s"). */
  plural?: string;
  columns: Column<V>[];
  rowId: (v: V) => string;
  /**
   * All rows in the table's order (default: the groups' rows). `groups` is the tab's own
   * grouping, used when the saved view groups by `nativeGroupKey`; any other grouping,
   * filtering and sorting comes from the view (features/views/useViewConfig.tsx).
   */
  rows?: V[];
  groups?: Group<V>[];
  nativeGroupKey?: string;
  /** Extra fields a view can filter/color by (not columns). */
  extraFields?: FieldDef<V>[];
  /** Readonly timestamp columns (before/after filters). */
  dateFields?: readonly string[];
  /** The ops for a grid edit. */
  editOps: (view: V, key: string, value: unknown) => Op[];
  /** The create op(s) for a new row with id `id` (omit: no inserting). */
  createOps?: (id: string, pos: InsertPosition) => Op[];
  /** The ops for a drag (omit: no dragging, e.g. unordered tables). */
  moveOps?: (view: V, pos: InsertPosition) => Op[];
  /** Delete ops (omit: no deleting). Return a string to refuse with that message. */
  deleteOps?: (views: V[]) => Op[] | string;
  /** The grid's delete confirmation for these rows (DataGrid `deleteConfirm`). */
  deleteConfirm?: (views: V[]) => { message?: string; always?: boolean } | undefined;
  panelTitle: (v: V) => string;
  panelSections?: (v: V) => PanelSection[];
  /** Extra row panel tabs after Fields (e.g. a surface's Calculator). */
  panelTabs?: (v: V, ctx: { unit: Unit; viewUnit: Unit | undefined }) => PanelTab[];
  toolbar?: ReactNode;
  empty?: ReactNode;
  /** Native groups collapsed until the user expands them (a constant array). */
  defaultCollapsed?: string[];
  /** Columns hidden at phone width unless the view lists them (a constant array). */
  narrowHidden?: readonly string[];
  /** Where the toolbar's "+ Add" button inserts (default: the end of the last group). */
  addPosition?: InsertPosition;
  testId?: string;
  /**
   * The table can show as gallery cards (R19): a view's `layout: "gallery"`. `image` is the
   * card's picture (the first image attachment), `title` its heading.
   */
  gallery?: {
    presetName: string;
    titleKey: string;
    title: (v: V) => string;
    image: (v: V) => AttachmentRow | undefined;
  };
  /**
   * Custom fields (R9): the field table (`scenes`, `custom:<id>`) and each view's row (id +
   * `custom`). Their columns follow the tab's own; edits update `custom`.
   */
  custom?: {
    fieldTable: string;
    rowOf: (v: V) => { id: string; custom: CustomValues };
    /** Names formulas may use besides the columns (a surface's storage fields). */
    fallbackRecord?: (v: V) => FormulaRecord;
    /** Who may edit the values (default: editors); notes: commenters on their own notes. */
    editable?: (v: V) => boolean;
  };
  /** Per-cell warnings and ghosts (shot numbers). Keep it stable. */
  cellDecoration?: (v: V, key: string) => CellDecoration | undefined;
  /** More row-menu entries. */
  extraMenuItems?: (ctx: { rowId: string; selectedRowIds: string[] }) => MenuItem[];
  /** One-click personal views (e.g. a print layout). */
  viewPresets?: { name: string; config: ViewConfig }[];
  /** Rows left out of exports. */
  isSection?: (v: V) => boolean;
}

const noRow = (): { id: string; custom: CustomValues } => ({ id: "", custom: {} });

export function TableGrid<V>(config: TableConfig<V>) {
  const ws = useWorkspace();
  const store = useShowStoreInstance();
  const status = useShowStore((s) => s.status);
  const print = usePrintMode();
  const all = useMemo(
    () => config.rows ?? config.groups?.flatMap((g) => g.rows) ?? [],
    [config.rows, config.groups],
  );
  const byId = useMemo(() => new Map(all.map((v) => [config.rowId(v), v])), [all, config.rowId]);
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const cfg = useRef(config);
  cfg.current = config;

  const info = tabInfo(config.tab);
  const table = info.viewTable;
  const custom = config.custom;
  const cc = useCustomColumns<V>({
    fieldTable: custom?.fieldTable ?? "",
    table: info.table,
    rowOf: custom?.rowOf ?? noRow,
    editable: custom?.editable ?? ws.canEdit,
    baseColumns: config.columns,
    rows: all,
    ...(custom?.fallbackRecord ? { fallbackRecord: custom.fallbackRecord } : {}),
  });
  const columns = cc.columns;
  const customEdit = cc.editOps;
  const editOps = useCallback(
    (v: V, key: string, value: unknown) =>
      customEdit(v, key, value) ?? cfg.current.editOps(v, key, value),
    [customEdit],
  );

  // The saved view (below) decides whether a row is shown; the chrome asks it first.
  const revealRef = useRef<((id: string) => "shown" | "pending" | "missing") | null>(null);
  const chrome = useTableChrome({
    tab: config.tab,
    columns,
    ready: status === "ready",
    hasRow: useCallback((id: string) => byIdRef.current.has(id), []),
    reveal: useCallback((id: string) => revealRef.current?.(id) ?? "shown", []),
  });

  const dataTable = isCustomTab(config.tab) ? null : info.table;
  const nativeGroupKey =
    config.nativeGroupKey ?? (dataTable ? NATIVE_GROUP_KEY[dataTable as never] : undefined);
  const dateFields = config.dateFields ?? (dataTable ? DATE_FIELDS[dataTable as never] : undefined);
  const view = useViewConfig<V>({
    table,
    focusRow: useCallback((id: string) => chrome.grid.current?.focusRow(id), [chrome.grid]),
    columns,
    rowId: config.rowId,
    rows: all,
    editOps,
    ...(config.groups ? { groups: config.groups } : {}),
    ...(nativeGroupKey ? { nativeGroupKey } : {}),
    ...(config.defaultCollapsed ? { defaultCollapsed: config.defaultCollapsed } : {}),
    ...(config.narrowHidden ? { narrowHidden: config.narrowHidden } : {}),
    ...(config.extraFields ? { extraFields: config.extraFields } : {}),
    ...(dateFields ? { dateFields } : {}),
    ...(config.gallery ? { gallery: { presetName: config.gallery.presetName } } : {}),
    ...(custom ? { fieldTable: custom.fieldTable } : {}),
    ...(config.viewPresets ? { viewPresets: config.viewPresets } : {}),
    ...(config.isSection ? { isSection: config.isSection } : {}),
    exportTitle: config.title,
  });
  const viewRef = useRef(view);
  viewRef.current = view;
  revealRef.current = view.reveal;
  const scroll = useGridScrollMemory({
    showId: ws.showId,
    tab: config.tab,
    viewId: view.viewId,
    sig: view.scrollSig,
    ready: status === "ready",
    chrome,
  });

  const report = ws.reportError;
  const send = useCallback(
    (ops: Op[], what: string) => {
      if (ops.length === 0) return Promise.resolve(false);
      return mutateInBatches((b) => store.mutate(b), ops).then(
        () => true,
        (e: unknown) => {
          report(e, what);
          return false;
        },
      );
    },
    [store, report],
  );

  const onEdit = useCallback(
    (id: string, key: string, value: unknown) => {
      const v = byIdRef.current.get(id);
      if (!v) return;
      return store.mutate(editOps(v, key, value));
    },
    [store, editOps],
  );

  // A paste, a cleared range, an undo: one batch.
  const onEdits = useCallback(
    (edits: CellEdit[]) =>
      mutateInBatches(
        (b) => store.mutate(b),
        edits.flatMap((e) => {
          const v = byIdRef.current.get(e.rowId);
          return v ? editOps(v, e.key, e.value) : [];
        }),
      ),
    [store, editOps],
  );
  const findRow = useCallback((id: string) => byIdRef.current.get(id), []);

  // --- Bulk edit (S8): "Set field for selection…" ---
  const [bulk, setBulk] = useState<BulkEditRequest | null>(null);
  const extraMenu = config.extraMenuItems;
  const canBulk = ws.canEdit;
  const extraMenuItems = useCallback(
    (ctx: { rowId: string; selectedRowIds: string[] }): MenuItem[] => [
      ...(extraMenu?.(ctx) ?? []),
      ...(canBulk && byIdRef.current.has(ctx.rowId)
        ? [
            {
              label: "Set field for selection…",
              onSelect: () => setBulk({ rowIds: rowIdsOf(ctx) }),
            },
          ]
        : []),
    ],
    [extraMenu, canBulk],
  );
  const applyBulk = (rowIds: readonly string[], column: Column<V>, value: unknown) => {
    const rows = rowIds.flatMap((id) => byIdRef.current.get(id) ?? []);
    const { ops, undo } = bulkOps<V>({ rows, rowId: config.rowId, column, value, editOps });
    if (ops.length === 0) return;
    mutateInBatches((b) => store.mutate(b), ops)
      .then(() => {
        // Done with these rows: drop the selection (unless you've moved on to another one).
        if (sameIds(targetsRef.current, rowIds)) chrome.grid.current?.clearSelection();
        ws.toast(
          `Set ${column.title} on ${rows.length} ${rows.length === 1 ? rowNoun.one : rowNoun.other}`,
          "info",
          {
            action: {
              label: "Undo",
              run: () =>
                void send(
                  undo((id) => byIdRef.current.get(id)),
                  "undo the change",
                ),
            },
          },
        );
      })
      .catch((e: unknown) => report(e, "change the rows"));
  };
  const selection = useSelectionTargets(byId);
  const targetsRef = useRef(selection.targets);
  targetsRef.current = selection.targets;
  const selectedViews = useMemo(
    () => selection.targets.flatMap((id) => byId.get(id) ?? []),
    [selection.targets, byId],
  );

  const insert = useCallback(
    (pos: InsertPosition) => {
      const id = newId();
      const v = viewRef.current;
      v.hold(id); // an insert that doesn't match the filter stays until you leave it
      send(
        [...(cfg.current.createOps?.(id, v.mapPosition(pos)) ?? []), ...v.groupOps(id, pos)],
        `add the ${cfg.current.noun}`,
      );
      return id;
    },
    [send],
  );

  const onMove = useCallback(
    (id: string, pos: InsertPosition) => {
      const v = byIdRef.current.get(id);
      const vc = viewRef.current;
      if (v) {
        send(
          [...(cfg.current.moveOps?.(v, vc.mapPosition(pos)) ?? []), ...vc.groupOps(id, pos, v)],
          `move the ${cfg.current.noun}`,
        );
      }
    },
    [send],
  );

  const onDelete = useCallback(
    (ids: string[]) => {
      const views = ids.flatMap((id) => byIdRef.current.get(id) ?? []);
      const ops = cfg.current.deleteOps?.(views) ?? [];
      if (typeof ops === "string") {
        ws.toast(ops, "error");
        return;
      }
      const { noun, plural } = cfg.current;
      void deleteWithUndo(store, ws, ops, views.length, {
        one: noun,
        other: plural ?? `${noun}s`,
      });
    },
    [store, ws],
  );
  const deleteConfirm = useCallback(
    (ids: string[]) =>
      cfg.current.deleteConfirm?.(ids.flatMap((id) => byIdRef.current.get(id) ?? [])),
    [],
  );
  const rowNoun = useMemo(
    () => ({ one: config.noun, other: config.plural ?? `${config.noun}s` }),
    [config.noun, config.plural],
  );

  const addAtEnd = () => {
    const last = view.groups?.at(-1);
    const id = insert(config.addPosition ?? (last ? { groupId: last.id } : {}));
    chrome.grid.current?.focusRow(id);
  };

  const panelView = chrome.panelRow ? byId.get(chrome.panelRow) : undefined;
  const canInsert = !!config.createOps;
  const count = all.length;
  const onActiveRowChange = chrome.onActiveRowChange;
  const onActive = useCallback(
    (id: string | null) => {
      viewRef.current.trackActive(id);
      onActiveRowChange(id);
    },
    [onActiveRowChange],
  );

  const printTab = isCustomTab(config.tab) ? null : config.tab;
  if (print && printTab) {
    return (
      <PrintTable<V>
        tab={printTab}
        title={config.title}
        columns={view.columns}
        rows={view.rows}
        groups={view.groups}
        sort={view.sort}
        sortColumns={view.sortColumns}
        colorRules={view.colorRules}
        rowId={config.rowId}
        viewId={view.viewId}
      />
    );
  }

  return (
    <TableFrame
      title={config.title}
      testId={config.testId}
      selectionBar={
        selection.targets.length > 1 && view.layout !== "gallery" ? (
          <SelectionBar<V>
            grid={chrome.grid}
            targets={selection.targets}
            rows={selectedViews}
            columns={columns}
            plural={config.plural ?? `${config.noun}s`}
            canEdit={canBulk}
            canDelete={!!config.deleteOps}
            onQuickSet={applyBulk}
            onSetField={(rowIds) => setBulk({ rowIds })}
          />
        ) : null
      }
      toolbar={
        <>
          <span className="muted" data-testid="row-count">
            {view.filtered ? `${view.shownCount} of ` : ""}
            {count} {count === 1 ? config.noun : (config.plural ?? `${config.noun}s`)}
          </span>
          {view.toolbar}
          {config.toolbar}
          {printTab && <PrintViewLink tab={printTab} viewId={view.viewId} />}
          {canInsert && (
            // Not before the rows are in: with no grid to focus yet, what's typed next would
            // be lost, and its spaces would press this button again.
            <ToolbarButton onClick={addAtEnd} disabled={status !== "ready"}>
              + Add {config.noun}
            </ToolbarButton>
          )}
        </>
      }
      notice={count === 0 ? config.empty : null}
      panel={
        panelView ? (
          <RowPanel
            title={config.panelTitle(panelView)}
            row={panelView}
            columns={view.sortColumns}
            table={info.table}
            recordId={config.rowId(panelView)}
            onEdit={(key, value) => onEdit(config.rowId(panelView), key, value)}
            sections={config.panelSections?.(panelView) ?? []}
            extraTabs={config.panelTabs?.(panelView, { unit: view.unit, viewUnit: view.viewUnit })}
            onClose={chrome.closePanel}
            onStep={chrome.stepPanel}
          />
        ) : null
      }
    >
      <div {...view.wrapProps}>
        {view.layout === "gallery" && config.gallery ? (
          <Gallery<V>
            ref={chrome.grid}
            aria-label={`${config.label} (gallery)`}
            {...(view.groups ? { groups: view.groups } : { rows: view.rows ?? [] })}
            sort={view.sort}
            sortColumns={view.sortColumns}
            rowId={config.rowId}
            columns={view.columns}
            titleKey={config.gallery.titleKey}
            title={config.gallery.title}
            image={config.gallery.image}
            showId={ws.showId}
            colorRules={view.colorRules}
            onActiveRowChange={onActive}
            onOpenRow={chrome.onOpenRow}
            onOpenImage={(v, file) =>
              openLightbox({
                table: info.table,
                recordId: config.rowId(v),
                field: file.field,
                attachmentId: file.id,
              })
            }
            {...(chrome.onEscape ? { onEscape: chrome.onEscape } : {})}
            scrollRestore={scroll.scrollRestore}
            onScrollPositionChange={scroll.onScrollPositionChange}
          />
        ) : (
          <DataGrid<V>
            ref={chrome.grid}
            aria-label={config.label}
            columns={view.columns}
            rowId={config.rowId}
            {...(view.groups ? { groups: view.groups } : { rows: view.rows ?? [] })}
            sort={view.sort}
            sortColumns={view.sortColumns}
            rowHeight={view.rowHeight}
            colorRules={view.colorRules}
            {...(config.cellDecoration ? { cellDecoration: config.cellDecoration } : {})}
            {...(config.isSection ? { isSection: config.isSection } : {})}
            extraMenuItems={extraMenuItems}
            collapsed={view.collapsed}
            onCollapsedChange={view.onCollapsedChange}
            onColumnResize={view.onColumnResize}
            onColumnMove={view.onColumnMove}
            onActiveRowChange={onActive}
            onOpenRow={chrome.onOpenRow}
            {...(chrome.onEscape ? { onEscape: chrome.onEscape } : {})}
            addRowLabel={`Add ${config.noun}`}
            scrollRestore={scroll.scrollRestore}
            onScrollPositionChange={scroll.onScrollPositionChange}
            onEdit={onEdit}
            onEdits={onEdits}
            findRow={findRow}
            {...(canInsert ? { onInsert: insert } : {})}
            {...(config.moveOps ? { onMove } : {})}
            {...(config.deleteOps ? { onDelete } : {})}
            deleteUndoable
            rowNoun={rowNoun}
            {...(config.deleteConfirm ? { deleteConfirm } : {})}
            onTargetRowsChange={selection.onTargetRowsChange}
            onError={(e, action) => report(e, GRID_ACTIONS[action])}
          />
        )}
      </div>
      {bulk && (
        <BulkEditDialog<V>
          request={bulk}
          columns={columns}
          rows={bulk.rowIds.flatMap((id) => byId.get(id) ?? [])}
          onApply={(column, value) => applyBulk(bulk.rowIds, column, value)}
          onClose={() => setBulk(null)}
        />
      )}
    </TableFrame>
  );
}
