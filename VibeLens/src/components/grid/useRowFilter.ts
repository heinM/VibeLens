// Runs a quick filter over a result's row buffer in short slices, so typing and scrolling stay
// responsive on results of 100k+ rows, and picks up rows that stream in while a filter is set.
import { useEffect, useRef, useState } from "react";
import type { Cell } from "../../ipc/types";
import { scanRows, type RowFilter } from "./resultFilter";

/** How long one slice may run before it yields to the event loop. */
const SLICE_MS = 10;
/** Rows scanned between looks at the clock. */
const SLICE_ROWS = 1000;

export interface RowFilterResult {
  /** The filter these indexes answer. While a new filter is still being scanned this is the previous one. */
  filter: RowFilter;
  /** Indexes into the row buffer of the matching rows, ascending. */
  indexes: number[];
  /** Rows of the buffer looked at so far. */
  scanned: number;
}

/**
 * `result` is null when no filter is set, or while the first pass of a filter has not finished and
 * there is no earlier one to keep showing. `pending` is true until `result` covers every loaded row
 * of the current filter.
 */
export function useRowFilter(rows: Cell[][], rowCount: number, filter: RowFilter | null): { result: RowFilterResult | null; pending: boolean } {
  const [result, setResult] = useState<RowFilterResult | null>(null);
  const work = useRef<RowFilterResult | null>(null);

  useEffect(() => {
    if (!filter) {
      work.current = null;
      setResult(null);
      return;
    }
    // Same filter and more rows (a running query): only the new tail is scanned.
    if (work.current?.filter !== filter) work.current = { filter, indexes: [], scanned: 0 };
    const w = work.current;
    let timer: number | undefined;
    const step = () => {
      const started = performance.now();
      while (w.scanned < rowCount && performance.now() - started < SLICE_MS) {
        const to = Math.min(rowCount, w.scanned + SLICE_ROWS);
        scanRows(rows, w.scanned, to, filter, w.indexes);
        w.scanned = to;
      }
      if (w.scanned < rowCount) timer = window.setTimeout(step, 0);
      // A fresh array each time: the grid's rows are derived from its identity.
      else setResult({ filter, indexes: w.indexes.slice(), scanned: w.scanned });
    };
    timer = window.setTimeout(step, 0);
    return () => window.clearTimeout(timer);
  }, [rows, rowCount, filter]);

  if (!filter) return { result: null, pending: false };
  return { result, pending: result?.filter !== filter || result.scanned < rowCount };
}
