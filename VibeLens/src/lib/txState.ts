// What a SQL tab knows about the transaction its PostgreSQL session holds, and every decision the
// UI takes from it: the badge, the idle warning, what a close prompt says, what is sent with a run.
// Pure of React and IPC so the rules are unit-tested; the Rust engine is the source of truth for the
// state itself (`TabTx`, sent after every run and by `pg_tab_status`).
import type { EngineKind, PgProxyMode, TabTx } from "../ipc/types";

export type CommitMode = "auto" | "manual";

export const NO_TX: TabTx = { state: "none", sinceMs: null, busy: false };

/** The tab's session is inside a transaction that only Commit or Rollback ends. */
export const holdsTransaction = (tx: TabTx): boolean => tx.state === "open" || tx.state === "aborted";

/**
 * What the tab should believe after the engine reported `reported`.
 *
 * The one case that is not "believe the engine": the tab had a transaction and the engine now knows
 * of none, although nothing the tab did ended it. The session went away (the connection was closed,
 * or dialed again after a network loss), and the transaction with it. That becomes "lost", which
 * stays until the user dismisses it, so a tab never carries on as if the transaction were still open.
 */
export function reconcile(known: TabTx, reported: TabTx, endedByTab = false): TabTx {
  if (reported.state === "lost") return { ...NO_TX, state: "lost", ended: reported.ended ?? null };
  if (reported.state === "none") {
    if (known.state === "lost") return known;
    // The engine says how the transaction ended (a cancel settled after the run had reported, or
    // the script's own COMMIT went through before the cancel): that is not a loss.
    if (reported.ended) return NO_TX;
    if (holdsTransaction(known) && !endedByTab) {
      // Gone while a statement or a cancel was still in flight on it: what that statement did is
      // not known here, so "nothing was committed" cannot be said.
      return { ...NO_TX, state: "lost", ended: known.busy ? "unknown" : null };
    }
    return NO_TX;
  }
  // `ended` belongs to the report it came with (see `endedNotice`), not to the state that is kept.
  return { state: reported.state, sinceMs: reported.sinceMs, busy: reported.busy };
}

export interface TxNotice {
  title: string;
  detail: string;
  tone: "info" | "error";
}

/**
 * What to tell the user when the engine reports how the tab's transaction ended in a run that was
 * cancelled, or `null`. Only for a tab that had a transaction: the report is about that one.
 */
export function endedNotice(known: TabTx, reported: TabTx): TxNotice | null {
  if (!holdsTransaction(known) || reported.state === "lost") return null;
  switch (reported.ended) {
    case "committed":
      return { title: "The transaction was committed", detail: "COMMIT had completed before the run was cancelled. Everything in the transaction up to it is permanent.", tone: "info" };
    case "rolledBack":
      return { title: "The transaction was rolled back", detail: "ROLLBACK had completed before the run was cancelled. Nothing in the transaction was committed.", tone: "info" };
    case "commitUnknown":
      return { title: "The commit may or may not have gone through", detail: "The run was cancelled while COMMIT was still waiting for the server. Check the data before you repeat the work.", tone: "error" };
    case "unknown":
      return { title: "The transaction is no longer open", detail: "It ended while the run was being cancelled, and the server did not say how. Check the data before you repeat the work.", tone: "error" };
    default:
      return null;
  }
}

/** Sent with every run of a PostgreSQL SQL tab (`PgTab` in the engine). */
export function tabRunArgs(tabId: string, mode: CommitMode, tx: TabTx): { key: string; manual: boolean; expectOpen: boolean } {
  return { key: tabId, manual: mode === "manual", expectOpen: holdsTransaction(tx) };
}

export interface TxBadge {
  label: string;
  tone: "open" | "aborted" | "lost";
  title: string;
}

/** The badge on the tab and in the editor toolbar; `null` when there is nothing to show. */
export function txBadge(tx: TabTx): TxBadge | null {
  switch (tx.state) {
    case "open":
      return { label: "Transaction open", tone: "open", title: "This tab has an open transaction. Nothing in it is saved until you commit; other sessions cannot see it, and it holds its locks until it ends." };
    case "aborted":
      return { label: "Transaction failed", tone: "aborted", title: "A statement in this tab's transaction failed. The server refuses everything until the transaction is rolled back." };
    case "lost":
      return { label: "Transaction lost", tone: "lost", title: lostMessage(tx) };
    default:
      return null;
  }
}

export const LOST_MESSAGE = "The connection was lost while this tab had an open transaction. The transaction is gone and nothing in it was committed. Run the statements again to redo the work.";
/** The engine's words when a COMMIT was in flight as the session went (`COMMIT_UNKNOWN` in `pg/session.rs`). */
export const COMMIT_UNKNOWN_MESSAGE = "The connection was lost while the transaction was being committed. It may or may not have been committed; check the data before you repeat the work.";
const LOST_UNKNOWN_MESSAGE = "The connection was lost while a statement was still running in this tab's transaction. The transaction is gone. If that statement was a COMMIT it may have gone through; check the data before you repeat the work.";

