// Runs started next to a SQL tab's main run while that is still going ("Run alongside"). Each is a
// query of its own, on its own PostgreSQL session, with its own result and its own Cancel. Pure
// rules; the engine enforces the real limit (the connection's pool size) and says so when it is hit.
import type { EngineKind, TabTx } from "../ipc/types";
import { holdsTransaction, type CommitMode } from "./txState";

export interface SideRun {
  id: number;
  /** "Run 2", "Run 3", … (the tab's main run is run 1). */
  label: string;
  sql: string;
  readOnly: boolean;
}

/** How many side runs a tab keeps on screen, finished ones included. */
export const MAX_SIDE_RUNS = 4;

/** Why a run cannot be started alongside the one in progress, or `null` when it can. */
export function alongsideBlocked(a: { engine: EngineKind | null | undefined; mode: CommitMode; tx: TabTx; open: number }): string | null {
  if (a.engine !== "postgres") return "Running a second query alongside is available on PostgreSQL connections.";
  // One session holds the transaction, and a statement outside it would not see its changes.
  if (a.mode === "manual" || holdsTransaction(a.tx)) {
    return "This tab runs in one transaction on one session, so its statements run one at a time. Use another tab for a query that should run meanwhile.";
  }
  if (a.open >= MAX_SIDE_RUNS) return `This tab already shows ${MAX_SIDE_RUNS} extra runs. Close one of them first.`;
  return null;
}

export function addSideRun(runs: SideRun[], nextId: number, sql: string, readOnly: boolean): SideRun[] {
  return [...runs, { id: nextId, label: `Run ${nextId + 1}`, sql, readOnly }];
}

export const removeSideRun = (runs: SideRun[], id: number): SideRun[] => runs.filter((r) => r.id !== id);

/** Which result to show after `closed` went away: the main run when it was the one on screen. */
export function shownAfterClose(shown: number | null, closed: number): number | null {
  return shown === closed ? null : shown;
}
