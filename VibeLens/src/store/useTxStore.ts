// Per-tab transaction state of PostgreSQL SQL tabs, shared by the editor toolbar, the tab strip and
// the close guard. Nothing here is persisted: a transaction does not survive the app, and the commit
// mode starts as auto-commit.
import { create } from "zustand";
import type { TabTx } from "../ipc/types";
import { readStorage, writeStorage } from "../components/layout/storage";
import { NO_TX, parseIdleWarnSecs, reconcile, type CommitMode } from "../lib/txState";

export interface TabTxEntry {
  mode: CommitMode;
  tx: TabTx;
  /** When the tab last ran, committed or rolled back something (ms since the epoch). */
  lastActivityMs: number | null;
  /** The connection the session is on, so it can be released after the tab moved away or closed. */
  profileId: string | null;
  database: string | null;
}

const EMPTY: TabTxEntry = { mode: "auto", tx: NO_TX, lastActivityMs: null, profileId: null, database: null };
const IDLE_KEY = "vg.txIdleWarnSecs";

interface TxStore {
  byTab: Record<string, TabTxEntry>;
  /** Warn after this many seconds idle in an open transaction; 0 never warns. */
  idleWarnSecs: number;
  setIdleWarnSecs: (secs: number) => void;
  setMode: (tabId: string, mode: CommitMode) => void;
  /** The engine reported the tab's state. `endedByTab`: the tab itself just committed, rolled back or released. */
  report: (tabId: string, reported: TabTx, where?: { profileId: string; database: string | null }, endedByTab?: boolean) => void;
  touch: (tabId: string) => void;
  /** The user has read "transaction lost". */
  dismissLost: (tabId: string) => void;
  forget: (tabId: string) => void;
}

export const useTxStore = create<TxStore>((set) => ({
  byTab: {},
  idleWarnSecs: parseIdleWarnSecs(readStorage(IDLE_KEY)),
  setIdleWarnSecs: (secs) => {
    writeStorage(IDLE_KEY, String(secs));
    set({ idleWarnSecs: secs });
  },
  setMode: (tabId, mode) => set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...(s.byTab[tabId] ?? EMPTY), mode } } })),
  report: (tabId, reported, where, endedByTab = false) =>
    set((s) => {
      const cur = s.byTab[tabId] ?? EMPTY;
      const tx = reconcile(cur.tx, reported, endedByTab);
      if (tx.state === cur.tx.state && tx.busy === cur.tx.busy && tx.sinceMs === cur.tx.sinceMs && (tx.ended ?? null) === (cur.tx.ended ?? null) && !where) return s;
      return { byTab: { ...s.byTab, [tabId]: { ...cur, tx, profileId: where?.profileId ?? cur.profileId, database: where ? where.database : cur.database } } };
    }),
  touch: (tabId) => set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...(s.byTab[tabId] ?? EMPTY), lastActivityMs: Date.now() } } })),
  dismissLost: (tabId) =>
    set((s) => {
      const cur = s.byTab[tabId];
      return cur?.tx.state === "lost" ? { byTab: { ...s.byTab, [tabId]: { ...cur, tx: NO_TX } } } : s;
    }),
  forget: (tabId) =>
    set((s) => {
      if (!(tabId in s.byTab)) return s;
      const { [tabId]: _gone, ...rest } = s.byTab;
      return { byTab: rest };
    }),
}));

export const selectTabTx = (tabId: string) => (s: TxStore): TabTxEntry => s.byTab[tabId] ?? EMPTY;
