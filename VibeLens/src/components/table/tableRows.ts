// Merges the rows loaded from the database with the unsaved edits, for display in the grid.
// New rows are pinned to the top of the grid so they are visible without scrolling.
import type { Cell } from "../../ipc/types";
import { containsMasked, containsTruncated } from "../grid/cellFormat";
import { rowKeyOf, type PendingState, type RowKey } from "./pendingChanges";

export type RowMeta =
  | { kind: "new"; id: string }
  | {
      kind: "row";
      /** Index into the loaded rows. */
      loaded: number;
      /** Primary-key identity; null when the table has none (read-only). */
      key: RowKey | null;
      pk: Record<string, Cell> | null;
      deleted: boolean;
      /** Names of columns with pending edits. */
      edited: ReadonlySet<string>;
    };

export interface ComposedRows {
  rows: Cell[][];
  meta: RowMeta[];
  /** Number of pinned new rows at the top. */
  newCount: number;
}

const NONE: ReadonlySet<string> = new Set();

/** A primary-key value that cannot identify its row: masked personal data, or a value too large to load. */
export const keyBlocked = (v: Cell): boolean => containsMasked(v) || containsTruncated(v);

/** Why a row whose primary key is `keyBlocked` cannot be edited or deleted here. */
export const KEY_BLOCKED_REASON =
  "This row's primary key is masked personal data (or too large to load), so VibeLens cannot tell the row apart safely: it is read-only here. Turn masking off in the connection's settings to edit it, or use a SQL tab.";

/** The table editor's banner when `n` loaded rows have a `keyBlocked` primary key. */
export function keyBlockedBanner(n: number): string {
  const rows = n === 1 ? "1 row on this page is" : `${n.toLocaleString("en-US")} rows on this page are`;
  return `${rows} read-only: the primary key is masked personal data (or too large to load), so VibeLens cannot tell those rows apart safely. Turn masking off in the connection's settings to edit them, or use a SQL tab.`;
}

export function composeRows(columnNames: readonly string[], pkNames: readonly string[], loaded: readonly Cell[][], pending: PendingState): ComposedRows {
  const rows: Cell[][] = [];
  const meta: RowMeta[] = [];
  for (const ins of pending.inserts) {
    rows.push(columnNames.map((n) => ins.values[n] ?? null));
    meta.push({ kind: "new", id: ins.id });
  }
  const pkIdx = pkNames.map((n) => columnNames.indexOf(n));
  const canKey = pkNames.length > 0 && pkIdx.every((i) => i >= 0);
  for (let i = 0; i < loaded.length; i++) {
    const row = loaded[i];
    if (!canKey) {
      rows.push(row as Cell[]);
      meta.push({ kind: "row", loaded: i, key: null, pk: null, deleted: false, edited: NONE });
      continue;
    }
    const pk: Record<string, Cell> = {};
    pkNames.forEach((n, k) => (pk[n] = row[pkIdx[k]] ?? null));
    // A masked (or cut) key is not the row's identity: it cannot find the row in a WHERE, and two
    // rows can share it. Such a row is read-only (`keyBlocked`).
    if (Object.values(pk).some(keyBlocked)) {
      rows.push(row as Cell[]);
      meta.push({ kind: "row", loaded: i, key: null, pk: null, deleted: false, edited: NONE });
      continue;
    }
    const key = rowKeyOf(pkNames, pk);
    const upd = pending.updates[key];
    let shown = row as Cell[];
    let edited = NONE;
    if (upd) {
      shown = row.slice();
      const set = new Set<string>();
      for (const [name, v] of Object.entries(upd.set)) {
        const ci = columnNames.indexOf(name);
        if (ci >= 0) {
          shown[ci] = v;
          set.add(name);
        }
      }
      edited = set;
    }
    rows.push(shown);
    meta.push({ kind: "row", loaded: i, key, pk, deleted: !!pending.deletes[key], edited });
  }
  return { rows, meta, newCount: pending.inserts.length };
}
