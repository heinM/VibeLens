// Dialogs of the Roles & access tab. Each one collects what a change needs and hands back the
// statements for it; nothing here talks to a database. Statements are shown for review first.
import { useId, useMemo, useState, type ReactNode } from "react";
import { Check, Copy, Eye, EyeOff, SquareArrowOutUpRight } from "lucide-react";
import type { Environment, ErrorPayload } from "../../ipc/types";
import { cn } from "../../lib/cn";
import { tokenizeSql, type SqlTokenKind } from "../agent/sqlHighlight";
import { Button, Dialog, EnvBadge, ErrorBox, IconButton, Input, Select } from "../ui";
import { copyToClipboard } from "../ui/clipboard";
import { FormField, Switch } from "../ui/formKit";
import { AccessSqlError, displayOf, principalLabel, visibleText, type AccessDialect, type Principal, type PrincipalKind, type PrivilegeTarget, type Stmt, type TargetType } from "./accessModel";

const TOKEN_CLASS: Record<SqlTokenKind, string> = { kw: "text-accent font-medium", str: "text-ok", num: "text-warn", com: "text-muted italic", text: "" };

/** Runs a statement builder, turning a refusal into the message to show. */
function build(make: () => Stmt[]): { stmts: Stmt[]; error: string | null } {
  try {
    return { stmts: make(), error: null };
  } catch (e) {
    if (e instanceof AccessSqlError) return { stmts: [], error: e.message };
    throw e;
  }
}

function FormError({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">
      {message}
    </p>
  ) : null;
}

function Check_({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: string; disabled?: boolean }) {
  return (
    <label className={cn("flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 text-[13px] hover:bg-panel-2", disabled && "pointer-events-none opacity-50")} title={hint}>
      <input type="checkbox" className="mt-0.5 size-3.5 accent-[var(--vg-accent)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </label>
  );
}

function PasswordInput({ id, value, onChange, placeholder }: { id: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [show, setShow] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <Input id={id} type={show ? "text" : "password"} value={value} autoComplete="new-password" spellCheck={false} placeholder={placeholder} className="font-mono" onChange={(e) => onChange(e.target.value)} />
      <IconButton label={show ? "Hide password" : "Show password"} onClick={() => setShow((s) => !s)}>
        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </IconButton>
    </div>
  );
}

const limitValue = (text: string): number | null => (text.trim() === "" ? null : Number(text.trim()));

// ---- create and edit ----------------------------------------------------------------------------

