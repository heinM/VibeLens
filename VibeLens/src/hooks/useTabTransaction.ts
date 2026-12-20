// A PostgreSQL SQL tab's side of its kept session: what is sent with a run, Commit and Rollback, the
// status check that notices a transaction lost while the tab sat idle, and letting the session go when
// the tab closes or moves to another connection. The rules themselves are in `lib/txState.ts`.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, asError } from "../ipc/commands";
import type { ConnectionProfile, ErrorPayload, PgTabArgs, TabTx } from "../ipc/types";
import { NO_TX, endedNotice, holdsTransaction, idleWarning, manualCommitUnavailable, modeSwitchBlocked, tabRunArgs, type CommitMode } from "../lib/txState";
import { selectTabTx, useTxStore } from "../store/useTxStore";
import { showToast } from "../components/grid/toast";

/** How often a tab with an open transaction asks whether its session is still there. No round trip to the server. */
const STATUS_POLL_MS = 3000;

/**
 * Passes the engine's report to the store. When the report says how the tab's transaction ended in a
 * cancelled run (a COMMIT that had completed, or one that may or may not have), the user is told that
 * first: the tab must never fall back on "nothing was committed" for it.
 */
function reportTx(tabId: string, reported: TabTx, where?: { profileId: string; database: string | null }, endedByTab = false): void {
  const notice = endedNotice(selectTabTx(tabId)(useTxStore.getState()).tx, reported);
  if (notice) showToast({ title: notice.title, detail: notice.detail, tone: notice.tone, durationMs: 12_000 });
  useTxStore.getState().report(tabId, reported, where, endedByTab);
}

export interface TabTransaction {
  /** False for every engine but PostgreSQL: nothing below applies and nothing is rendered. */
  supported: boolean;
  mode: CommitMode;
  tx: TabTx;
  /** Why manual commit cannot be chosen on this connection, or null. */
  manualUnavailable: string | null;
  /** Why the mode cannot be changed right now, or null. */
  modeBlocked: string | null;
  setMode: (mode: CommitMode) => void;
  /** What to send with a run, and where its transaction report goes; undefined for other engines. */
  runArgs: () => { tab: PgTabArgs; onTransaction: (status: TabTx) => void } | undefined;
  /** Commits or rolls back. Resolves with the error to show, `confirm_required` included, or null. */
  end: (commit: boolean, confirmed?: boolean) => Promise<ErrorPayload | null>;
  ending: boolean;
  idleWarning: string | null;
  dismissLost: () => void;
}

