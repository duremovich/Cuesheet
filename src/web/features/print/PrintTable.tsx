// The generic Print view (R21 base): a saved view's visible columns, grouping, filters,
// sort and colors as a paginated light layout. Each group is its own table whose <thead>
// holds the group title and the column headers, so browsers repeat both at the top of
// every printed page the group runs onto. Other layouts (SM cue sheet, notes by person…)
// are meant to reuse this with their own columns.
//
// On a share link's live view (features/share) each row gets an expand button that opens
// its fields read-only (the share page's only panel).
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { sortRows } from "../../components/grid/ordering";
import type { ColorRule, Column, Group, SortSpec } from "../../components/grid/types";
import { formatValue } from "../../components/grid/values";
import { useShowStore } from "../../lib/show-store";
import { useShareMode } from "../share/context";
import frameStyles from "../shared/TableFrame.module.css";
import { useMediaQuery } from "../shared/useMediaQuery";
import { type TabKey, tabInfo } from "../show/tabs";
import { useWorkspace } from "../show/workspace";
import styles from "./Print.module.css";
import { PrintShell, useOrientation } from "./PrintShell";

/** `/shows/<id>/print/<tab>?view=<viewId>`. */
export function printViewUrl(showId: string, tab: TabKey, viewId?: string | null): string {
  const base = `/shows/${encodeURIComponent(showId)}/print/${tab}`;
  return viewId && !viewId.startsWith("builtin:")
    ? `${base}?view=${encodeURIComponent(viewId)}`
    : base;
}

/** The SM cue sheet (R21): `/shows/<id>/print/cues?layout=cuesheet`. */
export function cueSheetUrl(showId: string): string {
  return `/shows/${encodeURIComponent(showId)}/print/cues?layout=cuesheet`;
}

/** Columns that never wrap (numbers, cue numbers, pages, lengths). */
function noWrap(c: { key: string; type: string }): boolean {
  return (
    c.type === "number" ||
    c.type === "measurement" ||
    c.type === "pixelsize" ||
    c.key === "number" ||
    c.key === "page" ||
    c.key === "lx_cue" ||
    c.key === "sq_cue" ||
    c.key === "timecode"
  );
}

/** What a cell prints: sensitive (masked) values as dots, like the grid. */
export function printValue<R>(c: Column<R>, row: R): string {
  const text = formatValue(c, c.getValue(row));
  return c.masked && text ? "••••••" : text;
}

export interface RowStyle {
  row?: string;
  cells: Map<string, string>;
}

/** Evaluate color rules like the grid does: first matching row rule; cell rules stack. */
export function rowColors<R>(rules: readonly ColorRule<R>[], row: R): RowStyle {
  const out: RowStyle = { cells: new Map() };
  for (const r of rules) {
    if (!r.when(row)) continue;
    if (r.row && !out.row) out.row = r.row;
    if (r.cell) out.cells.set(r.cell.key, r.cell.color);
  }
  return out;
}

function cellStyle(color: string | undefined, text: boolean): React.CSSProperties | undefined {
  if (!color) return undefined;
  return {
    background: `var(--option-${color}-bg)`,
    ...(text ? { color: `var(--option-${color}-fg)` } : {}),
  };
}

