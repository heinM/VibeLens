// Compare schemas tab (kind "compare"): pick a source and a target schema (PostgreSQL, possibly on
// two connections), see what differs object by object, tick the differences to resolve and get
// the migration SQL for the target. Nothing runs before the script has been reviewed, it runs on
// the target connection only, and what would destroy data is unticked until the user ticks it.
// The reads, the diff and the statements live in pgSchemaCompare (pure, tested).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, Copy, GitCompareArrows, RefreshCw, SquareArrowOutUpRight } from "lucide-react";
import { cn } from "../../lib/cn";
import { useProfile, useProfiles } from "../../hooks/useProfiles";
import { useTabActions } from "../../hooks/useTabActions";
import type { ConnectionProfile, ErrorPayload } from "../../ipc/types";
import { useHistoryStore } from "../../store/useHistoryStore";
import type { WorkspaceTab } from "../../store/useWorkspaceStore";
import { ReviewSqlDialog } from "../access/AccessDialogs";
import { accessHistoryError, scriptOf, stmt, visibleText, type Stmt } from "../access/accessModel";
import { applyScript, runReads } from "../access/runAccess";
import { showToast } from "../grid/toast";
import { COMPARE_SUMMARY, summaryLine } from "../history/historyModel";
import { Button, ConfirmDialog, EmptyState, EnvBadge, ErrorBox, IconButton, Input, Select, Spinner } from "../ui";
import { copyToClipboard } from "../ui/clipboard";
import { Notice } from "../ui/formKit";
import { Chip } from "../ui/wsKit";
import { GROUPS, GROUP_LABEL, LIST_CAP, NOT_COMPARED, STATUS_LABEL, allChanges, buildScript, databasesQuery, defaultSelection, parseList, schemasQuery, scriptText, splitScript, type Change, type Comparison, type ObjectDiff, type ScriptStmt } from "./pgSchemaCompare";
import { runComparison, targetOf, type Side } from "./runCompare";

/** A side as it is being chosen: any part may still be missing. */
export interface SideChoice {
  profileId: string | null;
  database: string | null;
  schema: string;
}

const complete = (c: SideChoice): Side | null => (c.profileId && c.schema.trim() ? { profileId: c.profileId, database: c.database, schema: c.schema.trim() } : null);
const sideKey = (c: SideChoice) => [c.profileId, c.database, c.schema.trim()];
export const compareKey = (source: SideChoice, target: SideChoice) => ["compare", ...sideKey(source), ...sideKey(target)];

