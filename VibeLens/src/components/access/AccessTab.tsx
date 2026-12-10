// Roles & access tab (kind "access"): the users, roles and groups of one connection, who belongs
// to what, and what each may do, with the changes an administrator makes most often. Reads are
// read-only catalog queries; every change is shown as SQL first and runs only when confirmed.
// The SQL for each engine lives in pgAccess / mysqlAccess / redshiftAccess (pure, tested).
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, User, Users, X } from "lucide-react";
import type { ErrorPayload } from "../../ipc/types";
import { cn } from "../../lib/cn";
import { useProfile } from "../../hooks/useProfiles";
import { useTabActions } from "../../hooks/useTabActions";
import { useHistoryStore } from "../../store/useHistoryStore";
import type { WorkspaceTab } from "../../store/useWorkspaceStore";
import { showToast } from "../grid/toast";
import { Button, ConfirmDialog, EmptyState, EnvBadge, ErrorBox, IconButton, Input, Spinner } from "../ui";
import { Notice } from "../ui/formKit";
import { Chip, Segmented } from "../ui/wsKit";
import { GrantDialog, MembershipDialog, PasswordDialog, PrincipalDialog, RenameDialog, ReviewSqlDialog } from "./AccessDialogs";
import { AccessSqlError, accessHistoryError, accessHistorySql, matchesFilter, principalLabel, scriptOf, visibleText, type GrantRow, type Principal, type PrincipalKind, type Stmt } from "./accessModel";
import { applyScript, dialectFor, runReads, type Target } from "./runAccess";

type KindFilter = "all" | PrincipalKind;
type DialogState =
  | { type: "create"; kind: PrincipalKind }
  | { type: "edit"; p: Principal }
  | { type: "password"; p: Principal }
  | { type: "rename"; p: Principal }
  | { type: "join"; p: Principal; mode: "memberOf" | "members" }
  | { type: "grant"; p: Principal };
interface Proposal {
  title: string;
  stmts: Stmt[];
  danger: boolean;
  note: string | null;
}

const KIND_ICON: Record<PrincipalKind, typeof User> = { user: User, role: ShieldCheck, group: Users };
const KIND_PLURAL: Record<PrincipalKind, string> = { user: "Users", role: "Roles", group: "Groups" };
const SCOPE_LABEL: Record<GrantRow["scope"], string> = { global: "Server", database: "Database", schema: "Schema", table: "Table", view: "View", sequence: "Sequence", other: "Routine" };