export function PrincipalDialog({
  dialect,
  kind,
  editing,
  all,
  onSubmit,
  onClose,
}: {
  dialect: AccessDialect;
  kind: PrincipalKind;
  /** The principal being edited; null creates a new one. */
  editing: Principal | null;
  all: Principal[];
  onSubmit: (title: string, stmts: Stmt[]) => void;
  onClose: () => void;
}) {
  const uid = useId();
  const kindDef = dialect.kinds.find((k) => k.kind === kind);
  const noun = (kindDef?.label ?? kind).toLowerCase();
  // PostgreSQL: whether a role can sign in is what makes it a user, so it is not a separate switch when creating.
  const attrDefs = dialect.attrs.filter((a) => a.kinds.includes(kind) && (editing || a.id !== "login"));
  const [name, setName] = useState("");
  const [host, setHost] = useState("%");
  const [password, setPassword] = useState("");
  const [attrs, setAttrs] = useState<Record<string, boolean>>(() => editing?.attrs ?? Object.fromEntries(attrDefs.map((a) => [a.id, a.id === "inherit" || a.id === "defaultRoles"])));
  const [limit, setLimit] = useState(editing?.connLimit != null ? String(editing.connLimit) : "");
  const [until, setUntil] = useState(editing?.validUntil ?? "");
  const [memberOf, setMemberOf] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const self: Principal = useMemo(
    () => editing ?? { id: "\u0000new", name, host: dialect.hasHost ? host : null, kind, canLogin: kind === "user", superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: null },
    [editing, name, host, kind, dialect.hasHost],
  );
  const joinable = useMemo(() => all.filter((r) => dialect.canJoin(r, self)), [all, dialect, self]);

  const submit = () => {
    if (limit.trim() !== "" && !/^\d+$/.test(limit.trim())) return setError("The connection limit is a whole number, or empty for no limit.");
    const connLimit = limitValue(limit);
    const r = build(() => (editing ? dialect.alter(editing, { attrs, connLimit, validUntil: until }) : dialect.create({ kind, name, host, password, attrs, connLimit, validUntil: until, memberOf }, all)));
    if (r.error) return setError(r.error);
    if (r.stmts.length === 0) return setError("Nothing was changed.");
    onSubmit(editing ? `Change ${noun} ${principalLabel(editing)}` : `Create ${noun} ${name.trim()}${dialect.hasHost ? `@${host.trim() || "%"}` : ""}`, r.stmts);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={editing ? `Edit ${principalLabel(editing)}` : `New ${noun}`}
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
        {!editing && kindDef && <p className="text-[12px] text-muted">{kindDef.hint}</p>}
        {!editing && (
          <div className={cn("grid gap-3", dialect.hasHost && "sm:grid-cols-[1fr_minmax(0,12rem)]")}>
            <FormField label="Name" htmlFor={`${uid}-name`}>
              <Input id={`${uid}-name`} autoFocus value={name} spellCheck={false} autoComplete="off" className="font-mono" onChange={(e) => setName(e.target.value)} />
            </FormField>
            {dialect.hasHost && (
              <FormField label="Host" htmlFor={`${uid}-host`} hint="Where it may connect from. % is anywhere.">
                <Input id={`${uid}-host`} value={host} spellCheck={false} autoComplete="off" className="font-mono" onChange={(e) => setHost(e.target.value)} />
              </FormField>
            )}
          </div>
        )}
        {!editing && dialect.hasPassword(kind) && (
          <FormField label="Password" htmlFor={`${uid}-pw`} optional={dialect.engineLabel !== "MySQL"} hint={dialect.engineLabel === "MySQL" ? undefined : "Leave empty for an account that signs in another way (IAM, an identity provider, a certificate)."}>
            <PasswordInput id={`${uid}-pw`} value={password} onChange={setPassword} />
          </FormField>
        )}
        {attrDefs.length > 0 && (
          <div className="space-y-2">
            {attrDefs.map((a) => (
              <Switch key={a.id} checked={!!attrs[a.id]} onChange={(v) => setAttrs((x) => ({ ...x, [a.id]: v }))} label={a.label} description={a.hint} />
            ))}
          </div>
        )}
        {(dialect.hasConnLimit(kind) || dialect.hasValidUntil(kind)) && (
          <div className="grid gap-3 sm:grid-cols-2">
            {dialect.hasConnLimit(kind) && (
              <FormField label="Connection limit" htmlFor={`${uid}-limit`} optional hint="Empty means no limit.">
                <Input id={`${uid}-limit`} value={limit} inputMode="numeric" autoComplete="off" placeholder="No limit" className="font-mono" onChange={(e) => setLimit(e.target.value)} />
              </FormField>
            )}
            {dialect.hasValidUntil(kind) && (
              <FormField label="Password valid until" htmlFor={`${uid}-until`} optional hint="A date or timestamp. Empty means it never expires.">
                <Input id={`${uid}-until`} value={until} spellCheck={false} autoComplete="off" placeholder="2027-12-31" className="font-mono" onChange={(e) => setUntil(e.target.value)} />
              </FormField>
            )}
          </div>
        )}
        {!editing && joinable.length > 0 && (
          <FormField label="Member of" optional>
            <div className="max-h-40 overflow-auto rounded-md border border-border p-1">
              {joinable.map((r) => (
                <Check_ key={r.id} checked={memberOf.includes(r.id)} onChange={(on) => setMemberOf((m) => (on ? [...m, r.id] : m.filter((x) => x !== r.id)))} label={<span className="font-mono text-[12px]">{principalLabel(r)}</span>} hint={r.kind} />
              ))}
            </div>
          </FormField>
        )}
        <FormError message={error} />
      </div>
    </Dialog>
  );
}

