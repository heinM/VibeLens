// Permissions tab (kind "permissions"): who may do what on one PostgreSQL object. A grid of
// roles against privileges that is edited in place, the objects it contains (a database's schemas,
// a schema's tables, views, sequences and routines, a partitioned table's partitions) with a
// grant or revoke over any selection of them, and the SQL of every change shown before it runs.
// The catalog reads and the statements live in pgObjectAccess (pure, tested).
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Plus, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { cn } from "../../lib/cn";
import { useProfile } from "../../hooks/useProfiles";
import type { WorkspaceTab } from "../../store/useWorkspaceStore";
import { showToast } from "../grid/toast";
import { Button, Dialog, EmptyState, EnvBadge, ErrorBox, IconButton, Input, Select, Spinner } from "../ui";
import { Notice, Switch } from "../ui/formKit";
import { Chip } from "../ui/wsKit";
import { AccessSqlError, visibleText, type Principal, type Stmt } from "./accessModel";
import { pgAccess } from "./pgAccess";
import {
  CLASS_LABEL,
  KIND_LABEL,
  PRIVILEGE_HINT,
  PUBLIC_OID,
  aclQuery,
  bulkStatements,
  classOf,
  containedQuery,
  containedTitle,
  diffGrantee,
  nextCell,
  objectKey,
  objectLabel,
  parseAcl,
  parseContained,
  privilegesFor,
  sameHeld,
  type Contained,
  type Grantee,
  type Held,
  type PgObject,
  type PrivClass,
} from "./pgObjectAccess";
import { openPermissionsTab, permissionsObject, runReads, type Target } from "./runAccess";
import { useAccessChange } from "./useAccessChange";

const EMPTY: Held = new Map();
/** Rows of the contained list that are drawn; the selection and the statements cover all of them. */
const SHOWN = 400;