export function CompareTab({ tab, active, initialTarget }: { tab: WorkspaceTab; active: boolean; initialTarget?: SideChoice }) {
  const { data: profiles } = useProfiles();
  const pg = useMemo(() => (profiles ?? []).filter((p) => p.engine === "postgres"), [profiles]);
  const [source, setSource] = useState<SideChoice>({ profileId: tab.profileId, database: tab.database, schema: tab.objectRef?.schema ?? "" });
  const [target, setTarget] = useState<SideChoice>(initialTarget ?? { profileId: tab.profileId, database: tab.database, schema: "" });
  const src = complete(source);
  const tgt = complete(target);
  const sameSide = !!src && !!tgt && src.profileId === tgt.profileId && src.database === tgt.database && src.schema === tgt.schema;
  const targetProfile = useProfile(target.profileId);

  // Nothing is read until Compare is pressed: choosing a side opens no connection by itself
  // beyond the pickers' lists, and a restored tab stays quiet.
  const q = useQuery({ queryKey: compareKey(source, target), enabled: false, retry: false, queryFn: () => runComparison(src!, tgt!) });
  const cmp = q.data;
  const ready = !!src && !!tgt && !sameSide;

  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [showIdentical, setShowIdentical] = useState(false);
  // A new comparison of the same two sides (after a step of the script ran) keeps the ticks that
  // still apply; other sides start from the default again.
  useEffect(() => {
    const ids = new Set(cmp ? allChanges(cmp).map((c) => c.id) : []);
    setPicked((p) => (p && cmp ? new Set([...p].filter((id) => ids.has(id))) : null));
  }, [cmp]);
  const selected = useMemo(() => picked ?? (cmp ? defaultSelection(cmp) : new Set<string>()), [picked, cmp]);
  const script = useMemo(() => (cmp ? buildScript(cmp, selected) : []), [cmp, selected]);
  const destructive = script.filter((s) => s.destructive).length;
  const header = src && tgt ? `Bring ${tgt.schema}${tgt.database ? ` (${tgt.database})` : ""} on ${targetProfile?.name ?? "the target"} in line with ${src.schema}${src.database ? ` (${src.database})` : ""}` : "Schema migration";

  const run = useMigrationRun({ target: tgt, profile: targetProfile, onDone: () => void q.refetch() });
  const [copied, setCopied] = useState(false);

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  const review = () => {
    const { first, rest } = splitScript(script);
    // A value added to an enum must be committed before anything uses it, so it goes first, alone.
    const now = first.length > 0 && rest.length > 0 ? first : script;
    const danger = now.filter((s) => s.destructive).length;
    const notes = [
      danger > 0 ? `${danger} of ${now.length === 1 ? "this statement" : `these ${now.length} statements`} ${danger === 1 ? "is" : "are"} destructive: ${danger === 1 ? "it drops" : "they drop"} an object or can lose data. That cannot be undone once the script has run.` : null,
      now !== script ? `Step 1 of 2: the new enum values. The other ${rest.length} ${rest.length === 1 ? "statement is" : "statements are"} offered after these have run and the schemas have been compared again.` : null,
    ].filter(Boolean);
    run.propose(now === script ? header : `${header}: enum values first`, now.map((s) => stmt(s.sql)), { danger: danger > 0, note: notes.join(" ") || null });
  };

  const hidden = cmp ? GROUPS.reduce((n, g) => n + cmp.identical[g].length, 0) : 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg text-[13px]">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <GitCompareArrows className="size-4 text-accent" />
        <h1 className="text-sm font-semibold">Compare schemas</h1>
        <span className="text-muted">PostgreSQL</span>
        {cmp && (
          <div className="ml-auto">
            <IconButton label="Compare again" onClick={() => void q.refetch()} disabled={!ready}>
              <RefreshCw className={cn("size-4", q.isFetching && "animate-spin")} />
            </IconButton>
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-5xl space-y-4 p-5">
          <div className="flex flex-wrap items-end gap-3">
            <SidePicker title="Source" hint="What the target should look like. It is only read." value={source} profiles={pg} active={active} onChange={setSource} />
            <ArrowRight className="mb-2 size-4 text-muted" />
            <SidePicker title="Target" hint="The schema the migration SQL is written for. It is the only side that is ever changed." value={target} profiles={pg} active={active} onChange={setTarget} />
            <Button variant="primary" disabled={!ready} loading={q.isFetching} onClick={() => void q.refetch()}>
              Compare
            </Button>
          </div>
          {sameSide && <Notice tone="warn">Source and target are the same schema. Choose a different schema, database or connection for one of them.</Notice>}

          <details className="rounded-md border border-border bg-panel px-3 py-2 text-[12px]" open>
            <summary className="cursor-pointer font-medium">What is compared, and what is not</summary>
            <p className="mt-2 text-muted">
              Compared: tables (columns, types, NOT NULL, defaults, identity and generated columns, primary keys, unique, check and exclusion constraints, foreign keys, indexes), views and materialized views, sequences, functions and procedures, and enum types.
            </p>
            <p className="mt-1 text-muted">
              <span className="font-medium text-fg">Not compared</span>, so a schema can differ in these and still show no difference: {NOT_COMPARED.join("; ")}.
            </p>
            <p className="mt-1 text-muted">Definitions are compared as each server prints them, and a server leaves the schema off a name that the connection&apos;s search_path finds. When the two connections do not resolve such names alike, the tab says so and marks every statement.</p>
          </details>

          {q.isFetching && !cmp && (
            <div className="flex items-center gap-2 py-6 text-muted">
              <Spinner /> Reading both schemas from PostgreSQL…
            </div>
          )}
          {q.isError && <ErrorBox error={{ message: String((q.error as { message?: string })?.message ?? q.error) }} />}
          {!cmp && !q.isFetching && !q.isError && <EmptyState title="Nothing compared yet">Choose a source and a target, then press Compare. Both sides are only read.</EmptyState>}

          {cmp && (
            <>
              {cmp.warnings.map((w) => (
                <Notice key={w} tone="warn">
                  {visibleText(w)}
                </Notice>
              ))}
              {cmp.uncovered.map((w) => (
                <Notice key={w} tone="warn">
                  {visibleText(w)}
                </Notice>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{cmp.objects.length === 0 ? "No differences found in what was compared." : `${cmp.objects.length} ${cmp.objects.length === 1 ? "object differs" : "objects differ"}.`}</span>
                <span className="text-muted">
                  {hidden} identical {hidden === 1 ? "object is" : "objects are"} hidden.
                </span>
                {hidden > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => setShowIdentical((v) => !v)}>
                    {showIdentical ? "Hide identical" : "Show identical"}
                  </Button>
                )}
              </div>
              {GROUPS.map((g) => {
                const objects = cmp.objects.filter((o) => o.group === g);
                const same = cmp.identical[g];
                if (objects.length === 0 && (same.length === 0 || !showIdentical)) return null;
                return (
                  <section key={g}>
                    <h2 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-muted">
                      {GROUP_LABEL[g]} · {objects.length} {objects.length === 1 ? "difference" : "differences"}, {same.length} identical
                    </h2>
                    <div className="space-y-2">
                      {objects.map((o) => (
                        <ObjectCard key={o.id} object={o} selected={selected} onToggle={toggle} />
                      ))}
                      {showIdentical && same.length > 0 && <p className="selectable font-mono text-[12px] text-muted [overflow-wrap:anywhere]">Identical: {same.map(visibleText).join(", ")}</p>}
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>
      </div>

      {cmp && allChanges(cmp).length > 0 && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-panel px-3 py-2">
          <span>
            {script.length} {script.length === 1 ? "statement" : "statements"} for the target
          </span>
          {destructive > 0 && <Chip tone="danger">{destructive} destructive</Chip>}
          {targetProfile && (
            <span className="flex items-center gap-1.5 text-muted">
              runs on {targetProfile.name} <EnvBadge env={targetProfile.environment} />
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              disabled={script.length === 0}
              onClick={async () => {
                if (await copyToClipboard(scriptText(script, header))) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                }
              }}
            >
              {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />} {copied ? "Copied" : "Copy SQL"}
            </Button>
            <Button size="sm" variant="ghost" disabled={script.length === 0} onClick={() => run.openInSql(scriptText(script, header))}>
              <SquareArrowOutUpRight className="size-3.5" /> Open in SQL tab
            </Button>
            <Button size="sm" variant={destructive > 0 ? "danger" : "primary"} disabled={script.length === 0 || !tgt} onClick={review}>
              Review and run on target…
            </Button>
          </div>
        </footer>
      )}
      {run.node}
    </div>
  );
}

const STATUS_TONE = { onlySource: "accent", onlyTarget: "warn", different: "muted", unreadable: "danger" } as const;

/** One object that differs: what it is, what the comparison leaves out about it, and its differences to tick. */
export function ObjectCard({ object, selected, onToggle }: { object: ObjectDiff; selected: ReadonlySet<string>; onToggle: (id: string, on: boolean) => void }) {
  return (
    <div className="rounded-md border border-border">
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-panel-2 px-3 py-1.5">
        <span className="font-mono text-[12px] font-medium [overflow-wrap:anywhere]">{visibleText(object.name)}</span>
        <Chip>{object.kind}</Chip>
        <Chip tone={STATUS_TONE[object.status]}>{STATUS_LABEL[object.status]}</Chip>
      </div>
      <div className="space-y-2 px-3 py-2">
        {object.status === "unreadable" && <Notice tone="warn">Part of this object&apos;s definition did not arrive as plain text (it was masked or cut short), so it was not compared and no SQL is written for it.</Notice>}
        {object.flags.map((f) => (
          <Notice key={f} tone="warn">
            {f}
          </Notice>
        ))}
        {object.changes.map((c) => (
          <ChangeRow key={c.id} change={c} checked={selected.has(c.id)} onToggle={onToggle} />
        ))}
      </div>
    </div>
  );
}

function ChangeRow({ change, checked, onToggle }: { change: Change; checked: boolean; onToggle: (id: string, on: boolean) => void }) {
  const scripted = change.stmts.length > 0;
  return (
    <div className={cn("rounded border-l-2 pl-2", change.destructive ? "border-danger/70" : "border-border")}>
      <label className={cn("flex flex-wrap items-center gap-2", scripted && "cursor-pointer")}>
        <input type="checkbox" className="accent-[var(--accent)]" checked={scripted && checked} disabled={!scripted} aria-label={`Include in the script: ${change.title}`} onChange={(e) => onToggle(change.id, e.target.checked)} />
        <span>{visibleText(change.title)}</span>
        {change.destructive && (
          <Chip tone="danger" title="Drops an object or can lose data. It is left out of the script until you tick it.">
            destructive
          </Chip>
        )}
        {!scripted && <Chip tone="warn">no SQL written</Chip>}
      </label>
      {change.notes.map((n) => (
        <p key={n} className={cn("ml-6 text-[12px]", change.destructive ? "text-danger" : "text-muted")}>
          {visibleText(n)}
        </p>
      ))}
      <details className="ml-6 mt-1 text-[12px]">
        <summary className="cursor-pointer text-muted">Definition and SQL</summary>
        <div className="mt-1 grid gap-2 md:grid-cols-2">
          <Definition title="Target now" text={change.target} missing="Not in the target." />
          <Definition title="Source" text={change.source} missing="Not in the source." />
        </div>
        {scripted && <Definition title="SQL for the target" text={change.stmts.map((s) => `${s.sql};`).join("\n")} missing="" />}
      </details>
    </div>
  );
}

function Definition({ title, text, missing }: { title: string; text: string | null; missing: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-0.5 text-[11px] font-medium uppercase tracking-wide text-muted">{title}</div>
      {text === null ? <p className="text-muted">{missing}</p> : <pre className="selectable max-h-64 overflow-auto rounded border border-border bg-bg p-2 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]">{visibleText(text)}</pre>}
    </div>
  );
}

/** Connection, database and schema of one side. The lists are read-only catalog reads of that connection. */
function SidePicker({ title, hint, value, profiles, active, onChange }: { title: string; hint: string; value: SideChoice; profiles: ConnectionProfile[]; active: boolean; onChange: (v: SideChoice) => void }) {
  const profileId = value.profileId && profiles.some((p) => p.id === value.profileId) ? value.profileId : null;
  const lists = useQuery({
    queryKey: ["compare-lists", profileId, value.database],
    enabled: !!profileId && active,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const res = await runReads({ engine: "postgres", profileId: profileId!, database: value.database }, [databasesQuery(), schemasQuery()]);
      return { databases: parseList(res, "databases"), schemas: parseList(res, "schemas") };
    },
  });
  const databases = lists.data?.databases ?? [];
  const schemas = lists.data?.schemas ?? [];
  const label = (text: string, field: ReactNode) => (
    <label className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11px] text-muted">{text}</span>
      {field}
    </label>
  );
  return (
    <fieldset className="min-w-0 flex-1 rounded-md border border-border p-2" title={hint}>
      <legend className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {label(
          "Connection",
          <Select aria-label={`${title} connection`} value={profileId ?? ""} onChange={(e) => onChange({ profileId: e.target.value || null, database: null, schema: "" })}>
            <option value="">Choose…</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || "(unnamed)"} ({p.environment})
              </option>
            ))}
          </Select>,
        )}
        {label(
          "Database",
          <Select aria-label={`${title} database`} value={value.database ?? ""} disabled={!profileId} onChange={(e) => onChange({ ...value, database: e.target.value || null, schema: "" })}>
            <option value="">The connection&apos;s own</option>
            {[...new Set([...(value.database ? [value.database] : []), ...databases])].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>,
        )}
        {label(
          "Schema",
          // The list when it could be read; otherwise the name is typed.
          schemas.length > 0 && schemas.length < LIST_CAP ? (
            <Select aria-label={`${title} schema`} value={value.schema} disabled={!profileId} onChange={(e) => onChange({ ...value, schema: e.target.value })}>
              <option value="">Choose…</option>
              {[...new Set([...(value.schema ? [value.schema] : []), ...schemas])].map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          ) : (
            <Input aria-label={`${title} schema`} value={value.schema} disabled={!profileId} placeholder="public" spellCheck={false} autoComplete="off" onChange={(e) => onChange({ ...value, schema: e.target.value })} />
          ),
        )}
      </div>
      {lists.isError && <p className="mt-1 text-[12px] text-warn">The databases and schemas of this connection could not be listed; type the schema name.</p>}
    </fieldset>
  );
}

/**
 * Reviewing and running the script on the target: the statements are shown first
 * (ReviewSqlDialog) and run through the same engine command as a SQL tab, so the production write
 * guard applies. The same flow as the Permissions tab (useAccessChange), with the target fixed.
 */
function useMigrationRun({ target, profile, onDone }: { target: Side | null; profile: ConnectionProfile | null | undefined; onDone: () => void }) {
  const { newSqlTab } = useTabActions();
  const [proposal, setProposal] = useState<{ title: string; stmts: Stmt[]; danger: boolean; note: string | null } | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<{ error: ErrorPayload; index: number | null } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const lock = useRef(false);
  // A PGProxy in shunt mode refuses BEGIN and COMMIT, so the statements go one by one there.
  const transactional = !(profile?.engine === "postgres" && profile.pg.pgproxy?.mode === "shunt");
  const openInSql = (sql: string) => newSqlTab({ profileId: target?.profileId ?? null, database: target?.database ?? null, title: "migration.sql", contents: sql });

  const record = (title: string, ok: boolean, elapsedMs: number | null, error: string | null) => {
    try {
      // The summary, never the statements; history never runs it.
      useHistoryStore.getState().record({ sql: summaryLine(COMPARE_SUMMARY, title), profileId: target?.profileId ?? null, profileName: profile?.name ?? null, database: target?.database ?? null, environment: profile?.environment ?? null, ok, elapsedMs, rowCount: null, error });
    } catch {
      /* history must never get in the way */
    }
  };

  const doApply = async (confirmed: boolean) => {
    if (!proposal || !target || lock.current) return;
    lock.current = true;
    setApplying(true);
    setApplyError(null);
    const outcome = await applyScript(targetOf(target), scriptOf(proposal.stmts, transactional), confirmed).finally(() => {
      lock.current = false;
    });
    setApplying(false);
    if (!outcome.ok) {
      if (outcome.error.code === "confirm_required") return setConfirm(outcome.error.message);
      setConfirm(null);
      record(proposal.title, false, null, accessHistoryError(proposal.stmts, outcome.error.message));
      const wrapped = transactional && proposal.stmts.length > 1;
      setApplyError({ error: outcome.error, index: outcome.statementIndex === null ? null : outcome.statementIndex - (wrapped ? 1 : 0) });
      // Without a transaction, statements before the failure stay applied: compare again behind the dialog.
      if (!transactional) onDone();
      return;
    }
    record(proposal.title, true, outcome.elapsedMs, null);
    showToast({ title: "Migration applied to the target", detail: `${profile?.name ?? ""} · ${Math.round(outcome.elapsedMs)} ms. Comparing again.`, tone: "ok" });
    setProposal(null);
    setConfirm(null);
    onDone();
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
          onOpenInSql={openInSql}
        />
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={profile.environment === "prod" ? "Confirm migration on a production connection" : "Confirm migration"}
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

  return {
    propose: (title: string, stmts: Stmt[], opts: { danger: boolean; note: string | null }) => {
      setApplyError(null);
      setProposal({ title, stmts, ...opts });
    },
    openInSql,
    node,
  };
}

export type { Comparison, ScriptStmt };