// ---- password and rename ------------------------------------------------------------------------

export function PasswordDialog({ dialect, principal, onSubmit, onClose }: { dialect: AccessDialect; principal: Principal; onSubmit: (title: string, stmts: Stmt[]) => void; onClose: () => void }) {
  const uid = useId();
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    if (password !== again) return setError("The two passwords are not the same.");
    const r = build(() => dialect.setPassword(principal, password));
    if (r.error) return setError(r.error);
    onSubmit(`Set the password of ${principalLabel(principal)}`, r.stmts);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-md"
      title={`Set password of ${principalLabel(principal)}`}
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
      <div className="space-y-3">
        <FormField label="New password" htmlFor={`${uid}-a`}>
          <PasswordInput id={`${uid}-a`} value={password} onChange={setPassword} />
        </FormField>
        <FormField label="Repeat it" htmlFor={`${uid}-b`}>
          <PasswordInput id={`${uid}-b`} value={again} onChange={setAgain} />
        </FormField>
        <p className="text-[12px] text-muted">The password is sent to the server in the statement and is not kept by VibeLens. The review shows it masked.</p>
        <FormError message={error} />
      </div>
    </Dialog>
  );
}

export function RenameDialog({ dialect, principal, onSubmit, onClose }: { dialect: AccessDialect; principal: Principal; onSubmit: (title: string, stmts: Stmt[]) => void; onClose: () => void }) {
  const uid = useId();
  const [name, setName] = useState(principal.name);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    if (name.trim() === principal.name) return setError("That is the current name.");
    const r = build(() => dialect.rename(principal, name));
    if (r.error) return setError(r.error);
    onSubmit(`Rename ${principalLabel(principal)} to ${name.trim()}`, r.stmts);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-md"
      title={`Rename ${principalLabel(principal)}`}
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
      <div className="space-y-3">
        <FormField label="New name" htmlFor={`${uid}-n`}>
          <Input id={`${uid}-n`} autoFocus value={name} spellCheck={false} autoComplete="off" className="font-mono" onChange={(e) => setName(e.target.value)} />
        </FormField>
        {dialect.engineLabel === "PostgreSQL" && principal.canLogin && <p className="text-[12px] text-muted">Renaming a PostgreSQL role clears an MD5 password; set the password again afterwards if it uses one.</p>}
        <FormError message={error} />
      </div>
    </Dialog>
  );
}

// ---- membership ---------------------------------------------------------------------------------