export function PrintTable<R>({
  tab,
  columns,
  rows,
  groups,
  sort,
  sortColumns = columns,
  colorRules,
  rowId,
  sectionLabel,
  viewId,
  title,
  variant,
}: {
  tab: TabKey;
  columns: Column<R>[];
  rows?: R[] | undefined;
  groups?: Group<R>[] | undefined;
  /** The view's live sort: applied within each group, as the grid does. */
  sort?: readonly SortSpec[] | undefined;
  /** Columns the sort keys resolve against (default `columns`; may include hidden ones). */
  sortColumns?: readonly Column<R>[];
  colorRules: ColorRule<R>[];
  rowId: (r: R) => string;
  /** The saved view shown (its name goes in the header). */
  viewId: string | null;
  /** A divider row's label (cue sections), else null. */
  sectionLabel?: (r: R) => string | null;
  /** Default: the tab's name. */
  title?: string;
  /** `cuesheet`: the SM cue sheet's big type (no view name in the header). */
  variant?: "cuesheet";
}) {
  const [orientation, setOrientation] = useOrientation("landscape");
  const ws = useWorkspace();
  const share = useShareMode();
  // Phones: no fixed column widths, so the table wraps to the screen instead of scrolling.
  const narrow = useMediaQuery("screen and (max-width: 600px)");
  const expandable = share?.kind === "view";
  const [openRow, setOpenRow] = useState<{ id: string; opener: HTMLElement } | null>(null);
  const viewName = useShowStore((s) => (viewId ? s.tables.views.get(viewId)?.name : undefined));
  const info = tabInfo(tab);
  const back = `/shows/${encodeURIComponent(ws.showId)}/${tab}${viewId ? `?view=${encodeURIComponent(viewId)}` : ""}`;
  const shown = columns.filter((c) => c.type !== "attachment" || c.format);
  const all = useMemo<Group<R>[]>(() => {
    const list = groups ?? [{ id: "all", title: "", rows: rows ?? [] }];
    return sort?.length
      ? list.map((g) => ({ ...g, rows: sortRows(g.rows, sort, sortColumns) }))
      : list;
  }, [groups, rows, sort, sortColumns]);
  // Dividers aren't rows (the grid doesn't count them either).
  const countOf = (g: Group<R>) =>
    sectionLabel ? g.rows.filter((r) => sectionLabel(r) === null).length : g.rows.length;
  const count = all.reduce((n, g) => n + countOf(g), 0);
  // The open row as it is now: its details follow edits, and close when it leaves the view.
  const opened = openRow
    ? all.flatMap((g) => g.rows).find((r) => rowId(r) === openRow.id)
    : undefined;
  const openGone = !!openRow && !opened;
  useEffect(() => {
    if (openGone) setOpenRow(null);
  }, [openGone]);

  const span = shown.length + (expandable ? 1 : 0);
  const head = (g: Group<R>): ReactNode => (
    <thead>
      {g.title && (
        <tr className={styles.groupRow}>
          <th colSpan={span}>
            {g.title}
            {g.subtitle ? <span className={styles.groupSub}> · {g.subtitle}</span> : null}
            <span className={styles.groupSub}> ({countOf(g)})</span>
          </th>
        </tr>
      )}
      <tr>
        {expandable && (
          <th scope="col" className={styles.expandCell}>
            <span className={styles.srOnly}>Open</span>
          </th>
        )}
        {shown.map((c) => (
          <th
            key={c.key}
            scope="col"
            style={{ width: c.width && !narrow ? `${c.width}px` : undefined }}
            data-nowrap={noWrap(c) || undefined}
          >
            {c.title}
          </th>
        ))}
      </tr>
    </thead>
  );

  return (
    <PrintShell
      title={title ?? info.label}
      back={back}
      testId="print-view"
      orientation={orientation}
      onOrientation={setOrientation}
      controls={
        tab === "cues" && !share ? (
          <Link
            to={variant ? printViewUrl(ws.showId, "cues", viewId) : cueSheetUrl(ws.showId)}
            data-testid="print-switch-layout"
          >
            {variant ? "This view instead" : "SM cue sheet instead"}
          </Link>
        ) : null
      }
      subtitle={
        <span>
          {variant ? "" : `${viewName ?? "Default view"} · `}
          {count} {count === 1 ? info.noun : `${info.noun}s`}
        </span>
      }
    >
      {all
        .filter((g) => g.rows.length > 0 || !groups)
        .map((g) => (
          <table
            key={g.id}
            className={styles.table}
            data-variant={variant}
            data-testid="print-group"
          >
            {head(g)}
            <tbody>
              {g.rows.map((r) => {
                const label = sectionLabel?.(r) ?? null;
                if (label !== null) {
                  return (
                    <tr key={rowId(r)} className={styles.section}>
                      <td colSpan={span}>{label}</td>
                    </tr>
                  );
                }
                const colors = rowColors(colorRules, r);
                return (
                  <tr
                    key={rowId(r)}
                    style={cellStyle(colors.row, false)}
                    data-color={colors.row}
                    data-testid="print-row"
                  >
                    {expandable && (
                      <td className={styles.expandCell}>
                        <button
                          type="button"
                          className={styles.expand}
                          aria-label="Open row details"
                          title="Open row details"
                          data-testid="share-open-row"
                          onClick={(e) => setOpenRow({ id: rowId(r), opener: e.currentTarget })}
                        >
                          ↗
                        </button>
                      </td>
                    )}
                    {shown.map((c) => {
                      const cell = colors.cells.get(c.key);
                      return (
                        <td
                          key={c.key}
                          style={cellStyle(cell, true)}
                          data-nowrap={noWrap(c) || undefined}
                        >
                          {printValue(c, r)}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ))}
      {openRow && opened && (
        <RowDetails
          columns={shown}
          row={opened}
          onClose={() => {
            openRow.opener.focus();
            setOpenRow(null);
          }}
        />
      )}
    </PrintShell>
  );
}

/** A row's fields, read-only (share links' live view). Escape or × closes. */
function RowDetails<R>({
  columns,
  row,
  onClose,
}: {
  columns: Column<R>[];
  row: R;
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  const first = columns[0];
  const title = first ? printValue(first, row) : "";
  return (
    <div
      className={styles.detailsBackdrop}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title || "Row details"}
        className={styles.details}
        data-testid="share-row-details"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div className={styles.detailsHead}>
          <h2>{title || "Details"}</h2>
          <button type="button" ref={close} onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <dl className={styles.detailsList}>
          {columns.map((c) => (
            <div key={c.key}>
              <dt>{c.title}</dt>
              <dd>{printValue(c, row) || "—"}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

/** The toolbar's "Print" link for a grid tab (the view's print layout; cues: + cue sheet). */
export function PrintViewLink({ tab, viewId }: { tab: TabKey; viewId: string | null }) {
  const ws = useWorkspace();
  return (
    <>
      <Link
        className={frameStyles.toolButton}
        to={printViewUrl(ws.showId, tab, viewId)}
        title="Print this view (or save it as a PDF)"
        data-testid="print-view-link"
      >
        Print
      </Link>
      {tab === "cues" && (
        <Link
          className={frameStyles.toolButton}
          to={cueSheetUrl(ws.showId)}
          title="Print the SM cue sheet: cue, page, SM call / trigger, LX, description"
          data-testid="print-cuesheet-link"
        >
          Cue sheet
        </Link>
      )}
    </>
  );
}