/** What the tab says about a lost transaction: never "nothing was committed" when a COMMIT may have gone through. */
export function lostMessage(tx: TabTx): string {
  if (tx.ended === "commitUnknown") return COMMIT_UNKNOWN_MESSAGE;
  if (tx.ended === "unknown") return LOST_UNKNOWN_MESSAGE;
  return LOST_MESSAGE;
}

/** Why manual commit cannot be chosen for this connection, or `null` when it can. */
export function manualCommitUnavailable(
  profile: { engine: EngineKind; pg?: { pgproxy?: { mode: PgProxyMode } | null } | null } | null | undefined,
): string | null {
  if (!profile) return "Choose a connection first.";
  if (profile.engine !== "postgres") return "Manual commit is available on PostgreSQL connections.";
  if (profile.pg?.pgproxy?.mode === "shunt") {
    return "Manual commit is not available on this connection: its PGProxy runs in shunt mode, which refuses BEGIN, COMMIT and ROLLBACK, so every statement commits on its own.";
  }
  return null;
}

/** Why the commit mode cannot be changed right now, or `null`. A mode switch never ends a transaction by itself. */
export function modeSwitchBlocked(tx: TabTx): string | null {
  return holdsTransaction(tx) ? "Commit or roll back the open transaction before changing the commit mode." : null;
}

// ---- idle in transaction ----------------------------------------------------------------------

export const IDLE_WARN_CHOICES: { secs: number; label: string }[] = [
  { secs: 60, label: "1 minute" },
  { secs: 300, label: "5 minutes" },
  { secs: 900, label: "15 minutes" },
  { secs: 1800, label: "30 minutes" },
  { secs: 0, label: "Never" },
];
export const DEFAULT_IDLE_WARN_SECS = 300;

/** A stored preference back to one of the offered values (anything else is the default). */
export function parseIdleWarnSecs(raw: string | null): number {
  const n = raw === null ? NaN : Number(raw);
  return IDLE_WARN_CHOICES.some((c) => c.secs === n) ? n : DEFAULT_IDLE_WARN_SECS;
}

export function formatIdle(secs: number): string {
  if (secs < 60) return `${Math.max(1, Math.floor(secs))} seconds`;
  const m = Math.floor(secs / 60);
  if (m < 60) return m === 1 ? "1 minute" : `${m} minutes`;
  const h = Math.floor(m / 60);
  return h === 1 ? "1 hour" : `${h} hours`;
}

/**
 * The warning for a transaction nobody has touched for `thresholdSecs` (0 = never warn). Idle open
 * transactions hold their locks and stop vacuum from cleaning up behind them.
 */
export function idleWarning(tx: TabTx, lastActivityMs: number | null, nowMs: number, thresholdSecs: number): string | null {
  if (!holdsTransaction(tx) || tx.busy || thresholdSecs <= 0) return null;
  const since = lastActivityMs ?? tx.sinceMs;
  if (since === null) return null;
  const idle = (nowMs - since) / 1000;
  if (idle < thresholdSecs) return null;
  return `This transaction has been open and idle for ${formatIdle(idle)}. It keeps its locks and stops the server cleaning up old rows until you commit or roll back.`;
}

// ---- closing --------------------------------------------------------------------------------

export interface ClosePrompt {
  title: string;
  body: string;
  confirmText: string;
}

/** What to ask before closing a tab, or `null` when it can just close. */
export function closePrompt(tabTitle: string, dirty: boolean, tx: TabTx): ClosePrompt | null {
  if (holdsTransaction(tx)) {
    const unsaved = dirty ? " Its text also has changes that have not been saved." : "";
    return {
      title: "Roll back the open transaction?",
      body: `“${tabTitle}” has an open transaction. Closing the tab rolls it back: nothing in it is committed.${unsaved} To keep the work, cancel and commit first.`,
      confirmText: "Roll back and close",
    };
  }
  if (dirty) {
    return { title: "Discard unsaved changes?", body: `“${tabTitle}” has changes that have not been saved. Closing it will lose them.`, confirmText: "Discard" };
  }
  return null;
}

/** How many of `tabIds` have an open transaction (reported to the quit guard). */
export function countOpenTransactions(tabIds: string[], byTab: Record<string, { tx: TabTx } | undefined>): number {
  return tabIds.reduce((n, id) => n + (byTab[id] && holdsTransaction(byTab[id]!.tx) ? 1 : 0), 0);
}
