import { describe, expect, it } from "vitest";
import { NO_TX } from "../txState";
import { MAX_SIDE_RUNS, addSideRun, alongsideBlocked, removeSideRun, shownAfterClose } from "../sideRuns";

const base = { engine: "postgres" as const, mode: "auto" as const, tx: NO_TX, open: 0 };

describe("run alongside", () => {
  it("is allowed in an auto-commit PostgreSQL tab with no open transaction", () => {
    expect(alongsideBlocked(base)).toBeNull();
  });

  it("is refused with the reason in manual commit mode or while a transaction is open", () => {
    expect(alongsideBlocked({ ...base, mode: "manual" })).toContain("one at a time");
    expect(alongsideBlocked({ ...base, tx: { state: "open", sinceMs: 1, busy: false } })).toContain("one transaction");
    expect(alongsideBlocked({ ...base, tx: { state: "aborted", sinceMs: 1, busy: false } })).not.toBeNull();
  });

  it("is a PostgreSQL feature", () => {
    for (const engine of ["mysql", "redshift", "iceberg", "valkey", null] as const) {
      expect(alongsideBlocked({ ...base, engine })).toContain("PostgreSQL");
    }
  });

  it("stops at the number of extra runs a tab shows", () => {
    expect(alongsideBlocked({ ...base, open: MAX_SIDE_RUNS - 1 })).toBeNull();
    expect(alongsideBlocked({ ...base, open: MAX_SIDE_RUNS })).toContain("Close one");
  });

  it("numbers the runs after the tab's main one and keeps the rest when one closes", () => {
    let runs = addSideRun([], 1, "select 1", false);
    runs = addSideRun(runs, 2, "select 2", true);
    expect(runs.map((r) => r.label)).toEqual(["Run 2", "Run 3"]);
    expect(runs[1]).toMatchObject({ sql: "select 2", readOnly: true });
    expect(removeSideRun(runs, 1).map((r) => r.id)).toEqual([2]);
  });

  it("falls back to the main result when the run on screen is closed", () => {
    expect(shownAfterClose(2, 2)).toBeNull();
    expect(shownAfterClose(2, 1)).toBe(2);
    expect(shownAfterClose(null, 1)).toBeNull();
  });
});
