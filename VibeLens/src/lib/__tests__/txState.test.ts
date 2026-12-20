import { describe, expect, it } from "vitest";
import type { TabTx } from "../../ipc/types";
import {
  DEFAULT_IDLE_WARN_SECS,
  NO_TX,
  closePrompt,
  COMMIT_UNKNOWN_MESSAGE,
  LOST_MESSAGE,
  countOpenTransactions,
  endedNotice,
  lostMessage,
  formatIdle,
  holdsTransaction,
  idleWarning,
  manualCommitUnavailable,
  modeSwitchBlocked,
  parseIdleWarnSecs,
  reconcile,
  tabRunArgs,
  txBadge,
} from "../txState";

const open: TabTx = { state: "open", sinceMs: 1_000, busy: false };
const aborted: TabTx = { state: "aborted", sinceMs: 1_000, busy: false };
const lost: TabTx = { state: "lost", sinceMs: null, busy: false };

describe("reconcile", () => {
  it("believes the engine about an open or aborted transaction", () => {
    expect(reconcile(NO_TX, open)).toEqual(open);
    expect(reconcile(open, aborted)).toEqual(aborted);
    expect(reconcile(aborted, { ...open, busy: true })).toEqual({ ...open, busy: true });
  });

  it("turns a transaction that vanished without the tab ending it into lost", () => {
    // The connection was closed or dialed again: the engine knows of no session for the tab.
    expect(reconcile(open, NO_TX).state).toBe("lost");
    expect(reconcile(aborted, NO_TX).state).toBe("lost");
  });

  it("accepts none after the tab itself committed, rolled back or ran COMMIT", () => {
    expect(reconcile(open, NO_TX, true)).toEqual(NO_TX);
    expect(reconcile(aborted, NO_TX, true)).toEqual(NO_TX);
  });

  it("keeps lost until it is dismissed, whatever a later status check says", () => {
    expect(reconcile(open, lost).state).toBe("lost");
    expect(reconcile(lost, NO_TX).state).toBe("lost");
    expect(reconcile(lost, NO_TX, true).state).toBe("lost");
    // A new transaction after the loss replaces it.
    expect(reconcile(lost, open)).toEqual(open);
  });

  it("stays none when nothing was and nothing is open", () => {
    expect(reconcile(NO_TX, NO_TX)).toEqual(NO_TX);
  });
});

describe("tabRunArgs", () => {
  it("says whether the tab is in manual mode and whether it believes a transaction is open", () => {
    expect(tabRunArgs("t1", "auto", NO_TX)).toEqual({ key: "t1", manual: false, expectOpen: false });
    expect(tabRunArgs("t1", "manual", NO_TX)).toEqual({ key: "t1", manual: true, expectOpen: false });
    expect(tabRunArgs("t1", "manual", open)).toEqual({ key: "t1", manual: true, expectOpen: true });
    // Aborted still means "my session": the engine must not start a new one silently.
    expect(tabRunArgs("t1", "auto", aborted).expectOpen).toBe(true);
    // A lost transaction is not expected to be there any more.
    expect(tabRunArgs("t1", "manual", lost).expectOpen).toBe(false);
  });
});

describe("badge", () => {
  it("is shown for open, failed and lost transactions only", () => {
    expect(txBadge(NO_TX)).toBeNull();
    expect(txBadge(open)?.label).toBe("Transaction open");
    expect(txBadge(aborted)?.tone).toBe("aborted");
    expect(txBadge(aborted)?.title).toContain("rolled back");
    expect(txBadge(lost)?.title).toMatch(/nothing in it was committed/);
    expect(holdsTransaction(lost)).toBe(false);
  });
});

describe("manual commit availability", () => {
  it("is offered on PostgreSQL, except through a PGProxy in shunt mode", () => {
    expect(manualCommitUnavailable({ engine: "postgres", pg: undefined })).toBeNull();
    expect(manualCommitUnavailable({ engine: "postgres", pg: { pgproxy: { mode: "blocking" } } })).toBeNull();
    expect(manualCommitUnavailable({ engine: "postgres", pg: { pgproxy: { mode: "shunt" } } })).toContain("shunt mode");
    expect(manualCommitUnavailable({ engine: "mysql", pg: undefined })).toContain("PostgreSQL");
    expect(manualCommitUnavailable(null)).not.toBeNull();
  });

  it("cannot be switched while a transaction is open", () => {
    expect(modeSwitchBlocked(NO_TX)).toBeNull();
    expect(modeSwitchBlocked(lost)).toBeNull();
    expect(modeSwitchBlocked(open)).toContain("Commit or roll back");
    expect(modeSwitchBlocked(aborted)).not.toBeNull();
  });
});