export function MembershipDialog({
  dialect,
  principal,
  mode,
  candidates,
  onSubmit,
  onClose,
}: {
  dialect: AccessDialect;
  principal: Principal;
  /** "memberOf": put the principal into roles. "members": put others into the principal. */
  mode: "memberOf" | "members";
  candidates: Principal[];
  onSubmit: (title: string, stmts: Stmt[]) => void;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [admin, setAdmin] = useState(false);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const chosen = candidates.filter((c) => picked.includes(c.id));
  const pair = (c: Principal) => (mode === "memberOf" ? { role: c, member: principal } : { role: principal, member: c });
  const adminPossible = chosen.length > 0 && chosen.every((c) => dialect.hasAdminOption(pair(c).role, pair(c).member));
  const shown = candidates.filter((c) => principalLabel(c).toLowerCase().includes(filter.trim().toLowerCase()));
  const submit = () => {
    if (chosen.length === 0) return setError("Choose at least one.");
    const r = build(() => chosen.flatMap((c) => dialect.grantMembership(pair(c).role, pair(c).member, admin && adminPossible)));
    if (r.error) return setError(r.error);
    const names = chosen.map(principalLabel).join(", ");
    onSubmit(mode === "memberOf" ? `Add ${principalLabel(principal)} to ${names}` : `Add ${names} to ${principalLabel(principal)}`, r.stmts);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-md"
      title={mode === "memberOf" ? `Add ${principalLabel(principal)} to…` : `Add members to ${principalLabel(principal)}`}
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
      <div className="space-y-3">
        {candidates.length === 0 ? (
          <p className="text-[13px] text-muted">There is nothing left to add.</p>
        ) : (
          <>
            {candidates.length > 8 && <Input value={filter} placeholder="Filter" spellCheck={false} autoComplete="off" onChange={(e) => setFilter(e.target.value)} />}
            <div className="max-h-64 overflow-auto rounded-md border border-border p-1">
              {shown.map((c) => (
                <Check_
                  key={c.id}
                  checked={picked.includes(c.id)}
                  onChange={(on) => setPicked((m) => (on ? [...m, c.id] : m.filter((x) => x !== c.id)))}
                  label={
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-[12px]">{principalLabel(c)}</span>
                      <span className="text-[11px] text-muted">{c.kind}</span>
                    </span>
                  }
                />
              ))}
            </div>
            {adminPossible && <Switch checked={admin} onChange={setAdmin} label="With admin option" description="The member may grant this membership to others." />}
          </>
        )}
        <FormError message={error} />
      </div>
    </Dialog>
  );
}

// ---- privileges ---------------------------------------------------------------------------------

export function GrantDialog({ dialect, principal, database, onSubmit, onClose }: { dialect: AccessDialect; principal: Principal; database: string | null; onSubmit: (title: string, stmts: Stmt[]) => void; onClose: () => void }) {
  const uid = useId();
  const [type, setType] = useState<TargetType>(dialect.targets[0].type);
  const [target, setTarget] = useState<PrivilegeTarget>({ type: dialect.targets[0].type, database: database ?? "", schema: dialect.engineLabel === "MySQL" ? "" : "public", table: "" });
  const [privs, setPrivs] = useState<string[]>([]);
  const [grantOption, setGrantOption] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const def = dialect.targets.find((t) => t.type === type) ?? dialect.targets[0];
  const pickType = (t: TargetType) => {
    setType(t);
    const next = dialect.targets.find((d) => d.type === t);
    setPrivs((p) => p.filter((x) => next?.privileges.includes(x)));
  };
  const submit = () => {
    const r = build(() => dialect.grantPrivileges(principal, { ...target, type }, privs, grantOption && dialect.hasGrantOption));
    if (r.error) return setError(r.error);
    onSubmit(`Grant privileges to ${principalLabel(principal)}`, r.stmts);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Grant privileges to ${principalLabel(principal)}`}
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
        <FormField label="On" htmlFor={`${uid}-type`}>
          <Select id={`${uid}-type`} value={type} onChange={(e) => pickType(e.target.value as TargetType)}>
            {dialect.targets.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </Select>
        </FormField>
        {def.fields.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2">
            {def.fields.map((f) => (
              <FormField key={f.key} label={f.label} htmlFor={`${uid}-${f.key}`}>
                <Input id={`${uid}-${f.key}`} value={target[f.key]} spellCheck={false} autoComplete="off" className="font-mono" onChange={(e) => setTarget((t) => ({ ...t, [f.key]: e.target.value }))} />
              </FormField>
            ))}
          </div>
        )}
        <FormField label="Privileges">
          <div className="grid grid-cols-2 gap-x-2 rounded-md border border-border p-1 sm:grid-cols-3">
            {def.privileges.map((p) => (
              <Check_ key={p} checked={privs.includes(p)} onChange={(on) => setPrivs((x) => (on ? [...x, p] : x.filter((y) => y !== p)))} label={<span className="font-mono text-[12px]">{p}</span>} />
            ))}
          </div>
        </FormField>
        {dialect.hasGrantOption && <Switch checked={grantOption} onChange={setGrantOption} label="With grant option" description="May grant these privileges to others." />}
        {type === "allTables" && <p className="text-[12px] text-muted">This covers the tables that exist now. Tables created later need default privileges, which are set per owner in a SQL tab (ALTER DEFAULT PRIVILEGES).</p>}
        <FormError message={error} />
      </div>
    </Dialog>
  );
}

// ---- review -------------------------------------------------------------------------------------

export function ReviewSqlDialog({
  title,
  stmts,
  danger,
  note,
  transactional,
  applying,
  error,
  failedIndex,
  environment,
  onApply,
  onClose,
  onOpenInSql,
}: {
  title: string;
  stmts: Stmt[];
  danger: boolean;
  note: string | null;
  transactional: boolean;
  applying: boolean;
  error: ErrorPayload | null;
  /** Index (among `stmts`) of the statement that failed, when the server said which. */
  failedIndex: number | null;
  environment: Environment | null;
  onApply: () => void;
  onClose: () => void;
  onOpenInSql: (sql: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const shown = displayOf(stmts);
  const masked = stmts.some((s) => s.sql !== s.display);
  return (
    <Dialog
      open
      onClose={() => !applying && onClose()}
      width="max-w-3xl"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span>{visibleText(title)}</span>
          {environment && <EnvBadge env={environment} />}
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-1">
            <Button
              variant="ghost"
              onClick={async () => {
                if (await copyToClipboard(shown)) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                }
              }}
            >
              {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />} {copied ? "Copied" : "Copy SQL"}
            </Button>
            <Button variant="ghost" onClick={() => onOpenInSql(shown)}>
              <SquareArrowOutUpRight className="size-3.5" /> Open in SQL tab
            </Button>
          </div>
          <Button variant="ghost" onClick={onClose} disabled={applying}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onApply} loading={applying}>
            {stmts.length === 1 ? "Run statement" : `Run ${stmts.length} statements`}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="selectable max-h-[46vh] overflow-auto rounded-md border border-border bg-bg py-2 font-mono text-[12px] leading-[1.5] text-fg">
          {stmts.map((s, i) => (
            <div key={i} className={cn("border-l-2 py-1 pl-3 pr-2 whitespace-pre-wrap [overflow-wrap:anywhere]", failedIndex === i ? "border-danger" : /^(DROP|REVOKE)/i.test(s.display) ? "border-danger/60" : "border-border")}>
              {tokenizeSql(`${s.display};`).map((t, j) => (
                <span key={j} className={TOKEN_CLASS[t.k]}>
                  {/* Shown with hidden characters spelled out; what runs is `s.sql`, unchanged. */}
                  {visibleText(t.v)}
                </span>
              ))}
            </div>
          ))}
        </div>
        <p className="text-[12px] text-muted">
          Nothing is changed until you run it.{" "}
          {stmts.length > 1 ? (transactional ? "The statements run in one transaction: all of them take effect, or none." : "The statements run one after another; if one fails, the ones before it stay applied.") : ""}
          {masked ? " The password is masked here, and in what Copy and Open in SQL tab give you." : ""}
        </p>
        {note && <p className={cn("text-[12px]", danger ? "text-danger" : "text-warn")}>{note}</p>}
        {environment === "prod" && <p className="text-[12px] text-env-prod">This is a production connection. You will be asked to type its name before anything runs.</p>}
        {error && (
          <div className="space-y-1">
            <ErrorBox error={error} />
            <p className="text-[12px] text-muted">
              {transactional || stmts.length === 1 || failedIndex === 0 ? "Nothing was changed." : failedIndex !== null ? `Statements before the marked one were applied; it and the ones after it were not.` : "Some statements may have been applied. Refresh to see the current state."}
            </p>
          </div>
        )}
      </div>
    </Dialog>
  );
}
