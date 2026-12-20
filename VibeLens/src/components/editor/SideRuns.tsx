// Runs started alongside a tab's main run: one runner, one result and one Cancel each.
import { useEffect, useRef, useState } from "react";
import { Square, X } from "lucide-react";
import type { ComponentProps } from "react";
import { useQueryRunner } from "../../hooks/useQueryRunner";
import type { ConnectionProfile } from "../../ipc/types";
import type { SideRun } from "../../lib/sideRuns";
import { cn } from "../../lib/cn";
import { ResultsPanel } from "../grid/ResultsPanel";
import { ConfirmDialog, Spinner } from "../ui";

type ResultContext = ComponentProps<typeof ResultsPanel>["context"];

/** One side run. Stays mounted while its chip exists; closing the chip cancels a run still going. */
export function SideRunPane({
  run,
  visible,
  tabId,
  profile,
  database,
  context,
  onRunning,
  cancelRef,
}: {
  run: SideRun;
  visible: boolean;
  tabId: string;
  profile: ConnectionProfile;
  database: string | null;
  context: ResultContext;
  onRunning: (id: number, running: boolean) => void;
  /** Filled with this run's cancel, for the chip's stop button. */
  cancelRef: (id: number, cancel: (() => void) | null) => void;
}) {
  const runner = useQueryRunner();
  const [confirm, setConfirm] = useState<string | null>(null);
  const started = useRef(false);

  const start = async (confirmed: boolean) => {
    const err = await runner.run({
      profileId: profile.id,
      engine: profile.engine,
      profileName: profile.name,
      environment: profile.environment,
      database,
      sql: run.sql,
      options: { readOnly: run.readOnly },
      confirmed,
      // Its own session, never kept: it is not part of the tab's transaction.
      tab: { key: tabId, manual: false, expectOpen: false, alongside: true },
    });
    // The production write guard applies to a side run exactly as to any other.
    if (err?.code === "confirm_required") setConfirm(err.message);
  };

  useEffect(() => {
    if (started.current) return; // once, also under React's double-invoked effects in development
    started.current = true;
    void start(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => onRunning(run.id, runner.running), [onRunning, run.id, runner.running]);
  useEffect(() => {
    cancelRef(run.id, runner.cancel);
    return () => cancelRef(run.id, null);
  }, [cancelRef, run.id, runner.cancel]);

  const isProd = profile.environment === "prod";
  return (
    <>
      <div className={cn("h-full", !visible && "hidden")}>
        <ResultsPanel runner={runner} context={context ? { ...context, sql: run.sql, active: context.active && visible, textPlan: false } : undefined} />
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={isProd ? "Confirm change on a production database" : "Confirm statement"}
        danger
        confirmText="Run anyway"
        requireTyping={isProd ? profile.name : undefined}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          void start(true);
        }}
        body={
          <>
            <p>{confirm}</p>
            <pre className="selectable max-h-40 overflow-auto rounded-md border border-border bg-bg p-2 font-mono text-[12px]">{run.sql.trim().slice(0, 2000)}</pre>
          </>
        }
      />
    </>
  );
}

/** The strip above the results: the main run and each side run, with stop and close. */
export function SideRunStrip({
  runs,
  shown,
  running,
  mainRunning,
  onShow,
  onCancel,
  onClose,
}: {
  runs: SideRun[];
  shown: number | null;
  running: Record<number, boolean>;
  mainRunning: boolean;
  onShow: (id: number | null) => void;
  onCancel: (id: number) => void;
  onClose: (id: number) => void;
}) {
  const chip = (selected: boolean) =>
    cn("inline-flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-[11px]", selected ? "border-accent/50 bg-accent/10 text-fg" : "border-border bg-panel-2 text-muted hover:text-fg");
  return (
    <div role="tablist" aria-label="Runs of this tab" className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-panel px-2">
      <button type="button" role="tab" aria-selected={shown === null} onClick={() => onShow(null)} className={chip(shown === null)}>
        {mainRunning && <Spinner className="size-3" />} Run 1
      </button>
      {runs.map((r) => (
        <span key={r.id} role="tab" aria-selected={shown === r.id} title={r.sql.trim().slice(0, 400)} className={chip(shown === r.id)}>
          <button type="button" onClick={() => onShow(r.id)} className="inline-flex items-center gap-1">
            {running[r.id] && <Spinner className="size-3" />} {r.label}
          </button>
          {running[r.id] ? (
            <button type="button" onClick={() => onCancel(r.id)} aria-label={`Cancel ${r.label}`} title={`Cancel ${r.label}`} className="rounded p-0.5 hover:bg-border">
              <Square className="size-2.5 fill-current" />
            </button>
          ) : (
            <button type="button" onClick={() => onClose(r.id)} aria-label={`Close ${r.label}`} title={`Close ${r.label}`} className="rounded p-0.5 hover:bg-border">
              <X className="size-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