describe("idle warning", () => {
  const at = (secs: number) => 1_000 + secs * 1000;

  it("appears once the transaction has been idle for the chosen time", () => {
    expect(idleWarning(open, 1_000, at(299), 300)).toBeNull();
    expect(idleWarning(open, 1_000, at(300), 300)).toContain("idle for 5 minutes");
    expect(idleWarning(aborted, 1_000, at(3600), 300)).toContain("1 hour");
  });

  it("counts from the last activity, falling back to when the transaction opened", () => {
    expect(idleWarning(open, at(200), at(400), 300)).toBeNull();
    expect(idleWarning(open, null, at(301), 300)).not.toBeNull();
  });

  it("is silent without a transaction, while a statement runs, and when turned off", () => {
    expect(idleWarning(NO_TX, 1_000, at(9999), 300)).toBeNull();
    expect(idleWarning(lost, 1_000, at(9999), 300)).toBeNull();
    expect(idleWarning({ ...open, busy: true }, 1_000, at(9999), 300)).toBeNull();
    expect(idleWarning(open, 1_000, at(9999), 0)).toBeNull();
  });

  it("reads the stored preference, falling back to the default", () => {
    expect(parseIdleWarnSecs("900")).toBe(900);
    expect(parseIdleWarnSecs("0")).toBe(0);
    expect(parseIdleWarnSecs(null)).toBe(DEFAULT_IDLE_WARN_SECS);
    expect(parseIdleWarnSecs("17")).toBe(DEFAULT_IDLE_WARN_SECS);
    expect(parseIdleWarnSecs("soon")).toBe(DEFAULT_IDLE_WARN_SECS);
    expect(formatIdle(45)).toBe("45 seconds");
    expect(formatIdle(60)).toBe("1 minute");
  });
});

describe("closing a tab", () => {
  it("closes straight away when there is nothing to lose", () => {
    expect(closePrompt("q.sql", false, NO_TX)).toBeNull();
    expect(closePrompt("q.sql", false, lost)).toBeNull();
  });

  it("asks about unsaved text as before", () => {
    expect(closePrompt("q.sql", true, NO_TX)?.title).toBe("Discard unsaved changes?");
  });

  it("says an open transaction will be rolled back, and mentions unsaved text too", () => {
    const p = closePrompt("q.sql", false, open)!;
    expect(p.title).toBe("Roll back the open transaction?");
    expect(p.body).toContain("nothing in it is committed");
    expect(p.confirmText).toBe("Roll back and close");
    expect(closePrompt("q.sql", true, aborted)!.body).toContain("have not been saved");
  });

  it("counts the tabs with an open transaction for the quit guard", () => {
    const byTab = { a: { tx: open }, b: { tx: NO_TX }, c: { tx: aborted }, d: { tx: lost } };
    expect(countOpenTransactions(["a", "b", "c", "d", "e"], byTab)).toBe(2);
    // A closed tab's entry does not count.
    expect(countOpenTransactions(["b"], byTab)).toBe(0);
  });
});

describe("a transaction that ended in a cancelled run", () => {
  const busy: TabTx = { ...open, busy: true };

  it("is not lost when the engine says how it ended", () => {
    // `COMMIT; <long query>` cancelled during the query: the COMMIT went through.
    expect(reconcile(busy, { ...NO_TX, ended: "committed" })).toEqual(NO_TX);
    expect(reconcile(open, { ...NO_TX, ended: "commitUnknown" })).toEqual(NO_TX);
    expect(reconcile(open, { ...NO_TX, ended: "rolledBack" })).toEqual(NO_TX);
  });

  it("tells the user what happened to the work, and never that nothing was committed when a COMMIT may have gone through", () => {
    const committed = endedNotice(open, { ...NO_TX, ended: "committed" });
    expect(committed?.title).toBe("The transaction was committed");
    expect(committed?.detail).toContain("permanent");
    const unknown = endedNotice(busy, { ...NO_TX, ended: "commitUnknown" });
    expect(unknown?.tone).toBe("error");
    expect(unknown?.title).toContain("may or may not");
    for (const ended of ["committed", "commitUnknown", "unknown"] as const) {
      const n = endedNotice(open, { ...NO_TX, ended });
      expect(`${n?.title} ${n?.detail}`).not.toMatch(/nothing .* was committed/i);
    }
    expect(endedNotice(open, { ...NO_TX, ended: "rolledBack" })?.detail).toContain("Nothing in the transaction was committed");
    // Also when what follows the COMMIT left a new transaction behind (manual commit).
    expect(endedNotice(open, { ...busy, ended: "committed" })?.title).toBe("The transaction was committed");
  });

  it("says nothing when there is nothing to add, or the tab had no transaction", () => {
    expect(endedNotice(open, NO_TX)).toBeNull();
    expect(endedNotice(open, aborted)).toBeNull();
    // After a reload the tab knows of nothing: an old report is not news.
    expect(endedNotice(NO_TX, { ...NO_TX, ended: "committed" })).toBeNull();
    expect(endedNotice(lost, { ...NO_TX, ended: "committed" })).toBeNull();
  });

  it("does not carry the report into the state the tab keeps", () => {
    expect(reconcile(open, { ...aborted, ended: "committed" })).toEqual(aborted);
  });
});

describe("a lost transaction", () => {
  it("says nothing was committed only when that is known", () => {
    expect(lostMessage(reconcile(open, lost))).toBe(LOST_MESSAGE);
    expect(lostMessage(reconcile(open, NO_TX))).toBe(LOST_MESSAGE);
    // The session went while COMMIT was in flight.
    const unknown = reconcile(open, { ...lost, ended: "commitUnknown" });
    expect(unknown.state).toBe("lost");
    expect(lostMessage(unknown)).toBe(COMMIT_UNKNOWN_MESSAGE);
    expect(txBadge(unknown)?.title).toBe(COMMIT_UNKNOWN_MESSAGE);
    // The session vanished while a statement or a cancel was still in flight on it.
    const midRun = reconcile({ ...open, busy: true }, NO_TX);
    expect(midRun.state).toBe("lost");
    expect(lostMessage(midRun)).not.toMatch(/nothing in it was committed/i);
    expect(lostMessage(midRun)).toContain("may have gone through");
  });
});
