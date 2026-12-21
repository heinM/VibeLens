// Quick filter over the rows a result already holds: pure matching, no query and no IPC.
import type { Cell, ColumnMeta } from "../../ipc/types";
import { cellKind, displayText, isMaskedCell } from "./cellFormat";

export interface RowFilter {
  /** Lower-cased text a cell must contain. Never empty. */
  needle: string;
  /** Column indexes to look in (`column:text`), or null for every column. */
  cols: number[] | null;
}

/**
 * Reads the filter box. `text` is matched against every column; `name:text` only against the
 * column(s) called `name` (case-insensitive, exact). A prefix that is not a column name is part of
 * the text, so `12:30` and `http://x` are searched for as typed. Null means "no filter": the box is
 * empty, or holds a column name with nothing after it yet.
 */
export function parseFilter(text: string, columns: readonly ColumnMeta[]): RowFilter | null {
  const t = text.trim();
  if (!t) return null;
  const colon = t.indexOf(":");
  if (colon > 0) {
    const name = t.slice(0, colon).trim().toLowerCase();
    const cols: number[] = [];
    columns.forEach((c, i) => {
      if (c.name.toLowerCase() === name) cols.push(i);
    });
    if (cols.length > 0) {
      const needle = t.slice(colon + 1).trim().toLowerCase();
      return needle ? { needle, cols } : null;
    }
  }
  return { needle: t.toLowerCase(), cols: null };
}

// JSON cells are stringified once (rows are immutable once streamed in), already lower-cased.
const jsonSearchCache = new WeakMap<object, string>();
/** A masked leaf inside JSON adds nothing to the searchable text: not its kind, not its hint. */
const searchReplacer = (_key: string, v: unknown) => (isMaskedCell(v) ? "" : v);

/**
 * The lower-cased text a cell is searched by, or null when the cell can never match. It is what the
 * grid shows, with two differences: long text and JSON are searched in full, not only the part that
 * fits the cell, and masked personal data has no searchable text at all. The hidden value is not in
 * the webview; the chip's kind and hint are, and matching on those would let a filter sort masked
 * rows by what they hold ("which rows have an @example.com address"), so they are left out too.
 */
export function searchText(cell: Cell): string | null {
  switch (cellKind(cell)) {
    case "masked":
      return null;
    case "text":
      return (cell as string).toLowerCase();
    case "json": {
      const obj = cell as object;
      let s = jsonSearchCache.get(obj);
      if (s === undefined) {
        try {
          s = (JSON.stringify(obj, searchReplacer) ?? "").toLowerCase();
        } catch {
          s = "";
        }
        jsonSearchCache.set(obj, s);
      }
      return s;
    }
    default:
      // NULL, booleans, numbers, bytes and cut values: exactly the text in the cell.
      return displayText(cell).toLowerCase();
  }
}

export function cellMatches(cell: Cell, needle: string): boolean {
  const s = searchText(cell);
  return s !== null && s.includes(needle);
}

export function rowMatches(row: readonly Cell[], filter: RowFilter): boolean {
  if (filter.cols) {
    for (const c of filter.cols) if (cellMatches(row[c] ?? null, filter.needle)) return true;
    return false;
  }
  for (let c = 0; c < row.length; c++) if (cellMatches(row[c] ?? null, filter.needle)) return true;
  return false;
}

/**
 * Appends to `out` the indexes of the rows in [from, to) that match. Called in slices by
 * `useRowFilter` so a pass over a large result never holds up typing.
 */
export function scanRows(rows: readonly (readonly Cell[])[], from: number, to: number, filter: RowFilter, out: number[]): void {
  const end = Math.min(to, rows.length);
  for (let r = from; r < end; r++) {
    const row = rows[r];
    if (row && rowMatches(row, filter)) out.push(r);
  }
}

/** The whole pass at once (tests, small results). */
export function filterRowIndexes(rows: readonly (readonly Cell[])[], filter: RowFilter): number[] {
  const out: number[] = [];
  scanRows(rows, 0, rows.length, filter, out);
  return out;
}
