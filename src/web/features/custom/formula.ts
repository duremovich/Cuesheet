// Formula custom fields (R9, R12): user formulas evaluated per row on the client with the
// shared engine (src/shared/formula). A row reads as a formula record whose fields are the
// table's grid columns and custom fields, named by label ("{Pixel width}", "{PPI}") or key
// ("ppi", "custom_key"), case-insensitively; a tab may add a fallback record (a surface's
// storage fields). Links are record sets of the linked records (`{Network}.IP`; `scope.linked`
// reads them). Formula fields may use other formula fields, their own row's or a linked
// record's; a cycle is an error value ("#ERROR: circular reference"), never a hang.
import {
  type CompiledFormula,
  compile,
  dependencies,
  type FormulaError,
  type FormulaRecord,
  isFormulaError,
  qty,
  type RecordSet,
  run,
  type Value,
} from "../../../shared/formula";
import type { CustomFieldRow } from "../../../shared/tables";
import { isPixelSize } from "../../../shared/units";
import type { Column, PickerItem } from "../../components/grid/types";

export const norm = (s: string) => s.trim().toLocaleLowerCase();

const compiled = new Map<string, CompiledFormula | FormulaError>();
/** Compile once per source text (formulas are shared by every row). */
export function compileCached(source: string): CompiledFormula | FormulaError {
  let c = compiled.get(source);
  if (!c) {
    c = compile(source);
    if (compiled.size > 500) compiled.clear();
    compiled.set(source, c);
  }
  return c;
}

/** The field names a formula reads (for "uses" hints and dependency checks). */
export function formulaDependencies(source: string): string[] {
  const c = compileCached(source);
  return isFormulaError(c) ? [] : c.deps;
}

/** The record a link's item stands for; null when it can't be read (then only its name). */
export type LinkedRecord = (item: PickerItem) => FormulaRecord | null;

/** A grid value as a formula value (links become record sets, read through `linked`). */
export function columnValue(
  col: Pick<Column<unknown>, "type">,
  v: unknown,
  linked?: LinkedRecord,
): Value | RecordSet {
  if (v === undefined || v === null || v === "") return null;
  switch (col.type) {
    case "measurement":
      return typeof v === "number" ? qty(v) : null;
    case "pixelsize":
      return isPixelSize(v) ? { w: v.w, h: v.h } : null;
    case "number":
      return typeof v === "number" ? v : null;
    case "checkbox":
      return !!v;
    case "multiselect":
      return Array.isArray(v) ? (v as string[]) : null;
    case "link":
    case "multilink": {
      const items = (Array.isArray(v) ? v : [v]) as PickerItem[];
      return {
        records: items.map(
          (p) =>
            linked?.(p) ?? {
              label: p.label,
              get: (name: string) => (norm(name) === "name" ? p.label : undefined),
            },
        ),
        ...(col.type === "link" ? { one: true } : {}),
      };
    }
    case "attachment":
      return Array.isArray(v) ? v.length : null;
    case "formula":
      return v as Value;
    default:
      return typeof v === "string" || typeof v === "number" || typeof v === "boolean"
        ? v
        : String(v);
  }
}

export interface FormulaScope<V> {
  /** Every column of the row's table (core columns and custom field columns). */
  columns: readonly Column<V>[];
  /** Formula custom fields by column key (so they can reference each other). */
  formulas: ReadonlyMap<string, CustomFieldRow>;
  /** Names the columns don't cover (e.g. a surface's `pixel_width`). */
  fallback?: ((v: V) => FormulaRecord) | undefined;
  /** A row's id: a formula reaching itself again on the same row is a cycle. */
  rowId: (v: V) => string;
  /** The record behind an item of link column `key` (`{Region of}.Width`). */
  linked: (key: string, item: PickerItem) => FormulaRecord | null;
}

export const hidden: FormulaError = {
  error: "Sensitive fields can't be used in formulas",
  code: "#HIDDEN",
};
/** Formulas reading formulas (a long chain of linked rows would overflow the stack). */
const MAX_DEPTH = 100;
const circular: FormulaError = {
  error: "Circular reference between formula fields",
  code: "#ERROR",
};

const tooDeep: FormulaError = {
  error: `Formula fields read each other through more than ${MAX_DEPTH} steps`,
  code: "#DEPTH",
};

/** Formula field + row being evaluated up the stack, across tables. */
const evaluating = new Set<string>();

/**
 * Evaluate the formula field `field` for row `v`. A cycle, through this row's fields or
 * linked records, yields an error value; so does a chain of over MAX_DEPTH formulas.
 */
export function evaluateFormulaField<V>(
  scope: FormulaScope<V>,
  field: CustomFieldRow,
  v: V,
): Value {
  const source = field.options.formula ?? "";
  if (!source.trim()) return null;
  const f = compileCached(source);
  if (isFormulaError(f)) return f;
  const here = `${field.id}|${scope.rowId(v)}`;
  if (evaluating.has(here)) return circular;
  if (evaluating.size >= MAX_DEPTH) return tooDeep;
  evaluating.add(here);
  try {
    return run(f, rowRecord(scope, v));
  } finally {
    evaluating.delete(here);
  }
}

/** Row `v` as a formula record over the scope's columns. */
export function rowRecord<V>(scope: FormulaScope<V>, v: V): FormulaRecord {
  const byName = nameIndex(scope.columns);
  const fallback = scope.fallback?.(v);
  return {
    get(name) {
      const col = byName.get(norm(name));
      if (col) {
        // Sensitive fields (passwords) are never formula inputs.
        if (col.masked) return hidden;
        const formula = scope.formulas.get(col.key);
        if (formula) return evaluateFormulaField(scope, formula, v);
        return columnValue(col, col.getValue(v), (item) => scope.linked(col.key, item));
      }
      return fallback?.get(name);
    },
  };
}

const indexCache = new WeakMap<object, Map<string, Column<unknown>>>();
/** Column by lowercased title, key, and a custom column's bare key. First wins. */
export function nameIndex<V>(
  columns: readonly Column<V>[] | ReadonlyMap<string, Column<V>>,
): Map<string, Column<V>> {
  let m = indexCache.get(columns) as Map<string, Column<V>> | undefined;
  if (m) return m;
  m = new Map();
  for (const c of columns.values()) {
    for (const n of [c.title, c.key, c.key.startsWith("custom.") ? c.key.slice(7) : ""]) {
      const k = norm(n);
      if (k && !m.has(k)) m.set(k, c);
    }
  }
  indexCache.set(columns, m as Map<string, Column<unknown>>);
  return m;
}

/** Does this formula read a linked record's field (then it depends on other rows)? */
export function readsLinks(source: string): boolean {
  return formulaDependencies(source).some((d) => d.includes("."));
}

export { dependencies };
