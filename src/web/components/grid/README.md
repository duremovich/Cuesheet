# DataGrid

The spreadsheet-like grid every table in Cuesheet uses (cues, content, scenes, notes...).
It is **data-agnostic**: you give it rows (or groups of rows), column definitions and
callbacks; it owns only UI state (active cell, editing, selection, collapse, column widths,
its undo stack). It never fetches or persists anything.

Behavior follows `docs/spec/ux.md` §Ordering and sorting, §Inserting a cue, §Grid,
§Grouping and §Conditional formatting (R1–R5a, R17, R28).

```tsx
import { DataGrid, type Column, type DataGridHandle } from "../components/grid";
```

Try it at **`/dev/grid`** (`pnpm dev`, then open `/dev/grid` on the dev server): the Some
Like It Hot cue list from `examples/`, in memory, with toggles for grouping, live sort, row
height, colors and 5,000 rows. It also shows `cellDecoration` (duplicate cue numbers are
underlined; an unnumbered cue suggests the midpoint number). Source: `src/web/pages/dev/`.

## Files

| File | What |
| --- | --- |
| `DataGrid.tsx` | The component (+ `GridRow`, `PickerFor`, `ConfirmDelete`) |
| `types.ts` | All public types |
| `ordering.ts` | Pure sort / hold / flatten logic (`sortRows`, `applyHolds`, `buildLayout`) |
| `rowHeights.ts` | Fixed heights, the auto-row caps and estimates (`estimateRowHeight`), `editorScrollTarget` |
| `values.ts` | Empty values, formatting, parsing typed/pasted text, TSV, `UndoStack` |
| `RecordPicker.tsx` | Find-or-create popover, exported for reuse (panels, tech mode, script view) |
| `ContextMenu.tsx`, `Chip.tsx`, `cells.tsx`, `icons.tsx`, `popover.ts` | Pieces |

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `columns` | `Column<Row>[]` | Order = display order, except `frozen` columns render first. Memoize it |
| `rowId` | `(r) => string` | Stable id; React key and every callback's id. An inline lambda is fine (read through a ref) |
| `rows` / `groups` | `Row[]` / `Group<Row>[]` | Exactly one. Rows render **in the order given** (show order) unless `sort` is set |
| `isSection` | `(r) => boolean` | Full-width divider rows ("INTERMISSION"); not numbered or counted. Inline is fine |
| `sectionLabelKey` | `string` | Column shown and edited as a section's label (default: first text column). Cues: `"description"` |
| `onEdit` | `(rowId, key, value) => void \| Promise` | Every cell change (without `onEdits`: also each cell of a paste, undo...) |
| `onEdits` | `(edits: {rowId, key, value}[], {replay?}) => void \| Promise` | Several cells changed at once (paste, a cleared range, Duplicate's cells) and every undo / redo step (`replay: "undo" \| "redo"`): save them as one batch. Omit and `onEdit` runs once per cell. If it rejects, roll all of them back |
| `findRow` | `(rowId) => Row \| undefined` | A row the view's filter hides, so undo reaches an edit that filtered its own row out |
| `onInsert` | `({afterRowId?, beforeRowId?, groupId?}) => string \| Promise<string>` | Create the row, return its id. The grid focuses its first editable cell once the id shows up in `rows`/`groups` |
| `onMove` | `(rowId, {afterRowId?, beforeRowId?, groupId?}) => void` | Drag to reorder. `groupId` is set when grouped (a different one = re-link, e.g. scene) |
| `onDelete` | `(rowIds) => void` | Delete / Backspace on a row selection (the active row must be in it), the context menu, or the handle's `deleteRows`. More than one row (or any via Backspace) asks for confirmation first, in the grid |
| `deleteUndoable` | `boolean` | Your deletes can be undone (an Undo toast): the confirmation drops "This can't be undone." |
| `deleteConfirm` | `(rowIds) => {message?, always?} \| undefined` | Before a delete: `always` confirms even one row, `message` replaces the strip's question (what else the delete does). Never a native dialog |
| `rowNoun` | `{one, other}` | What a row is called in the menu's Delete and the confirmation ("Delete 3 notes?"); default row / rows |
| `onOpenRow` | `(rowId) => void` | Space, the expand icon, or "Open" in the menu |
| `sort` | `{key, dir}[]` | Live sort (see Ordering). Omit for show order |
| `sortColumns` | `Column<Row>[]` | Columns `sort` keys resolve against when some aren't shown (a view sorting by a hidden field); also where Undo and Duplicate find hidden fields. Default: `columns` |
| `colorRules` | `ColorRule<Row>[]` | Conditional formatting. Memoize it |
| `cellDecoration` | `(row, key) => {warning?, warningStyle?, ghost?} \| undefined` | `warning`: wavy orange underline + tooltip + screen-reader text (`warningStyle: "dashed"`: a dashed one, for "look elsewhere" warnings such as a cue's script anchor; `data-warning="dashed"`). `ghost`: a suggestion shown in the active empty cell (and as the editor's placeholder); Tab or → accepts it, typing replaces it. Text/long text/number columns. Memoize it |
| `rowHeight` | `"auto" \| "compact" \| "normal" \| "tall"` | `auto` (default, "Fit to content"): each row is as tall as its tallest cell, text and chips wrapped, up to 12 lines a cell (then an ellipsis); one line = 40 px. The others are fixed: 30 / 40 / 72 px, long text clamped to 1 / 2 / 3 lines. See "Row heights" |
| `selectedRowIds` + `onSelectionChange` | `string[]` | Controlled row selection; omit `selectedRowIds` for internal state |
| `onTargetRowsChange` | `(ids) => void` | What row actions apply to changed: the row selection, else the rows of a cell range spanning more than one row, else `[]`. Only rows in the grid. Drive a selection bar from it (Cuesheet: `features/shared/SelectionBar.tsx`) |
| `collapsed` + `onCollapsedChange` | `string[]` | Controlled collapsed group ids (per user, per ux.md); omit `collapsed` for internal state |
| `onActiveRowChange` | `(rowId \| null) => void` | The active row changed (`null`: none, or a group header). Drive the detail panel / presence from it |
| `extraMenuItems` | `({rowId, selectedRowIds}) => MenuItem[]` | Extra context-menu entries ("Show in script", "Move to scene…"), inserted before Delete |
| `onColumnResize` | `(key, width) => void` | Persist widths per view; pass them back as `column.width` |
| `onColumnMove` | `(key, {before: key} \| {after: key}) => void` | A header was dragged to a new place (next to a shown column). Persist the order and pass `columns` back reordered; omit and headers don't drag |
| `onError` | `(error, action) => void` | A callback threw or rejected (`action`: edit / insert / duplicate / move / delete). The grid also shows a short inline message. Default: `console.error` |
| `onEscape` | `() => void` | Escape with nothing left to cancel in the grid (not editing; no range, row selection, or held row that would move). E.g. close a detail panel |
| `addRowLabel` | `string` | The group header's add button ("Add cue"; default "Add row"); its accessible name is "<label> to <group>" |
| `scrollRestore` | `{key, position: ScrollPosition | null}` | Go to a remembered position (and active cell) once per `key`, as soon as there are rows, before that frame paints. `null` leaves the scroll alone. See "Scroll memory" |
| `onScrollPositionChange` | `(position: ScrollPosition) => void` | Every scroll event and active-cell change: the position to hand back later |
| `ref` | `Ref<DataGridHandle>` | `focusRow(id, columnKey?)` activates and focuses a row (expanding its group; a row outside the view is scrolled to the vertical middle); `stepRow(±1)` makes the next/previous row active without moving DOM focus (↑/↓ in a panel); `scrollToRow(id)` scrolls to it without moving focus; `selectRows(ids)`, `clearSelection()` (also clears a range; focus returns to the active cell) and `deleteRows(ids)` (as the menu's Delete: confirmation for several) for a selection bar |
| `aria-label` | `string` | Name of the grid (e.g. "Cue list") |
| `className` | `string` | On the root. The root is `height: 100%`: **give its parent a height** |

### `Column<Row>`

| Field | Notes |
| --- | --- |
| `key`, `title` | `key` is what `onEdit` receives |
| `type` | `text`, `longtext`, `number`, `checkbox`, `select`, `multiselect`, `link`, `multilink`, `readonly`, `measurement`, `pixelsize`, `formula`, `attachment` |
| `getValue(row)` | See value shapes below |
| `format(v)` | Display text for text-like and readonly cells (also used for copy) |
| `width`, `minWidth` | Default 160 / 60 |
| `frozen` | Stays put on horizontal scroll. A leading run of frozen columns; on narrow screens only the first stays frozen once they'd take > 60% of the width |
| `editable` | `boolean` or `(row) => boolean`; default true (never for `readonly`) |
| `options` | select/multiselect: `{value, label?, color?}`; order = sort order; `color` is an option palette name (`gray red orange yellow green teal blue purple pink`) |
| `search(q, row)` | link/multilink: return `PickerItem[]` (sync or async). Called debounced 100 ms with the row being edited: rank same-scene records first here; the grid adds recently picked ones on top |
| `create(name, row)` | link/multilink: create a record from the typed name in the row's context (e.g. its scene), return its `PickerItem`. Enables the "Create '…'" row |
| `compare(a, b)` | Custom sort for non-empty values |
| `renderCell(row)` | attachment: the cell's content (a thumbnail strip) |
| `onOpen(row)` | attachment: Enter, F2 or double-click (open a lightbox) |
| `onFiles(row, files)` | attachment: files dropped or pasted onto the cell, when it's `editable` (the cell shows a drop outline while dragging) |
| `unit` | measurement (and length formulas): display/input unit (`m cm mm ft-in ft in`, default m). The view layer sets it from the active unit |
| `resultType` | formula: `number`, `text` or `measurement`, for filtering and sorting |
| `href(value)` | text: show the text as a link to this URL (new tab; `null` = plain text), e.g. URL custom fields (M5a) |
| `masked` | text: a secret (a sensitive custom field): the cell shows dots; editing, copy and the row panel's Reveal give the value (M5a) |
| `parse(text)` | text-like: custom parsing of typed/pasted text → `{value}` or `{error}` (dates, durations, timecodes, URLs in custom fields; a lens ratio) |

**Value shapes** (what `getValue` returns and `onEdit` receives):

| Type | Value | Cleared (Delete/Backspace) |
| --- | --- | --- |
| text, longtext | `string` | `""` |
| number | `number \| null` (typed text is parsed; `1,250.5` ok, `1,5` refused) | `null` |
| checkbox | `boolean` | `false` |
| select | option `value` or `null` | `null` |
| multiselect | option `value[]` | `[]` |
| link | `PickerItem \| null` (`{id, label, secondary?, color?, badge?, thumb?}`; `badge`/`thumb` are display only: "· V03", a tiny image) | `null` |
| multilink | `PickerItem[]` | `[]` |
| attachment | anything (e.g. the files); shown by `renderCell`, filtered/copied via `format` | never cleared: attachment cells aren't edited as text, pasted text or Backspace skip them |
| measurement | meters `number \| null`; shown and typed in `unit` (`14'9"`, `450cm`, a bare number = `unit`) | `null` |
| pixelsize | `{w, h} \| null` (`1920x1080`) | `null` |
| formula | a formula `Value` (`src/shared/formula`); read-only; errors show red | — |

Link values carry labels so the grid can render and undo without lookups. The consumer maps
`PickerItem.id` to its foreign keys in `onEdit`.

## Ordering (R1, R2)

- **Show order** (no `sort`): rows render exactly as given. Edits never move a row.
  Drag the handle on the row number to reorder: `onMove(id, {afterRowId | beforeRowId,
  groupId?})`. Compute the new `order_key` between those neighbors (fractional index,
  decision 0003); only the dragged row's key changes. Dropping onto a collapsed group
  appends to it and expands it.
- **Live sort** (`sort` set): the grid sorts (stable, multi-key, **empty values last** in
  both directions; cue-number-like strings compare by `compareNumericText`: the decimal
  numerically, then the letter suffix, so 14.2 < 14.25 < 14.3 < 14.3A < 14.5; other strings starting
  with a number sort among them by it, "14.3 (cut)" after 14.3). The row
  you're in is **held in its slot** (its position within its group) while focus stays in
  it, whatever its own values or its neighbors' values do, including remote edits. When
  focus leaves the row (another row, Escape when not editing, focus leaving the grid), it
  slides (a FLIP animation; none with `prefers-reduced-motion`) to its sorted place and is
  highlighted for ~2.4 s (`data-moved`). After Escape the grid scrolls to it and keeps focus
  on it. A just-inserted row is held where it was inserted until you leave it. Dragging is
  disabled and a hint explains why.
- **Groups**: sorting and holds apply within each group. If an edit moves the focused row
  to another group (e.g. the scene field changed), it stays in its old group until focus
  leaves it.
- "Sort now" (rewrite `order_key`s to match a sort) is a data-layer command, not a grid
  feature: compute the keys, then clear `sort`.

## Keyboard

| Keys | Not editing | Editing |
| --- | --- | --- |
| ↑ / ↓ | Move (group headers are rows too). Clears a row selection | Move the caret |
| Shift+↑ / ↓ with a row selection | Extend the row selection from its anchor (no selection: a cell range, below) | |
| ← / → | Move (on an empty cell with a ghost, → accepts it) | Move the caret (→ on an empty editor with a ghost fills it in) |
| Shift+arrows | Extend a cell range | |
| Enter | Start editing (checkbox: toggle, which typing never does; a kept draft comes back) | Commit, move down (a draft that can't be stored is refused: the editor stays, outlined red, why in the status line) |
| Tab / Shift+Tab | Move right / left (wraps rows; leaves the grid at the ends). Tab accepts a ghost | Commit, move right / left (Tab on an empty editor commits the ghost) |
| Escape | On a cell keeping a draft that can't be stored: drop it (back to the stored value). Else clear range + selection; end the row hold (the row settles, grid scrolls to it). If there was nothing to cancel: `onEscape` | Cancel (a kept draft of this cell goes too) |
| F2, double-click | Start editing | |
| Any character | Start editing with it (select/link: open the picker with it as the query) | |
| Space | `onOpenRow` | |
| Delete | If the active row is in the row selection: delete the selection (confirm if > 1). Else clear the range / cell (a multi-row cell range is cleared, not deleted: spreadsheet rule) | |
| Backspace | As Delete, but deleting rows always asks first, even one (it's also the clear-cell key) | |
| ⌘/Ctrl+Enter | | New line (long text). Shift+Enter also works |
| ⌘/Ctrl+Shift+Enter | Insert row below | Commit, insert below |
| ⌘/Ctrl+Shift+↑ | Insert row above | Commit, insert above |
| ⌘/Ctrl+D | Duplicate row (insert below, then its editable, non-empty columns as one `onEdits`, hidden ones included); only rows with an editable cell, never section rows (also hidden from the row menu otherwise) | |
| ⌘/Ctrl+Z, ⌘/Ctrl+Shift+Z (or ⌘/Ctrl+Y) | Undo / redo edits made through this grid | |
| ⌘/Ctrl+A | Select all rows (of expanded groups) | |
| ⌘/Ctrl+C / V | Copy TSV (row selection, range or cell) / paste TSV from the active cell. Numbers and lengths copy at full precision; quotes around a pasted field are dropped only when it holds a tab, newline or quote (as spreadsheets and our copy write it), so dialogue keeps its quotes | |
| Shift+F10, ContextMenu | Row menu (↑/↓/Home/End, Enter, Escape returns to the cell) | |
| On a group header | Enter / Space toggles; ← collapses; → expands; ⌘/Ctrl+Shift+Enter adds a row to the group | |

Keys during IME composition (`isComposing`) are left to the input method, in cells and
pickers.

**Pickers** (select, multiselect, link, multilink): typing filters; ↑/↓ or moving the mouse
(not a list opening under a still one) move the highlight; Enter picks
(stays on the cell); Tab picks and moves right; Escape closes. Multi pickers stay open
after a pick, toggle already-picked items off, and Backspace in an empty search removes
the last chip. Link pickers list recently picked records first (per column, in memory) and
end with **Create "…"** when `create` is set and no label (or `PickerItem.aliases` entry,
e.g. content "VAMP" for "105-001-VAMP") matches exactly; Enter on it
calls `create` once (repeated Enter/clicks while it's running are ignored) and links the
result to the cell the picker was opened on, even if you've moved to another cell since.
Multi pickers add to and remove from the cell's value as it is now, not as it was when they
opened, so links someone else added meanwhile stay. Enter before the debounce fires searches first, so fast typing picks the right
record.

**Paste** fills text, long text, number, measurement, pixel size and select cells (select by
value or label);
other types, read-only and non-editable cells are skipped, and section rows are skipped
without using up a pasted row. One value pasted onto a range fills the range. A paste is
one undo step.

**Undo** replays inverse edits (`onEdits`, else `onEdit` per cell), so it works with any data layer. It covers edits
made through this grid instance only (not inserts, moves or deletes). **Remote changes
win:** each undo/redo step only touches a cell that still holds the value this grid left
there; cells someone else changed since are skipped, with an inline "Skipped N cells
changed by someone else" message. The step is still consumed. A row or column the view hides
is undone too (`findRow`, `sortColumns`), with a "Undid a hidden change" message.

## Drafts that can't be stored

Text a cell's type can't hold ("12 apples" in a number cell, a negative length, "soon" in a
timecode field) is never dropped and never saved as something else:

- **Enter / Tab** refuse it: the editor stays open, outlined red, the reason in the status line.
- **Leaving the editor any other way** (clicking another cell, a menu, inserting, focus leaving
  the grid) keeps the draft **in its cell**: the typed text, a red outline and a small tag
  saying why in the column's terms (`shortParseError`: "Not a number", "Not a length", "Not a
  timecode", "Lengths can't be negative"); the full message is the cell's tooltip
  (`data-invalid`, `aria-invalid`, `data-testid="invalid-mark"`). Never "Not saved": the app
  autosaves everywhere, so that reads as if saving were manual.
- The rest of the grid stays editable: any number of cells can keep a draft (grid state
  `kept`, per row and column; not in the row data, not in undo).
- **Fix it:** Enter / F2 / double-click on the cell brings the draft back into the editor, still
  marked; a value that parses saves normally and clears the mark. Typing a character replaces
  it (as on any cell), and so does anything that writes the cell (paste, Delete / Backspace
  clear, a checkbox or picker edit).
- **Cancel it:** Escape, on the cell or in its editor, goes back to the stored value.
- Someone else's change to that cell doesn't clear it (the kept draft stays on top until you
  fix or cancel it), and neither does undo. Kept drafts live as long as the grid instance: a
  tab switch or reload drops them.
- Tests: `DataGrid.test.tsx` "DataGrid drafts that can't be stored", e2e
  `surfaces.spec.ts` "a length that can't be stored stays in its cell".

## Mouse

- Click selects a cell (and clears a row selection); double-click edits. A cell already
  being edited keeps its draft: clicks and double-clicks in it belong to the editor (select
  a word, place the caret). `startEdit` on the cell being edited is a no-op; never re-seed
  a draft from the stored value while it's open (that emptied half-typed notes, with
  nothing committed for undo; test "double-clicking inside a cell being edited").
- **Rows by clicking cells**: ⌘/Ctrl+click toggles that row in the row selection. With
  nothing selected yet, the rows you were on count as selected first (a multi-row range,
  else the active row), so click A, ⌘-click B selects A and B. Shift+click extends a row
  selection that exists (anchor = the last plain/⌘ click) to the clicked row; with no row
  selection, Shift+click extends a **cell range** as before.
- Row number: click selects the row, Shift+click a range, ⌘/Ctrl+click toggles.
- The header's corner checkbox selects every row (of expanded groups), or clears; it shows
  a partial selection as indeterminate. Selected rows get the accent tint and a bar in the
  row-number column.
- Hover the row number for the drag handle, the expand (open) icon, and a `+` on the row's
  bottom edge that inserts below.
- Right-click a row: Insert above / below, Duplicate, Open, your `extraMenuItems`, Delete
  (the whole selection if the row is part of one; inside a multi-row cell range, the range's
  rows, and the range stays). `extraMenuItems` gets those target rows as `selectedRowIds`.
- Group header: collapse toggle and **+ Add row** (`onInsert({groupId})`: append to that
  group). These buttons aren't tab stops; the header row itself is (via arrow keys).
- Drag a header's right edge to resize; or Tab to the resizer (they're in the tab order
  before the cells) and use ←/→ (Shift for 50 px steps).
- With `onColumnMove`: drag a header (anywhere but its right edge) left or right to move
  the column; a vertical line shows where it lands, Escape cancels, a click without moving
  5 px does nothing. Near the grid's edges (or the frozen columns' edge) it scrolls
  sideways. Frozen columns are the leading ones, so a column dropped among them becomes
  frozen and the last frozen one moves out (the count is the consumer's; Cuesheet keeps
  the view's `frozenCount`). Mouse and pen only: a touch swipe on the header scrolls. On a
  focused resizer, ⌘/Ctrl+Shift+←/→ moves the column one place (announced in the status
  line; focus stays on its resizer).

## Focus

Roving tabindex: one cell (or group header) is in the tab order; Tabbing into the grid, or
any other way of focusing a cell, makes it the active cell. Focus never falls to `<body>`
because of the grid: after deleting the active row it moves to the next remaining row
(else the previous); if a collapse hides it, to that group's header; if a re-sort moves
the row's DOM node, focus is put back. Buttons inside rows don't take focus on click.

## Conditional formatting (R17)

```ts
const rules: ColorRule<Cue>[] = [
  ...STATUS.map((o) => ({ when: (c) => c.status === o.value, row: o.color })), // color by status
  { when: (c) => c.content.length === 0, cell: { key: "content", color: "orange" } },
];
```

Rules are evaluated per row in order. The first matching `row` rule sets the row
background (`--option-<color>-bg`, text stays `--color-text`); `cell` rules stack (later
wins) and set background + text (`--option-<color>-bg/fg`). Chips keep a faint outline so
they still read as pills on a row of the same color. Selection and range highlight draw on
top. Build the rules from a view's saved rule list (field, operator, value) in the data
layer; keep the array identity stable (`useMemo`). The show's tabs do this with
`gridColorRules` in `src/web/features/views/evaluate.ts` (saved views, CLAUDE.md "Saved
views"), which also lays out `columns` (order, hidden, widths, `frozen`) and the `sort`
from the view.

## Wiring a real table

The real tables are wired in `src/web/features/` (see "Table views" in CLAUDE.md):
`features/cues/CueGrid.tsx` for the cue list, `features/shared/TableGrid.tsx` for the
others. A sketch:

```tsx
const columns = useMemo<Column<Cue>[]>(() => [
  { key: "number", title: "Cue", type: "text", width: 80, frozen: true, getValue: (c) => c.number },
  { key: "description", title: "Description", type: "longtext", width: 260, getValue: (c) => c.description },
  { key: "status", title: "Status", type: "select", options: STATUS, getValue: (c) => c.status },
  {
    key: "content", title: "Content", type: "multilink", width: 240,
    getValue: (c) => c.contentIds.map((id) => ({ id, label: contentById.get(id)?.name ?? "?" })),
    search: (q, cue) => store.searchContent(q, { sceneFirst: cue.sceneId }),
    create: (name, cue) => store.createContent({ name, sceneId: cue.sceneId }), // → PickerItem
  },
], [store, contentById]);
const rules = useMemo(() => colorRulesFor(view), [view]);
const cellDecoration = useCallback(
  (c: Cue, key: string) => (key === "number" ? numberHints.get(c.id) : undefined), // warning / ghost
  [numberHints],
);
const grid = useRef<DataGridHandle>(null); // grid.current?.focusRow(id) from ⌘K / script view

<div style={{ height: "calc(100dvh - 120px)" }}>
  <DataGrid<Cue>
    ref={grid}
    aria-label="Cue list"
    columns={columns}
    rowId={(c) => c.id}
    groups={groupsByScene}          // Unassigned first, then scenes; rows in order_key order
    isSection={(c) => c.isSection}
    sectionLabelKey="description"
    sort={view.sort}
    colorRules={rules}
    cellDecoration={cellDecoration}
    rowHeight={view.rowHeight}
    collapsed={prefs.collapsedScenes}
    onCollapsedChange={(ids) => savePrefs({ collapsedScenes: ids })}
    onActiveRowChange={(id) => setPanelRow(id)}
    extraMenuItems={({ rowId }) => [{ label: "Show in script", onSelect: () => showInScript(rowId) }]}
    onEdit={(id, key, value) => store.updateCue(id, { [key]: toField(key, value) })}
    onInsert={(pos) => store.insertCue(pos)} // key between neighbors; sceneId = pos.groupId
    onMove={(id, pos) => store.moveCue(id, pos)}
    onDelete={(ids) => store.deleteCues(ids)}
    onOpenRow={(id) => openPanel(id)}
    onColumnResize={(key, w) => saveViewWidth(key, w)}
    onError={(err, action) => toast(`Couldn't ${action}`, err)}
  />
</div>
```

Notes for the integration:

- **Optimistic updates.** Apply `onEdit`/`onInsert`/`onMove` to local state immediately
  (then send to the ShowDO). The grid reads values back from `rows`, so a slow round trip
  shows the old value until it lands. `onInsert` may be async; the new row is focused when
  its id appears. Rejections go to `onError`.
- **Neighbors are display neighbors.** `afterRowId`/`beforeRowId` refer to the row next to
  the insert/drop point *as displayed* (possibly sorted). In show order that is also the
  `order_key` neighbor; under a live sort, place the new row by key next to that row.
- **`groupId`** is set on insert/move whenever `groups` is used. For the Unassigned group,
  use a sentinel id and map it to `scene_id = null`.
- **Re-renders.** Rows are memoized on primitives and the row object: a keystroke
  re-renders only the edited row, and a data change only the rows whose objects changed
  (keep unchanged row objects identical, as immutable updates do). Memoize `columns`,
  `groups`/`rows`, `colorRules` and `cellDecoration`; `rowId`/`isSection` may be inline.
- **Remote edits** re-render the affected rows. The row you're in never moves (it's held
  in its slot); other rows re-sort immediately under a live sort. Undo won't overwrite a
  remote change (see Undo).
- **Scroll container.** The grid scrolls internally (both axes) with a sticky header row,
  a sticky group header (always the group of the first rows visible under it) and a frozen
  row-number column. It never widens the page. When the item right under the stuck slot is
  itself a group header (the group above is collapsed or empty, or you're at its end), that
  header labels itself: the stuck header is the previous group's, pushed up so it ends where
  the next one begins. (Sticking the lower header instead drew it over the one above; at
  scrollTop 0 a collapsed or empty first group lost its header, with nothing left to click
  to expand it. Tests: `DataGrid.test.tsx` "a collapsed first group keeps its header",
  `e2e/grid.spec.ts` "stay stuck while scrolling", `e2e/views.spec.ts` "a saved collapse of
  the first notes group".) The stuck header is the only in-flow item in the body (every
  other row is absolutely positioned), so it sits at the body's top and `position: sticky`
  holds it under the column header. jsdom has no layout: test scrolled states in e2e
  (wait on `data-scroll-offset`).

## Scroll memory

The grid neither stores nor decides when to restore; the tab does (`useGridScrollMemory`,
CLAUDE.md "Scroll memory"). The grid only captures and applies a `ScrollPosition`
(`src/web/lib/scrollMemory.ts`).

- **Anchored on rows, not pixels.** `onScrollPositionChange` reports `anchors`: the item
  (`r:<rowId>` or `g:<groupId>`) the view's top edge is in and the three after it, each with
  `at` = its top minus the view's top. A fresh mount re-estimates every auto row's height, so
  the same `scrollTop` would land elsewhere; `scrollRestore` puts the first anchor that's
  still in the layout back at its `at` (`anchorTarget`), else `position.top`. It also sets
  `left`, and makes `position.active` the active cell (focused, no scroll) when that row is
  shown.
- **Before paint.** The restore runs in a layout effect and also writes the virtualizer's
  `scrollOffset`, then re-renders in the same commit, so the first painted frame already has
  the rows at the restored offset (without it, a frame of blank rows until the scroll event).
  For 1 s after, while the rows around get measured, it re-aims at the anchor whenever
  `offsets` change (like `settle`), until you scroll, press a key, click, or the grid
  scrolls to a cell itself.
- **Captured live.** The capture reads the virtualizer's current measurements, not the last
  render's `offsets`: a scroll event can be the virtualizer compensating for a row it just
  measured, before React re-rendered, and the old offsets would put the anchor a few px off
  (it drifted on every round trip).
- One restore per `key`; the consumer changes the key (another view, a filter) to ask for
  another. `position: null` doesn't use the key up (the tab may still be loading).
- Test: `e2e/scroll-memory.spec.ts` (the first painted frame is checked too).

## Row heights

`rowHeight="auto"` (the default; saved views' "Fit to content") lets rows fit their content.

- **Measured, not computed.** Each rendered row registers with the virtualizer's
  `measureElement` (a ResizeObserver), so its real height (the tallest cell) positions the
  rows after it. Rows not rendered yet use `estimateRowHeight` (text length against the
  column width, chips packed into lines; cached per row object and column layout), so the
  scrollbar and far jumps land close before measurement corrects them. Sizes are cached by
  `<mode>:<item key>`: a mode switch never reuses another mode's heights, and a row keeps its
  height across re-sorts. jsdom has no layout, so a 0 px measurement falls back to the
  estimate.
- **One source of positions.** `offsets` (stuck header, drag gaps, `ensureVisible`, the FLIP)
  come from the virtualizer's measurements, in every mode.
- **Scroll stays put** when rows above the view change height: the virtualizer compensates
  (`overflow-anchor: none` on the scroller so the browser doesn't do it twice). A row just
  scrolled to (`focusRow`, ↑/↓) is re-checked for 800 ms while the rows around it get
  measured (`settle`), unless you scroll.
- **Editing.** In an auto row the editor covers its cell and an invisible copy of the draft
  (`.editSizer`) sizes the cell, so the row grows as you type (up to 20 lines, then the
  editor scrolls inside); the virtualizer is told in the same frame (`resizeItem`). In
  every mode, while the draft changes the grid scrolls so the editor's bottom (the caret,
  when it's at the end) stays in view (`editorScrollTarget`); a fixed row's long-text editor
  overlays the rows below (and the group headers) as before.
- Group headers stay 40 px; section rows keep the one-line height.
- Cost: one ResizeObserver entry per rendered row. Measured (production build, desktop
  Chrome, 60 scroll steps top to bottom): `/dev/grid` 5,000 rows, auto 16.5 ms median frame
  (p95 22) vs normal 19.0 (p95 26); a 500-note Notes tab, auto 16.7 (p95 18.7) vs compact
  16.4 (p95 18.6). First rows show in ~250 ms either way.

## Accessibility

`role="grid"` with `row`/`columnheader`/`rowheader`/`gridcell`, `aria-rowindex` (header =
1), `aria-colindex`, `aria-selected`, `aria-readonly`, `aria-sort`, `aria-expanded` on
group rows and toggles, `role="separator"` resizers with `aria-valuenow`, an
`alertdialog` for the multi-row delete confirmation. See Focus for tab order. Icon buttons
have labels ("Open row 12", "Insert row below row 12", "Collapse 105 Scene Five"). The
focus ring uses `--color-focus-ring`.

## Tests

- `ordering.test.ts`, `values.test.ts` (node): sort, slot holds, layout, TSV, parsing, undo.
- `rowHeights.test.ts` (node): line / chip estimates, row height caps, editor scroll target.
- `DataGrid.test.tsx` (jsdom, `pnpm test --project dom`): keyboard, editing, IME, undo/redo
  incl. remote-change skip, live-sort holds, insert, pickers incl. create (once), clipboard
  incl. sections, selection + delete confirmation + focus after delete, group headers as
  rows, sections, context menu, resize, ghosts/warnings, imperative handle, errors, and a
  render-count check.
- `e2e/grid.spec.ts` against `/dev/grid`: editing, insert under live sort (hold, ghost,
  Escape → slide + scroll + focus), drag (within and across groups), picker create,
  collapse + sticky header correctness, keyboard row menu, Tab into the grid, 5,000 rows,
  390 px. The dev page starts in "Fit to content", so these run on measured rows.
- `e2e/row-height.spec.ts` (Notes tab): a long note grows its row, typing inline keeps the
  caret in view, the row panel's note field shows everything, Compact is fixed again, and
  the stuck header / URL jumps / ↓ with tall rows.
