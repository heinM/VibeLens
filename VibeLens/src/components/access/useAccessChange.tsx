// Proposing and applying a reviewed change, for the Permissions tab: the statements are shown
// first (ReviewSqlDialog), run through the same engine command as a SQL tab so the production
// write guard applies, and leave a one-line summary in history. The same flow as the Roles &
// access tab, which keeps its own copy inline.
import { useRef, useState, type ReactNode } from "react";
import type { ConnectionProfile, ErrorPayload } from "../../ipc/types";
import { useTabActions } from "../../hooks/useTabActions";
import { useHistoryStore } from "../../store/useHistoryStore";
import { showToast } from "../grid/toast";
import { ConfirmDialog } from "../ui";
import { ReviewSqlDialog } from "./AccessDialogs";
import { accessHistoryError, accessHistorySql, scriptOf, visibleText, type Stmt } from "./accessModel";
import { applyScript, type Target } from "./runAccess";

interface Proposal {
  title: string;
  stmts: Stmt[];
  danger: boolean;
  note: string | null;
}

export function useAccessChange({ target, profile, onApplied, onPartial }: { target: Target | null; profile: ConnectionProfile | null | undefined; onApplied: () => void; onPartial: () => void }): {
  propose: (title: string, stmts: Stmt[], opts?: { danger?: boolean; note?: string | null }) => void;
  node: ReactNode;
} {
  const { newSqlTab } = useTabActions();
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<{ error: ErrorPayload; index: number | null } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const lock = useRef(false);

  // A PGProxy in shunt mode refuses BEGIN and COMMIT, so the statements go one by one there.
  const transactional = !(profile?.engine === "postgres" && profile.pg.pgproxy?.mode === "shunt");

  const propose = (title: string, stmts: Stmt[], opts: { danger?: boolean; note?: string | null } = {}) => {
    setApplyError(null);
    setProposal({ title, stmts, danger: !!opts.danger, note: opts.note ?? null });
  };

  const record = (title: string, ok: boolean, elapsedMs: number | null, error: string | null) => {
    try {
      // The summary, never the statements. Its names come from the server, so it is kept on one
      // line and history never runs it.
      useHistoryStore.getState().record({ sql: accessHistorySql(title), profileId: target?.profileId ?? null, profileName: profile?.name ?? null, database: target?.database ?? null, environment: profile?.environment ?? null, ok, elapsedMs, rowCount: null, error });
    } catch {
      /* history must never get in the way */
    }
  };

  const doApply = async (confirmed: boolean) => {
    if (!proposal || !target || lock.current) return;
    lock.current = true;
    setApplying(true);
    setApplyError(null);
    const outcome = await applyScript(target, scriptOf(proposal.stmts, transactional), confirmed).finally(() => {
      lock.current = false;
    });
    setApplying(false);
    if (!outcome.ok) {
      if (outcome.error.code === "confirm_required") return setConfirm(outcome.error.message);
      setConfirm(null);
      record(proposal.title, false, null, accessHistoryError(proposal.stmts, outcome.error.message));
      const wrapped = transactional && proposal.stmts.length > 1;
      setApplyError({ error: outcome.error, index: outcome.statementIndex === null ? null : outcome.statementIndex - (wrapped ? 1 : 0) });
      // Statements before a failure may have been applied: show the real state behind the dialog.
      if (!transactional) onPartial();
      return;
    }
    record(proposal.title, true, outcome.elapsedMs, null);
    showToast({ title: proposal.title, detail: `${profile?.name ?? ""} · ${Math.round(outcome.elapsedMs)} ms`, tone: "ok" });
    setProposal(null);
    setConfirm(null);
    onApplied();
  };

  const node = profile ? (
    <>
      {proposal && (
        <ReviewSqlDialog
          title={proposal.title}
          stmts={proposal.stmts}
          danger={proposal.danger}
          note={proposal.note}
          transactional={transactional}
          applying={applying}
          error={applyError?.error ?? null}
          failedIndex={applyError?.index ?? null}
          environment={profile.environment}
          onApply={() => void doApply(false)}
          onClose={() => {
            setProposal(null);
            setApplyError(null);
          }}
          onOpenInSql={(sql) => newSqlTab({ profileId: target?.profileId ?? null, database: target?.database ?? null, title: "permissions.sql", contents: sql })}
        />
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={profile.environment === "prod" ? "Confirm change on a production connection" : "Confirm change"}
        danger
        confirmText="Run"
        requireTyping={profile.environment === "prod" ? profile.name : undefined}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void doApply(true)}
        body={
          <>
            <p>{confirm}</p>
            <p className="text-muted">
              {proposal ? visibleText(proposal.title) : null} on {profile.name}.
            </p>
          </>
        }
      />
    </>
  ) : null;

  return { propose, node };
}