export function AccessTab({ tab, active }: { tab: WorkspaceTab; active: boolean }) {
  const profile = useProfile(tab.profileId);
  const dialect = dialectFor(profile?.engine);
  const qc = useQueryClient();
  const { newSqlTab } = useTabActions();
  const profileId = tab.profileId;
  const database = tab.database;

  // Read only once the tab has been looked at: a restored background tab opens no connection.
  const [seen, setSeen] = useState(active);
  useEffect(() => {
    if (active) setSeen(true);
  }, [active]);

  const target = useMemo<Target | null>(() => (profile && profileId && dialect ? { engine: profile.engine, profileId, database } : null), [profile, profileId, database, dialect]);
  const baseKey = ["access", profileId, database] as const;

  const overviewQ = useQuery({
    queryKey: [...baseKey, "overview"],
    enabled: !!target && seen,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => dialect!.parseOverview(await runReads(target!, dialect!.overviewQueries())),
  });
  const overview = overviewQ.data;

  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);

  const byId = useMemo(() => new Map((overview?.principals ?? []).map((p) => [p.id, p])), [overview]);
  const selected = selectedId ? (byId.get(selectedId) ?? null) : null;
  const visible = useMemo(
    () => (overview?.principals ?? []).filter((p) => (kindFilter === "all" || p.kind === kindFilter) && (showSystem || !p.system || p.id === selectedId) && matchesFilter(p, filter)),
    [overview, kindFilter, filter, showSystem, selectedId],
  );
  const systemCount = useMemo(() => (overview?.principals ?? []).filter((p) => p.system).length, [overview]);
  const kindsPresent = useMemo(() => new Set((overview?.principals ?? []).map((p) => p.kind)), [overview]);

  const grantsQ = useQuery({
    queryKey: [...baseKey, "grants", selected?.id ?? null],
    enabled: !!target && !!selected,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      try {
        return dialect!.parseGrants(selected!, await runReads(target!, dialect!.grantQueries(selected!)));
      } catch (e) {
        if (e instanceof AccessSqlError) return { grants: [], warnings: [e.message] };
        throw e;
      }
    },
  });

  // ---- proposing and applying a change ----------------------------------------------------------
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<{ error: ErrorPayload; index: number | null } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const lock = useRef(false);

  // A PGProxy in shunt mode refuses BEGIN and COMMIT, so the statements go one by one there.
  const transactional = !!dialect?.transactional && !(profile?.engine === "postgres" && profile.pg.pgproxy?.mode === "shunt");

  const propose = (title: string, stmts: Stmt[], opts: { danger?: boolean; note?: string | null } = {}) => {
    setDialog(null);
    setApplyError(null);
    setProposal({ title, stmts, danger: !!opts.danger, note: opts.note ?? null });
  };
  /** For changes with nothing to fill in: build the statements, or say why they cannot be written. */
  const proposeDirect = (title: string, make: () => Stmt[], opts: { danger?: boolean; note?: string | null } = {}) => {
    try {
      propose(title, make(), opts);
    } catch (e) {
      if (!(e instanceof AccessSqlError)) throw e;
      showToast({ title: "This change cannot be written as SQL", detail: e.message, tone: "error" });
    }
  };

  const record = (title: string, ok: boolean, elapsedMs: number | null, error: string | null) => {
    try {
      // The summary, never the statements: they can hold a password. Its names come from the
      // server, so it is kept on one line and history never runs it.
      useHistoryStore.getState().record({ sql: accessHistorySql(title), profileId, profileName: profile?.name ?? null, database, environment: profile?.environment ?? null, ok, elapsedMs, rowCount: null, error });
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
      if (!transactional) void qc.invalidateQueries({ queryKey: baseKey });
      return;
    }
    record(proposal.title, true, outcome.elapsedMs, null);
    showToast({ title: proposal.title, detail: `${profile?.name ?? ""} · ${Math.round(outcome.elapsedMs)} ms`, tone: "ok" });
    setProposal(null);
    setConfirm(null);
    void qc.invalidateQueries({ queryKey: baseKey });
  };

  // ---- render -----------------------------------------------------------------------------------
  if (!profile) return <EmptyState title="This tab's connection no longer exists">Close the tab, or open Roles &amp; access from a connection.</EmptyState>;
  if (!dialect || !target) return <EmptyState title="Roles & access is not available for this kind of connection">It covers PostgreSQL, MySQL and Amazon Redshift.</EmptyState>;

  const memberships = overview?.memberships ?? [];
  const memberOf = selected ? memberships.filter((m) => m.member === selected.id) : [];
  const members = selected ? memberships.filter((m) => m.role === selected.id) : [];
  const all = overview?.principals ?? [];
  const canHaveMembers = !!selected && all.some((x) => dialect.canJoin(selected, x));
  const canBeMember = !!selected && all.some((x) => dialect.canJoin(x, selected));
  // `me` is the name the server reports (`user@host` on MySQL, whose ids are not labels).
  const isMe = (p: Principal) => !!overview?.me && (p.id === overview.me || (p.kind === "user" && p.host === null && p.name === overview.me) || (p.host !== null && principalLabel(p) === overview.me));
  const filterOptions: { value: KindFilter; label: string }[] = [{ value: "all", label: "All" }, ...dialect.kinds.filter((k) => kindsPresent.has(k.kind)).map((k) => ({ value: k.kind as KindFilter, label: KIND_PLURAL[k.kind] }))];

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg text-[13px]">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <ShieldCheck className="size-4 text-accent" />
        <h1 className="text-sm font-semibold">Roles &amp; access</h1>
        <span className="text-muted">
          {profile.name}
          {database ? ` · ${database}` : ""}
        </span>
        <EnvBadge env={profile.environment} />
        {overview?.me && (
          <Chip tone={overview.canManage === false ? "warn" : "muted"} title={overview.canManage === false ? "This identity does not look like one that may manage roles; the server decides when a change runs." : undefined}>
            signed in as {overview.me}
          </Chip>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {dialect.kinds.map((k) => (
            <Button key={k.kind} size="sm" onClick={() => setDialog({ type: "create", kind: k.kind })} title={k.hint}>
              <Plus className="size-3.5" /> New {k.label.toLowerCase()}
            </Button>
          ))}
          <IconButton label="Refresh" onClick={() => void qc.invalidateQueries({ queryKey: baseKey })}>
            <RefreshCw className={cn("size-4", (overviewQ.isFetching || grantsQ.isFetching) && "animate-spin")} />
          </IconButton>
        </div>
      </header>

      {overview && overview.warnings.length > 0 && (
        <div className="space-y-1 border-b border-border px-3 py-2">
          {overview.warnings.map((w) => (
            <Notice key={w} tone="warn">
              {w}
            </Notice>
          ))}
        </div>
      )}

      {overviewQ.isPending ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted">
          <Spinner /> Reading roles from {dialect.engineLabel}…
        </div>
      ) : overviewQ.isError ? (
        <div className="p-4">
          <ErrorBox error={{ message: overviewQ.error instanceof Error ? overviewQ.error.message : String((overviewQ.error as { message?: string })?.message ?? overviewQ.error) }} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-72 shrink-0 flex-col border-r border-border">
            <div className="space-y-2 border-b border-border p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted" />
                <Input value={filter} placeholder="Filter by name" spellCheck={false} autoComplete="off" className="pl-7" onChange={(e) => setFilter(e.target.value)} />
              </div>
              {filterOptions.length > 2 && <Segmented<KindFilter> label="Kind" value={kindFilter} onChange={setKindFilter} options={filterOptions} />}
            </div>
            <ul className="min-h-0 flex-1 overflow-auto py-1" role="listbox" aria-label="Users, roles and groups">
              {visible.map((p) => {
                const Icon = KIND_ICON[p.kind];
                return (
                  <li key={p.id} role="option" aria-selected={p.id === selectedId}>
                    <button type="button" onClick={() => setSelectedId(p.id)} className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left outline-none hover:bg-panel-2 focus-visible:bg-panel-2", p.id === selectedId && "bg-panel-2")}>
                      <Icon className={cn("size-3.5 shrink-0", p.kind === "user" ? "text-muted" : "text-accent")} />
                      <span className={cn("min-w-0 flex-1 truncate font-mono text-[12px]", p.system && "text-muted")}>
                        {p.name}
                        {p.host !== null && <span className="text-muted">@{p.host}</span>}
                      </span>
                      {p.superuser && <Chip tone="warn">super</Chip>}
                      {p.kind === "user" && !p.canLogin && <Chip>locked</Chip>}
                      {isMe(p) && <Chip tone="accent">you</Chip>}
                    </button>
                  </li>
                );
              })}
              {visible.length === 0 && <li className="px-3 py-6 text-center text-muted">{all.length === 0 ? "Nothing could be read." : "Nothing matches."}</li>}
            </ul>
            {systemCount > 0 && (
              <button type="button" className="border-t border-border px-3 py-1.5 text-left text-[12px] text-muted hover:text-fg" onClick={() => setShowSystem((s) => !s)}>
                {showSystem ? "Hide" : "Show"} {systemCount} built-in {systemCount === 1 ? "one" : "ones"}
              </button>
            )}
          </aside>

          <section className="min-w-0 flex-1 overflow-auto">
            {!selected ? (
              <EmptyState icon={<ShieldCheck className="size-6" />} title={`${all.length} ${all.length === 1 ? "principal" : "principals"} on ${profile.name}`}>
                Choose a user, role or group to see what it belongs to and what it may do. Every change is shown as SQL before it runs.
              </EmptyState>
            ) : (
              <div className="mx-auto max-w-4xl space-y-6 p-5">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <h2 className="font-mono text-base font-semibold [overflow-wrap:anywhere]">{principalLabel(selected)}</h2>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      <Chip tone="accent">{selected.kind}</Chip>
                      {selected.system && <Chip tone="warn" title="Built in, or managed by the platform. Changing it can break the server or the service.">built-in</Chip>}
                      {selected.superuser && <Chip tone="warn">superuser</Chip>}
                      {dialect.attrs
                        .filter((a) => a.kinds.includes(selected.kind) && selected.attrs[a.id] && a.id !== "superuser" && a.id !== "login" && a.id !== "inherit")
                        .map((a) => (
                          <Chip key={a.id} title={a.hint}>
                            {a.label.toLowerCase()}
                          </Chip>
                        ))}
                      {selected.attrs.inherit === false && <Chip title="NOINHERIT: must SET ROLE to use a role's privileges.">no inherit</Chip>}
                      {selected.connLimit !== null && <Chip>limit {selected.connLimit}</Chip>}
                      {selected.validUntil && <Chip>valid until {selected.validUntil}</Chip>}
                      {selected.notes.map((n) => (
                        <Chip key={n}>{n}</Chip>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(dialect.attrs.some((a) => a.kinds.includes(selected.kind)) || dialect.hasConnLimit(selected.kind) || dialect.hasValidUntil(selected.kind)) && (
                      <Button size="sm" onClick={() => setDialog({ type: "edit", p: selected })}>
                        <Pencil className="size-3.5" /> Edit
                      </Button>
                    )}
                    {dialect.hasPassword(selected.kind) && (
                      <Button size="sm" onClick={() => setDialog({ type: "password", p: selected })}>
                        <KeyRound className="size-3.5" /> Set password
                      </Button>
                    )}
                    {dialect.canRename(selected.kind) && (
                      <Button size="sm" onClick={() => setDialog({ type: "rename", p: selected })}>
                        Rename
                      </Button>
                    )}
                    <Button
                      size="sm"
                      className="text-danger"
                      disabled={isMe(selected)}
                      title={isMe(selected) ? "This is the identity the connection is signed in as." : undefined}
                      onClick={() =>
                        proposeDirect(`Drop ${selected.kind} ${principalLabel(selected)}`, () => dialect.drop(selected), {
                          danger: true,
                          note: `This removes ${principalLabel(selected)} for everyone. It cannot be undone${selected.system ? ", and it is a built-in or platform-managed one" : ""}.`,
                        })
                      }
                    >
                      <Trash2 className="size-3.5" /> Drop
                    </Button>
                  </div>
                </div>

                {canBeMember && (
                  <MembershipList
                    title="Member of"
                    empty="Not a member of anything."
                    rows={memberOf.map((m) => ({ other: byId.get(m.role), id: m.role, admin: m.admin }))}
                    onSelect={setSelectedId}
                    onAdd={() => setDialog({ type: "join", p: selected, mode: "memberOf" })}
                    onRemove={(other) => proposeDirect(`Remove ${principalLabel(selected)} from ${principalLabel(other)}`, () => dialect.revokeMembership(other, selected), { danger: true })}
                  />
                )}
                {canHaveMembers && (
                  <MembershipList
                    title="Members"
                    empty="No members."
                    rows={members.map((m) => ({ other: byId.get(m.member), id: m.member, admin: m.admin }))}
                    onSelect={setSelectedId}
                    onAdd={() => setDialog({ type: "join", p: selected, mode: "members" })}
                    onRemove={(other) => proposeDirect(`Remove ${principalLabel(other)} from ${principalLabel(selected)}`, () => dialect.revokeMembership(selected, other), { danger: true })}
                  />
                )}

                <div>
                  <div className="mb-2 flex items-center gap-2">
                    <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted">Privileges</h3>
                    {grantsQ.isFetching && <Spinner className="size-3.5" />}
                    <Button size="sm" className="ml-auto" onClick={() => setDialog({ type: "grant", p: selected })}>
                      <Plus className="size-3.5" /> Grant
                    </Button>
                  </div>
                  {grantsQ.data?.warnings.map((w) => (
                    <Notice key={w} tone="warn" className="mb-2">
                      {w}
                    </Notice>
                  ))}
                  {grantsQ.isError && <ErrorBox error={{ message: String((grantsQ.error as { message?: string })?.message ?? grantsQ.error) }} />}
                  {grantsQ.data && grantsQ.data.grants.length === 0 && !grantsQ.isError && <p className="text-muted">{selected.superuser ? "Nothing is granted directly; a superuser needs no grants." : "Nothing is granted directly."}</p>}
                  {grantsQ.data && grantsQ.data.grants.length > 0 && (
                    <div className="overflow-hidden rounded-md border border-border">
                      <table className="w-full border-collapse text-left">
                        <thead className="bg-panel-2 text-[11px] uppercase tracking-wide text-muted">
                          <tr>
                            <th className="px-3 py-1.5 font-medium">On</th>
                            <th className="px-3 py-1.5 font-medium">Object</th>
                            <th className="px-3 py-1.5 font-medium">Privileges</th>
                            <th className="w-8" />
                          </tr>
                        </thead>
                        <tbody>
                          {grantsQ.data.grants.map((g) => (
                            <tr key={`${g.scope}:${g.object}:${g.privileges.join()}`} className="border-t border-border align-top">
                              <td className="px-3 py-1.5 text-muted">{SCOPE_LABEL[g.scope]}</td>
                              <td className="px-3 py-1.5 font-mono text-[12px] [overflow-wrap:anywhere]">{g.object}</td>
                              <td className="px-3 py-1.5">
                                <span className="flex flex-wrap gap-1">
                                  {g.privileges.map((p) => (
                                    <Chip key={p}>{p}</Chip>
                                  ))}
                                  {g.grantable && <Chip tone="warn">can grant</Chip>}
                                </span>
                              </td>
                              <td className="px-1 py-1">
                                {g.revoke && (
                                  <IconButton label={`Revoke on ${g.object}`} onClick={() => propose(`Revoke privileges on ${g.object} from ${principalLabel(selected)}`, g.revoke ?? [], { danger: true })}>
                                    <X className="size-3.5" />
                                  </IconButton>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <p className="mt-2 text-[12px] text-muted">{dialect.grantScopeNote(database ?? profile.database ?? profile.redshift?.database ?? null)}</p>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {dialog?.type === "create" && <PrincipalDialog dialect={dialect} kind={dialog.kind} editing={null} all={all} onSubmit={propose} onClose={() => setDialog(null)} />}
      {dialog?.type === "edit" && <PrincipalDialog dialect={dialect} kind={dialog.p.kind} editing={dialog.p} all={all} onSubmit={propose} onClose={() => setDialog(null)} />}
      {dialog?.type === "password" && <PasswordDialog dialect={dialect} principal={dialog.p} onSubmit={propose} onClose={() => setDialog(null)} />}
      {dialog?.type === "rename" && <RenameDialog dialect={dialect} principal={dialog.p} onSubmit={propose} onClose={() => setDialog(null)} />}
      {dialog?.type === "grant" && <GrantDialog dialect={dialect} principal={dialog.p} database={database ?? profile.database ?? profile.redshift?.database ?? null} onSubmit={propose} onClose={() => setDialog(null)} />}
      {dialog?.type === "join" && (
        <MembershipDialog
          dialect={dialect}
          principal={dialog.p}
          mode={dialog.mode}
          candidates={all.filter((x) => {
            const p = dialog.p;
            const [role, member] = dialog.mode === "memberOf" ? [x, p] : [p, x];
            return dialect.canJoin(role, member) && !memberships.some((m) => m.role === role.id && m.member === member.id);
          })}
          onSubmit={propose}
          onClose={() => setDialog(null)}
        />
      )}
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
          onOpenInSql={(sql) => newSqlTab({ profileId, database, title: "access.sql", contents: sql })}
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
    </div>
  );
}

function MembershipList({
  title,
  empty,
  rows,
  onSelect,
  onAdd,
  onRemove,
}: {
  title: string;
  empty: string;
  rows: { other: Principal | undefined; id: string; admin: boolean }[];
  onSelect: (id: string) => void;
  onAdd: () => void;
  onRemove: (other: Principal) => void;
}) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted">{title}</h3>
        <Button size="sm" className="ml-auto" onClick={onAdd}>
          <Plus className="size-3.5" /> Add
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-muted">{empty}</p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {rows.map(({ other, id, admin }) => (
            <li key={id} className="inline-flex items-center gap-1 rounded-md border border-border bg-panel-2 py-0.5 pl-2 pr-0.5">
              <button type="button" className="font-mono text-[12px] hover:text-accent disabled:pointer-events-none" disabled={!other} onClick={() => other && onSelect(other.id)}>
                {other ? principalLabel(other) : visibleText(id)}
              </button>
              {admin && <span className="text-[11px] text-warn">admin</span>}
              {other && (
                <IconButton label={`Remove ${principalLabel(other)}`} className="size-5" onClick={() => onRemove(other)}>
                  <X className="size-3" />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