export function PermissionsTab({ tab, active }: { tab: WorkspaceTab; active: boolean }) {
  const profile = useProfile(tab.profileId);
  const qc = useQueryClient();
  const profileId = tab.profileId;
  const database = tab.database;
  const obj = useMemo(() => permissionsObject(tab.objectRef), [tab.objectRef]);

  // Read only once the tab has been looked at: a restored background tab opens no connection.
  const [seen, setSeen] = useState(active);
  useEffect(() => {
    if (active) setSeen(true);
  }, [active]);

  const target = useMemo<Target | null>(() => (profile && profileId && profile.engine === "postgres" && obj ? { engine: "postgres", profileId, database } : null), [profile, profileId, database, obj]);
  const baseKey = ["access", profileId, database] as const;
  const objKey = obj ? objectKey(obj) : "";

  const rolesQ = useQuery({
    queryKey: [...baseKey, "overview"],
    enabled: !!target && seen,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => pgAccess.parseOverview(await runReads(target!, pgAccess.overviewQueries())),
  });
  const aclQ = useQuery({
    queryKey: [...baseKey, "object", objKey, "acl"],
    enabled: !!target && seen,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => parseAcl(await runReads(target!, [aclQuery(obj!)])),
  });
  const containedSql = useMemo(() => {
    try {
      return obj ? containedQuery(obj) : null;
    } catch {
      return null;
    }
  }, [obj]);
  const containedQ = useQuery({
    queryKey: [...baseKey, "object", objKey, "contained"],
    enabled: !!target && seen && !!containedSql,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => parseContained(await runReads(target!, [containedSql!])),
  });

  const [edits, setEdits] = useState<ReadonlyMap<string, Held>>(() => new Map());
  const [bulk, setBulk] = useState<{ action: "grant" | "revoke"; objects: PgObject[] } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: baseKey });
  const change = useAccessChange({
    target,
    profile,
    onApplied: () => {
      setEdits(new Map());
      setBulk(null);
      refresh();
    },
    onPartial: refresh,
  });

  const acl = aclQ.data;
  const roles = rolesQ.data?.principals ?? [];
  const byOid = useMemo(() => new Map(roles.filter((r) => r.ref).map((r) => [r.ref as string, r])), [roles]);
  const me = rolesQ.data?.me ?? null;

  if (!profile) return <EmptyState title="This tab's connection no longer exists">Close the tab, or open Permissions from an object in the sidebar.</EmptyState>;
  if (!obj || !target) return <EmptyState title="Permissions are not available here">They cover PostgreSQL databases, schemas, tables, views, sequences, functions and procedures.</EmptyState>;

  const cls = classOf(obj.kind);
  const offered = privilegesFor(cls, acl?.versionNum ?? null);
  // A privilege the server reports that this list does not know still gets a column, so it can be seen and revoked.
  const columns = [...offered, ...[...(acl?.held.values() ?? [])].flatMap((h) => [...h.keys()]).filter((p, i, all) => !offered.includes(p) && all.indexOf(p) === i)];
  const granteeOf = (oid: string): Grantee | null => (oid === PUBLIC_OID ? { oid, name: "PUBLIC" } : byOid.has(oid) ? { oid, name: byOid.get(oid)!.name } : null);
  const label = (oid: string) => granteeOf(oid)?.name ?? `role #${oid}`;
  const rowOids = [...new Set([...(acl?.held.keys() ?? []), ...edits.keys()])].sort((a, b) => {
    const rank = (o: string) => (o === PUBLIC_OID ? 0 : o === acl?.ownerOid ? 1 : 2);
    return rank(a) - rank(b) || label(a).localeCompare(label(b));
  });
  const currentOf = (oid: string): Held => acl?.held.get(oid) ?? EMPTY;
  const wantedOf = (oid: string): Held => edits.get(oid) ?? currentOf(oid);
  const setWanted = (oid: string, next: Held) =>
    setEdits((m) => {
      const out = new Map(m);
      // Back to what the server has: no longer an edit, unless the row was added here and would vanish.
      if (sameHeld(next, currentOf(oid)) && acl?.held.has(oid)) out.delete(oid);
      else out.set(oid, next);
      return out;
    });
  const changed = rowOids.filter((oid) => !sameHeld(wantedOf(oid), currentOf(oid)));
  const addable = [{ oid: PUBLIC_OID, name: "PUBLIC", system: false }, ...roles.filter((r) => r.ref).map((r) => ({ oid: r.ref as string, name: r.name, system: r.system }))].filter((r) => !rowOids.includes(r.oid));

  const review = () => {
    try {
      const stmts: Stmt[] = changed.flatMap((oid) => {
        const g = granteeOf(oid);
        if (!g) throw new AccessSqlError(`The name of ${label(oid)} is not known; refresh and try again.`);
        return diffGrantee(obj, g, currentOf(oid), wantedOf(oid));
      });
      const revokes = stmts.some((s) => s.sql.startsWith("REVOKE"));
      change.propose(`Change privileges on ${KIND_LABEL[obj.kind].toLowerCase()} ${objectLabel(obj)}`, stmts, {
        danger: revokes,
        note: revokes && acl?.grantors.size ? "A REVOKE takes away only what the role running it granted (or what the owner granted, when run by the owner or a superuser). Privileges granted by another role stay until that role revokes them." : null,
      });
    } catch (e) {
      if (!(e instanceof AccessSqlError)) throw e;
      showToast({ title: "This change cannot be written as SQL", detail: e.message, tone: "error" });
    }
  };

  const owner = acl?.ownerOid ? label(acl.ownerOid) : null;
  const warnings = [...(rolesQ.data?.warnings ?? []), ...(acl?.warnings ?? [])];
  const title = containedTitle(obj.kind);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg text-[13px]">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <ShieldCheck className="size-4 text-accent" />
        <h1 className="text-sm font-semibold">Permissions</h1>
        <Chip tone="accent">{KIND_LABEL[obj.kind].toLowerCase()}</Chip>
        <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{visibleText(objectLabel(obj))}</span>
        <span className="text-muted">
          {profile.name}
          {database ? ` · ${database}` : ""}
        </span>
        <EnvBadge env={profile.environment} />
        {owner && <Chip title="The owner can always grant and revoke on its own objects, whatever the list says.">owner {visibleText(owner)}</Chip>}
        {me && <Chip>signed in as {visibleText(me)}</Chip>}
        <div className="ml-auto">
          <IconButton label="Refresh" onClick={refresh}>
            <RefreshCw className={cn("size-4", (aclQ.isFetching || containedQ.isFetching || rolesQ.isFetching) && "animate-spin")} />
          </IconButton>
        </div>
      </header>

      {aclQ.isPending || rolesQ.isPending ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted">
          <Spinner /> Reading privileges from PostgreSQL…
        </div>
      ) : aclQ.isError ? (
        <div className="p-4">
          <ErrorBox error={{ message: String((aclQ.error as { message?: string })?.message ?? aclQ.error) }} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-5xl space-y-6 p-5">
            {warnings.map((w) => (
              <Notice key={w} tone="warn">
                {w}
              </Notice>
            ))}
            {acl && !acl.found && acl.warnings.length === 0 && (
              <Notice tone="warn">
                {KIND_LABEL[obj.kind]} {visibleText(objectLabel(obj))} was not found{database ? ` in database ${database}` : ""}. It may have been dropped or renamed.
              </Notice>
            )}
            {acl?.found && (
              <section>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted">Who may do what</h2>
                  <span className="text-[12px] text-muted">Click a cell: granted, then granted with the right to grant it on (✓+), then not granted.</span>
                </div>
                {acl.isDefault && (
                  <Notice className="mb-2">No grant has been made on this object yet, so these are PostgreSQL's built-in defaults: everything for the owner, and for PUBLIC what every role gets on a new object of this kind.</Notice>
                )}
                {acl.columnAcls > 0 && (
                  <Notice className="mb-2">
                    {acl.columnAcls} {acl.columnAcls === 1 ? "column has" : "columns have"} privileges of {acl.columnAcls === 1 ? "its" : "their"} own (GRANT … (column) ON …). They are not shown here; manage them in a SQL tab.
                  </Notice>
                )}
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full border-collapse text-left">
                    <thead className="bg-panel-2 text-[11px] uppercase tracking-wide text-muted">
                      <tr>
                        <th className="px-3 py-1.5 font-medium">Role</th>
                        {columns.map((p) => (
                          <th key={p} className="px-1 py-1.5 text-center font-medium" title={PRIVILEGE_HINT[p]}>
                            {p}
                          </th>
                        ))}
                        <th className="w-28" />
                      </tr>
                    </thead>
                    <tbody>
                      {rowOids.map((oid) => {
                        const g = granteeOf(oid);
                        const current = currentOf(oid);
                        const wanted = wantedOf(oid);
                        const isPublic = oid === PUBLIC_OID;
                        const grantors = acl.grantors.get(oid);
                        return (
                          <tr key={oid} className={cn("border-t border-border", !sameHeld(wanted, current) && "bg-accent/5")}>
                            <td className="px-3 py-1.5">
                              <span className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{visibleText(label(oid))}</span>
                                {isPublic && <Chip title="Every role, now and in future.">everyone</Chip>}
                                {oid === acl.ownerOid && <Chip tone="accent">owner</Chip>}
                                {g && !isPublic && g.name === me && <Chip tone="accent">you</Chip>}
                                {grantors && <Chip title={`Granted by ${grantors.map(label).join(", ")}, not by the owner.`}>via {visibleText(grantors.map(label).join(", "))}</Chip>}
                              </span>
                            </td>
                            {columns.map((p) => {
                              const has = wanted.has(p);
                              const canGrant = wanted.get(p) === true;
                              const dirty = has !== current.has(p) || canGrant !== (current.get(p) === true);
                              const state = !has ? "not granted" : canGrant ? "granted, and may grant it on" : "granted";
                              return (
                                <td key={p} className="px-1 py-1 text-center">
                                  <button
                                    type="button"
                                    disabled={!g}
                                    aria-label={`${p} for ${label(oid)}: ${state}`}
                                    title={`${p}: ${state}`}
                                    onClick={() => setWanted(oid, nextCell(wanted, p, isPublic))}
                                    className={cn(
                                      "inline-flex h-6 min-w-9 items-center justify-center gap-0.5 rounded border px-1 font-mono text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-50",
                                      has ? "border-ok/40 bg-ok/10 text-ok" : "border-transparent text-muted/50 hover:border-border",
                                      dirty && "ring-1 ring-accent",
                                    )}
                                  >
                                    {has ? <Check className="size-3.5" /> : "·"}
                                    {canGrant && <span aria-hidden>+</span>}
                                  </button>
                                </td>
                              );
                            })}
                            <td className="px-2 py-1 text-right whitespace-nowrap">
                              {g && (
                                <>
                                  <button type="button" className="px-1 text-[11px] text-muted hover:text-fg" onClick={() => setWanted(oid, new Map(offered.map((p) => [p, wanted.get(p) ?? false])))}>
                                    all
                                  </button>
                                  <button type="button" className="px-1 text-[11px] text-muted hover:text-fg" onClick={() => setWanted(oid, new Map())}>
                                    none
                                  </button>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {rowOids.length === 0 && (
                        <tr className="border-t border-border">
                          <td colSpan={columns.length + 2} className="px-3 py-3 text-muted">
                            Nobody holds a privilege on this object; only its owner and superusers can use it.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {addable.length > 0 && (
                    <Select
                      aria-label="Add a role to the list"
                      value=""
                      className="w-56"
                      onChange={(e) => {
                        if (e.target.value) setEdits((m) => new Map(m).set(e.target.value, new Map()));
                      }}
                    >
                      <option value="">Add a role…</option>
                      {addable.map((r) => (
                        <option key={r.oid} value={r.oid}>
                          {visibleText(r.name)}
                          {r.system ? " (built-in)" : ""}
                        </option>
                      ))}
                    </Select>
                  )}
                  <div className="ml-auto flex items-center gap-2">
                    {changed.length > 0 && (
                      <span className="text-[12px] text-muted">
                        {changed.length} {changed.length === 1 ? "role" : "roles"} changed
                      </span>
                    )}
                    <Button size="sm" variant="ghost" disabled={edits.size === 0} onClick={() => setEdits(new Map())}>
                      Discard
                    </Button>
                    <Button size="sm" variant="primary" disabled={changed.length === 0} onClick={review}>
                      Review SQL
                    </Button>
                  </div>
                </div>
              </section>
            )}

            {title && acl?.found && (
              <ContainedSection
                title={title}
                parent={obj}
                loading={containedQ.isPending}
                error={containedQ.isError ? String((containedQ.error as { message?: string })?.message ?? containedQ.error) : null}
                objects={containedQ.data?.objects ?? []}
                warnings={containedQ.data?.warnings ?? []}
                ownerLabel={(oid) => (oid ? label(oid) : "")}
                onOpen={(o) => profileId && openPermissionsTab(profileId, database, o)}
                onBulk={(action, objects) => setBulk({ action, objects })}
              />
            )}
          </div>
        </div>
      )}

      {bulk && (
        <BulkDialog
          action={bulk.action}
          parent={obj}
          objects={bulk.objects}
          roles={roles}
          me={me}
          versionNum={acl?.versionNum ?? null}
          onSubmit={(t, stmts, danger) => change.propose(t, stmts, { danger })}
          onClose={() => setBulk(null)}
        />
      )}
      {change.node}
    </div>
  );
}

export function ContainedSection({
  title,
  parent,
  loading,
  error,
  objects,
  warnings,
  ownerLabel,
  onOpen,
  onBulk,
}: {
  title: string;
  parent: PgObject;
  loading: boolean;
  error: string | null;
  objects: Contained[];
  warnings: string[];
  ownerLabel: (oid: string | null) => string;
  onOpen: (o: PgObject) => void;
  onBulk: (action: "grant" | "revoke", objects: PgObject[]) => void;
}) {
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const needle = filter.trim().toLowerCase();
  const matching = useMemo(() => objects.filter((c) => !needle || `${KIND_LABEL[c.object.kind]} ${objectLabel(c.object)}`.toLowerCase().includes(needle)), [objects, needle]);
  const chosen = objects.filter((c) => picked.has(objectKey(c.object))).map((c) => c.object);
  const allMatchingPicked = matching.length > 0 && matching.every((c) => picked.has(objectKey(c.object)));
  const toggleAll = () =>
    setPicked((s) => {
      const out = new Set(s);
      for (const c of matching) {
        if (allMatchingPicked) out.delete(objectKey(c.object));
        else out.add(objectKey(c.object));
      }
      return out;
    });
  // In a schema or a database the name alone says which object; partitions can live in other schemas.
  const short = (o: PgObject) => (parent.kind === "partitionedTable" ? objectLabel(o) : `${o.name}${o.args !== null ? `(${o.args})` : ""}`);
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted">{title}</h2>
        {loading && <Spinner className="size-3.5" />}
        <span className="text-[12px] text-muted">{objects.length > 0 ? `${chosen.length} of ${objects.length} selected` : ""}</span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" disabled={chosen.length === 0} onClick={() => onBulk("grant", chosen)}>
            <Plus className="size-3.5" /> Grant on selected…
          </Button>
          <Button size="sm" className="text-danger" disabled={chosen.length === 0} onClick={() => onBulk("revoke", chosen)}>
            Revoke on selected…
          </Button>
        </div>
      </div>
      <p className="mb-2 text-[12px] text-muted">
        A privilege on {parent.kind === "partitionedTable" ? "a partitioned table" : `a ${parent.kind}`} does not reach {parent.kind === "database" ? "its schemas" : parent.kind === "schema" ? "the objects in it" : "its partitions when they are queried directly"}. Select the ones to change together; the
        statements name each of them.
      </p>
      {warnings.map((w) => (
        <Notice key={w} tone="warn" className="mb-2">
          {w}
        </Notice>
      ))}
      {error && <ErrorBox error={{ message: error }} />}
      {!loading && !error && objects.length === 0 && <p className="text-muted">Nothing here.</p>}
      {objects.length > 0 && (
        <div className="rounded-md border border-border">
          <div className="flex items-center gap-2 border-b border-border p-2">
            <input type="checkbox" aria-label="Select all that match" className="size-3.5 accent-[var(--vg-accent)]" checked={allMatchingPicked} onChange={toggleAll} />
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted" />
              <Input value={filter} placeholder="Filter by name or kind" spellCheck={false} autoComplete="off" className="pl-7" onChange={(e) => setFilter(e.target.value)} />
            </div>
          </div>
          <ul className="max-h-80 overflow-auto py-1">
            {matching.slice(0, SHOWN).map((c) => {
              const key = objectKey(c.object);
              return (
                <li key={key} className="flex items-center gap-2 px-2 py-1 hover:bg-panel-2">
                  <input
                    type="checkbox"
                    aria-label={`Select ${objectLabel(c.object)}`}
                    className="size-3.5 accent-[var(--vg-accent)]"
                    checked={picked.has(key)}
                    onChange={(e) =>
                      setPicked((s) => {
                        const out = new Set(s);
                        if (e.target.checked) out.add(key);
                        else out.delete(key);
                        return out;
                      })
                    }
                  />
                  <span className="w-32 shrink-0 text-[12px] text-muted">{KIND_LABEL[c.object.kind]}</span>
                  <button type="button" className="min-w-0 flex-1 truncate text-left font-mono text-[12px] hover:text-accent" title="Open its permissions" onClick={() => onOpen(c.object)}>
                    {visibleText(short(c.object))}
                  </button>
                  <span className="shrink-0 text-[12px] text-muted">{visibleText(ownerLabel(c.ownerOid))}</span>
                </li>
              );
            })}
            {matching.length === 0 && <li className="px-3 py-4 text-center text-muted">Nothing matches.</li>}
          </ul>
          {matching.length > SHOWN && (
            <p className="border-t border-border px-3 py-1.5 text-[12px] text-muted">
              Showing {SHOWN} of {matching.length}. Filter to narrow the list; "select all" covers every match.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

const PARENT_PRIVILEGE: Partial<Record<PgObject["kind"], string>> = { schema: "USAGE", database: "CONNECT" };

export function BulkDialog({
  action,
  parent,
  objects,
  roles,
  me,
  versionNum,
  onSubmit,
  onClose,
}: {
  action: "grant" | "revoke";
  parent: PgObject;
  objects: PgObject[];
  roles: Principal[];
  me: string | null;
  versionNum: number | null;
  onSubmit: (title: string, stmts: Stmt[], danger: boolean) => void;
  onClose: () => void;
}) {
  const grant = action === "grant";
  const classes = useMemo(() => (["schema", "relation", "sequence", "routine"] as PrivClass[]).filter((c) => objects.some((o) => classOf(o.kind) === c)), [objects]);
  const candidates: Grantee[] = useMemo(() => [{ oid: PUBLIC_OID, name: "PUBLIC" }, ...roles.filter((r) => r.ref && !r.system).map((r) => ({ oid: r.ref as string, name: r.name }))], [roles]);
  const [who, setWho] = useState<string[]>([]);
  const [roleFilter, setRoleFilter] = useState("");
  const [privs, setPrivs] = useState<Partial<Record<PrivClass, string[]>>>({});
  const [grantOption, setGrantOption] = useState(false);
  const parentPriv = PARENT_PRIVILEGE[parent.kind];
  // Granting on a schema's objects is of no use without USAGE on the schema, so that is on to start with.
  const [withParent, setWithParent] = useState(grant && parent.kind !== "database");
  const [defaults, setDefaults] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasPublic = who.includes(PUBLIC_OID);
  const shownRoles = candidates.filter((c) => c.name.toLowerCase().includes(roleFilter.trim().toLowerCase()));

  const submit = () => {
    try {
      const parentPrivs = !withParent ? [] : parentPriv ? [parentPriv] : (privs.relation ?? []);
      const stmts = bulkStatements({
        action,
        grantees: candidates.filter((c) => who.includes(c.oid)),
        objects,
        privileges: privs,
        withGrantOption: grant && grantOption && !hasPublic,
        parent: parentPrivs.length > 0 ? { object: parent, privileges: parentPrivs } : null,
        defaultsInSchema: defaults && parent.kind === "schema" ? parent.name : null,
      });
      onSubmit(`${grant ? "Grant" : "Revoke"} privileges on ${objects.length} ${objects.length === 1 ? "object" : "objects"} in ${objectLabel(parent)}`, stmts, !grant);
    } catch (e) {
      if (!(e instanceof AccessSqlError)) throw e;
      setError(e.message);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`${grant ? "Grant" : "Revoke"} on ${objects.length} ${objects.length === 1 ? "object" : "objects"} in ${visibleText(objectLabel(parent))}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit}>
            Review SQL
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <p className="mb-1 text-[12px] font-medium text-muted">{grant ? "To" : "From"}</p>
          {candidates.length > 8 && <Input value={roleFilter} placeholder="Filter roles" spellCheck={false} autoComplete="off" className="mb-1" onChange={(e) => setRoleFilter(e.target.value)} />}
          <div className="max-h-40 overflow-auto rounded-md border border-border p-1">
            {shownRoles.map((c) => (
              <label key={c.oid} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 hover:bg-panel-2">
                <input type="checkbox" className="size-3.5 accent-[var(--vg-accent)]" checked={who.includes(c.oid)} onChange={(e) => setWho((w) => (e.target.checked ? [...w, c.oid] : w.filter((x) => x !== c.oid)))} />
                <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{visibleText(c.name)}</span>
                {c.oid === PUBLIC_OID && <span className="text-[11px] text-muted">every role</span>}
              </label>
            ))}
          </div>
        </div>
        {classes.map((c) => {
          const n = objects.filter((o) => classOf(o.kind) === c).length;
          return (
            <div key={c}>
              <p className="mb-1 text-[12px] font-medium text-muted">
                {CLASS_LABEL[c]} ({n})
              </p>
              <div className="grid grid-cols-2 gap-x-2 rounded-md border border-border p-1 sm:grid-cols-4">
                {privilegesFor(c, versionNum).map((p) => (
                  <label key={p} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 hover:bg-panel-2" title={PRIVILEGE_HINT[p]}>
                    <input
                      type="checkbox"
                      className="size-3.5 accent-[var(--vg-accent)]"
                      checked={privs[c]?.includes(p) ?? false}
                      onChange={(e) => setPrivs((x) => ({ ...x, [c]: e.target.checked ? [...(x[c] ?? []), p] : (x[c] ?? []).filter((y) => y !== p) }))}
                    />
                    <span className="font-mono text-[12px]">{p}</span>
                  </label>
                ))}
              </div>
            </div>
          );
        })}
        <div className="space-y-2">
          {grant && <Switch checked={grantOption && !hasPublic} disabled={hasPublic} onChange={setGrantOption} label="With grant option" description={hasPublic ? "Not possible for PUBLIC." : "The roles may grant these privileges to others."} />}
          <Switch
            checked={withParent}
            onChange={setWithParent}
            label={parentPriv ? `Also ${grant ? "grant" : "revoke"} ${parentPriv} on ${parent.kind} ${parent.name}` : `Also ${grant ? "grant on" : "revoke from"} the partitioned table itself`}
            description={parent.kind === "schema" ? "Without USAGE on the schema a role cannot reach the objects in it." : parent.kind === "database" ? "Without CONNECT a role cannot open the database." : "The same table privileges on the parent."}
          />
          {parent.kind === "schema" && (
            <Switch
              checked={defaults}
              onChange={setDefaults}
              label="Also for objects created later"
              description={`ALTER DEFAULT PRIVILEGES: applies to what ${me ? visibleText(me) : "the role running this"} creates in this schema from now on. Objects other roles create are not covered.`}
            />
          )}
        </div>
        {error && (
          <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
