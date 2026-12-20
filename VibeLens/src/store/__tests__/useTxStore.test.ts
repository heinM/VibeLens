import { beforeEach, describe, expect, it } from "vitest";
import type { TabTx } from "../../ipc/types";
import { NO_TX } from "../../lib/txState";
import { selectTabTx, useTxStore } from "../useTxStore";

const open: TabTx = { state: "open", sinceMs: 5, busy: false };
const state = (id: string) => selectTabTx(id)(useTxStore.getState());

beforeEach(() => useTxStore.setState({ byTab: {} }));

describe("per-tab transaction state", () => {
  it("starts in auto-commit with nothing open", () => {
    expect(state("t")).toMatchObject({ mode: "auto", tx: NO_TX });
  });

  it("follows what the engine reports and remembers where the session is", () => {
    useTxStore.getState().setMode("t", "manual");
    useTxStore.getState().report("t", open, { profileId: "p", database: "db" });
    expect(state("t")).toMatchObject({ mode: "manual", tx: open, profileId: "p", database: "db" });
    useTxStore.getState().report("t", NO_TX, undefined, true); // the tab committed
    expect(state("t").tx).toEqual(NO_TX);
    expect(state("t").mode).toBe("manual");
  });

  it("marks the transaction lost when the engine no longer has it, until dismissed", () => {
    useTxStore.getState().report("t", open);
    useTxStore.getState().report("t", NO_TX); // a status check: the session is gone
    expect(state("t").tx.state).toBe("lost");
    useTxStore.getState().report("t", NO_TX);
    expect(state("t").tx.state).toBe("lost");
    useTxStore.getState().dismissLost("t");
    expect(state("t").tx).toEqual(NO_TX);
  });

  it("does not dismiss a transaction that is open", () => {
    useTxStore.getState().report("t", open);
    useTxStore.getState().dismissLost("t");
    expect(state("t").tx).toEqual(open);
  });

  it("keeps tabs apart and forgets a closed tab", () => {
    useTxStore.getState().report("a", open);
    expect(state("b").tx).toEqual(NO_TX);
    useTxStore.getState().touch("a");
    expect(state("a").lastActivityMs).not.toBeNull();
    useTxStore.getState().forget("a");
    expect(useTxStore.getState().byTab).toEqual({});
  });

  it("stores the idle warning preference", () => {
    useTxStore.getState().setIdleWarnSecs(900);
    expect(useTxStore.getState().idleWarnSecs).toBe(900);
  });
});