export function useTabTransaction(tabId: string, profile: ConnectionProfile | null | undefined, database: string | null, running: boolean): TabTransaction {
  const entry = useTxStore(selectTabTx(tabId));
  const idleWarnSecs = useTxStore((s) => s.idleWarnSecs);
  const [ending, setEnding] = useState(false);
  const endingRef = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const supported = profile?.engine === "postgres";
  const profileId = profile?.id ?? null;
  const holds = holdsTransaction(entry.tx);
  // Bumped whenever the tab itself starts or finishes something on its session. A status answer
  // that was asked for before the bump describes a moment that is over (for example "open", just
  // before a commit; or "nothing", just after one) and is thrown away.
  const opSeq = useRef(0);
  const runningRef = useRef(running);
  runningRef.current = running;

  // On mount, and whenever the tab points at another connection: let go of what it kept on the old
  // one (the engine rolls an open transaction back), then adopt whatever the engine holds for it on
  // the new one. The latter matters after a reload of the UI, which forgets but does not close.
  const whereRef = useRef<{ profileId: string; database: string | null } | null>(null);
  useEffect(() => {
    const prev = whereRef.current;
    if (prev && (prev.profileId !== profileId || prev.database !== database)) {
      const held = holdsTransaction(selectTabTx(tabId)(useTxStore.getState()).tx);
      void api.pgTabRelease(prev.profileId, prev.database, tabId).catch(() => undefined);
      opSeq.current++;
      useTxStore.getState().report(tabId, NO_TX, undefined, true);
      // Never without saying so.
      if (held) showToast({ title: "The open transaction was rolled back", detail: "This tab was moved to another connection or database, so the transaction it had open on the previous one was rolled back. Nothing in it was committed.", tone: "info", durationMs: 8000 });
    }
    whereRef.current = supported && profileId ? { profileId, database } : null;
    if (!supported || !profileId) return;
    let stale = false;
    const seq = opSeq.current;
    api
      .pgTabStatus(profileId, database, tabId)
      .then((st) => {
        if (!stale && seq === opSeq.current) reportTx(tabId, st, { profileId, database });
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [tabId, supported, profileId, database]);

  // The tab is closed (the pane unmounts): release the session and forget the tab.
  useEffect(
    () => () => {
      const w = whereRef.current;
      if (w) void api.pgTabRelease(w.profileId, w.database, tabId).catch(() => undefined);
      useTxStore.getState().forget(tabId);
    },
    [tabId],
  );

  // While a transaction is open: notice a session that died under it, and keep the idle clock moving.
  useEffect(() => {
    if (!supported || !profileId || !holds) return;
    const t = window.setInterval(() => {
      setNow(Date.now());
      // A run or a commit reports the state itself when it ends; asking in between would race it.
      if (runningRef.current || endingRef.current) return;
      const seq = opSeq.current;
      api
        .pgTabStatus(profileId, database, tabId)
        .then((st) => {
          if (seq === opSeq.current && !runningRef.current && !endingRef.current) reportTx(tabId, st);
        })
        .catch(() => undefined);
    }, STATUS_POLL_MS);
    return () => window.clearInterval(t);
  }, [supported, profileId, database, tabId, holds]);

  const runArgs = useCallback(() => {
    if (!supported || !profileId) return undefined;
    const cur = selectTabTx(tabId)(useTxStore.getState());
    opSeq.current++;
    useTxStore.getState().touch(tabId);
    return {
      tab: tabRunArgs(tabId, cur.mode, cur.tx),
      // A run can end the transaction itself (a typed COMMIT or ROLLBACK), so "none" is believed.
      onTransaction: (status: TabTx) => {
        opSeq.current++;
        reportTx(tabId, status, { profileId, database }, true);
        useTxStore.getState().touch(tabId);
      },
    };
  }, [supported, profileId, database, tabId]);

  const end = useCallback(
    async (commit: boolean, confirmed = false): Promise<ErrorPayload | null> => {
      if (!profileId) return null;
      opSeq.current++;
      endingRef.current = true;
      setEnding(true);
      try {
        const st = await api.pgTabEnd({ profileId, database, key: tabId, commit, confirmed });
        useTxStore.getState().report(tabId, st, { profileId, database }, true);
        useTxStore.getState().touch(tabId);
        return null;
      } catch (e) {
        const err = asError(e);
        // Whatever went wrong, show what the engine holds now: still open, rolled back by a failed
        // commit, or gone with its session.
        if (err.code !== "confirm_required") {
          const lost = err.code === "not_connected";
          // A session that went while COMMIT was in flight comes back as "lost" with `ended:
          // "commitUnknown"`, and the banner then says so instead of "nothing was committed".
          await api
            .pgTabStatus(profileId, database, tabId)
            .then((st) => useTxStore.getState().report(tabId, lost && st.state === "none" ? { ...NO_TX, state: "lost" } : st, undefined, !lost))
            .catch(() => undefined);
        }
        return err;
      } finally {
        opSeq.current++;
        endingRef.current = false;
        setEnding(false);
      }
    },
    [profileId, database, tabId],
  );

  const setMode = useCallback((mode: CommitMode) => useTxStore.getState().setMode(tabId, mode), [tabId]);
  const dismissLost = useCallback(() => {
    // Also clears the engine's own marker, so the next run starts from nothing instead of being refused.
    if (profileId) void api.pgTabRelease(profileId, database, tabId).catch(() => undefined);
    opSeq.current++;
    useTxStore.getState().dismissLost(tabId);
  }, [profileId, database, tabId]);

  return {
    supported,
    mode: supported ? entry.mode : "auto",
    tx: supported ? entry.tx : NO_TX,
    manualUnavailable: manualCommitUnavailable(profile),
    modeBlocked: modeSwitchBlocked(entry.tx),
    setMode,
    runArgs,
    end,
    ending,
    idleWarning: supported ? idleWarning(entry.tx, entry.lastActivityMs, now, idleWarnSecs) : null,
    dismissLost,
  };
}
