// Transaction controls of a PostgreSQL SQL tab: the commit-mode choice, the open-transaction badge
// with Commit and Rollback, and the banners for a lost transaction and one left idle.
import { useState } from "react";
import { AlertTriangle, Check, Undo2, X } from "lucide-react";
import type { ErrorPayload } from "../../ipc/types";
import type { TabTransaction } from "../../hooks/useTabTransaction";
import { IDLE_WARN_CHOICES, lostMessage, txBadge, type TxBadge } from "../../lib/txState";
import { useTxStore } from "../../store/useTxStore";
import { cn } from "../../lib/cn";
import { Button, ConfirmDialog } from "../ui";

const TONE: Record<TxBadge["tone"], string> = {
  open: "border-warn/40 bg-warn/10 text-warn",
  aborted: "border-danger/50 bg-danger/10 text-danger",
  lost: "border-danger/50 bg-danger/10 text-danger",
};

/** The small badge, also used on the tab itself. */
export function TxBadgeChip({ badge, compact }: { badge: TxBadge; compact?: boolean }) {
  return (
    <span
      title={badge.title}
      aria-label={badge.label}
      className={cn("inline-flex shrink-0 items-center rounded border font-medium", compact ? "h-4 px-1 text-[10px]" : "h-6 px-1.5 text-[11px]", TONE[badge.tone])}
    >
      {compact ? "TX" : badge.label}
    </span>
  );
}

export function TxControls({ t, isProd, profileName, onError }: { t: TabTransaction; isProd: boolean; profileName: string | undefined; onError: (e: ErrorPayload | null) => void }) {
  const [confirm, setConfirm] = useState<string | null>(null);
  if (!t.supported) return null;
  const badge = txBadge(t.tx);
  const holds = t.tx.state === "open" || t.tx.state === "aborted";
  const modeTitle = t.manualUnavailable ?? t.modeBlocked ?? (t.mode === "manual"
    ? "Manual commit: statements run in a transaction that stays open until you commit or roll back"
    : "Auto-commit: every statement is committed as it finishes");

  const end = async (commit: boolean, confirmed = false) => {
    onError(null);
    const err = await t.end(commit, confirmed);
    if (err?.code === "confirm_required") setConfirm(err.message);
    else onError(err);
  };

  return (
    <>
      <select
        aria-label="Commit mode"
        title={modeTitle}
        value={t.mode}
        disabled={t.modeBlocked !== null}
        onChange={(e) => {
          if (e.target.value === "manual" && t.manualUnavailable) return void onError({ code: "unsupported", message: t.manualUnavailable });
          t.setMode(e.target.value === "manual" ? "manual" : "auto");
        }}
        className="h-7 shrink-0 rounded-md border border-border bg-panel-2 px-1.5 text-xs font-medium text-muted hover:text-fg disabled:opacity-60"
      >
        <option value="auto">Auto-commit</option>
        <option value="manual">Manual commit</option>
      </select>
      {badge && <TxBadgeChip badge={badge} />}
      {holds && (
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={t.ending || t.tx.busy || t.tx.state === "aborted"}
            onClick={() => void end(true)}
            title={t.tx.state === "aborted" ? "A statement in this transaction failed, so it cannot be committed. Roll it back." : "Commit: make the changes in this transaction permanent"}
            aria-label="Commit transaction"
          >
            <Check className="size-3.5" /> <span className="hidden @[900px]:inline">Commit</span>
          </Button>
          <Button size="sm" variant="ghost" disabled={t.ending || t.tx.busy} onClick={() => void end(false)} title="Roll back: discard everything done in this transaction" aria-label="Roll back transaction">
            <Undo2 className="size-3.5" /> <span className="hidden @[900px]:inline">Rollback</span>
          </Button>
        </>
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={isProd ? "Confirm commit on a production database" : "Confirm commit"}
        danger
        confirmText="Commit"
        requireTyping={isProd ? profileName : undefined}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          void end(true, true);
        }}
        body={<p>{confirm}</p>}
      />
    </>
  );
}

/** Shown under the toolbar: the transaction was lost, or has been left open and idle. */
export function TxBanner({ t }: { t: TabTransaction }) {
  const idleWarnSecs = useTxStore((s) => s.idleWarnSecs);
  const setIdleWarnSecs = useTxStore((s) => s.setIdleWarnSecs);
  if (!t.supported) return null;
  if (t.tx.state === "lost") {
    return (
      <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-danger/40 bg-danger/10 px-3 py-1.5 text-xs text-danger">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="selectable min-w-0 flex-1">{lostMessage(t.tx)}</span>
        <button type="button" onClick={t.dismissLost} aria-label="Dismiss" title="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-danger/20">
          <X className="size-3.5" />
        </button>
      </div>
    );
  }
  if (!t.idleWarning) return null;
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-warn">
      <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{t.idleWarning}</span>
      <label className="flex shrink-0 items-center gap-1 text-muted">
        Warn after
        <select
          aria-label="Warn about an idle transaction after"
          value={idleWarnSecs}
          onChange={(e) => setIdleWarnSecs(Number(e.target.value))}
          className="h-6 rounded border border-border bg-panel-2 px-1 text-xs text-fg"
        >
          {IDLE_WARN_CHOICES.map((c) => (
            <option key={c.secs} value={c.secs}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
