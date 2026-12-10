// Roles & access: the engine-neutral model behind the "Roles & access" tab. Each engine has a
// dialect (pgAccess / mysqlAccess / redshiftAccess) that says which catalog reads to run, how to
// read their rows into this model, and which statements make a change. Everything here is pure:
// the tab runs the reads, shows the statements for review and runs them only on Apply.
import type { Cell } from "../../ipc/types";
import { ACCESS_SUMMARY, summaryLine } from "../history/historyModel";

export type PrincipalKind = "user" | "role" | "group";

export interface Principal {
  /** Unique within a connection (`name`, user and host joined by NUL, or `kind:name`); not for display. */
  id: string;
  name: string;
  /** MySQL account host. */
  host: string | null;
  kind: PrincipalKind;
  canLogin: boolean;
  superuser: boolean;
  /** Editable on/off attributes, by `AttrDef.id`. */
  attrs: Record<string, boolean>;
  connLimit: number | null;
  validUntil: string | null;
  /** Built in or managed by the platform (`pg_*`, `rds*`, `mysql.sys`): shown, with a caution. */
  system: boolean;
  /** Read-only facts shown as chips ("password expired", "no password"). */
  notes: string[];
  /** Server-side id used to filter catalog reads without quoting a name (Postgres oid). */
  ref: string | null;
}

export interface Membership {
  /** `Principal.id` of the role or group. */
  role: string;
  /** `Principal.id` of the member. */
  member: string;
  admin: boolean;
}

export interface AccessOverview {
  /** Who the connection is signed in as, as the server reports it. */
  me: string | null;
  /** Whether that identity can manage roles; null when the server did not say. */
  canManage: boolean | null;
  principals: Principal[];
  memberships: Membership[];
  /** Things the reader should know (a catalog that could not be read, and why). */
  warnings: string[];
}

export type GrantScope = "global" | "database" | "schema" | "table" | "view" | "sequence" | "other";

export interface GrantRow {
  scope: GrantScope;
  /** What the privileges are on, for display (`sales.orders`, `*.*`). */
  object: string;
  privileges: string[];
  grantable: boolean;
  /** Statements that take these privileges away; null when there is nothing to revoke. */
  revoke: Stmt[] | null;
}

/** One statement: `sql` is what runs, `display` is what is shown (secrets masked). */
export interface Stmt {
  sql: string;
  display: string;
}

export const stmt = (sql: string): Stmt => ({ sql, display: sql });

export type ReadResult = { ok: true; columns: string[]; rows: Cell[][] } | { ok: false; error: string };
export type ReadResults = Record<string, ReadResult | undefined>;

export interface ReadQuery {
  key: string;
  sql: string;
}

export interface AttrDef {
  id: string;
  label: string;
  hint: string;
  kinds: PrincipalKind[];
}

export interface KindDef {
  kind: PrincipalKind;
  label: string;
  hint: string;
}

export interface CreateSpec {
  kind: PrincipalKind;
  name: string;
  host: string;
  password: string;
  attrs: Record<string, boolean>;
  connLimit: number | null;
  validUntil: string;
  /** `Principal.id`s of roles and groups to join. */
  memberOf: string[];
}

export interface AlterSpec {
  attrs: Record<string, boolean>;
  connLimit: number | null;
  validUntil: string;
}

export type TargetType = "global" | "database" | "schema" | "allTables" | "table";

export interface PrivilegeTarget {
  type: TargetType;
  database: string;
  schema: string;
  table: string;
}

export interface TargetDef {
  type: TargetType;
  label: string;
  /** Which of database / schema / table the form asks for, with the label to show. */
  fields: { key: "database" | "schema" | "table"; label: string }[];
  privileges: string[];
}

export interface AccessDialect {
  engineLabel: string;
  /** What can be created, in the order offered. */
  kinds: KindDef[];
  attrs: AttrDef[];
  /** Whether accounts carry a host (`user@host`). */
  hasHost: boolean;
  /** Statements of one change run in a transaction (role DDL can be rolled back). */
  transactional: boolean;
  hasPassword(kind: PrincipalKind): boolean;
  hasConnLimit(kind: PrincipalKind): boolean;
  hasValidUntil(kind: PrincipalKind): boolean;
  canRename(kind: PrincipalKind): boolean;
  /** Whether `member` can be put into `role`. */
  canJoin(role: Principal, member: Principal): boolean;
  /** Whether a membership can carry the right to grant it on. */
  hasAdminOption(role: Principal, member: Principal): boolean;
  /** Whether privileges can be passed on (`WITH GRANT OPTION`). */
  hasGrantOption: boolean;
  /** Says what the privilege list covers ("in database sales"). */
  grantScopeNote(database: string | null): string;
  overviewQueries(): ReadQuery[];
  parseOverview(res: ReadResults): AccessOverview;
  grantQueries(p: Principal): ReadQuery[];
  parseGrants(p: Principal, res: ReadResults): { grants: GrantRow[]; warnings: string[] };
  create(spec: CreateSpec, all: Principal[]): Stmt[];
  alter(p: Principal, next: AlterSpec): Stmt[];
  setPassword(p: Principal, password: string): Stmt[];
  rename(p: Principal, newName: string): Stmt[];
  drop(p: Principal): Stmt[];
  grantMembership(role: Principal, member: Principal, admin: boolean): Stmt[];
  revokeMembership(role: Principal, member: Principal): Stmt[];
  targets: TargetDef[];
  grantPrivileges(p: Principal, target: PrivilegeTarget, privileges: string[], withGrantOption: boolean): Stmt[];
}

/** A change that cannot be written as SQL safely; the message is for the person. */
export class AccessSqlError extends Error {}

// ---- reading rows -----------------------------------------------------------------------------

export function rowsOf(res: ReadResults, key: string): Record<string, Cell>[] {
  const r = res[key];
  if (!r || !r.ok) return [];
  const cols = r.columns.map((c) => c.toLowerCase());
  return r.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i] ?? null])));
}

export const errorOf = (res: ReadResults, key: string): string | null => {
  const r = res[key];
  return r && !r.ok ? r.error : null;
};

export function text(c: Cell | undefined): string {
  if (c === null || c === undefined) return "";
  if (typeof c === "string") return c;
  if (typeof c === "number" || typeof c === "boolean") return String(c);
  return "";
}

/** Booleans arrive as true, 1, "t", "Y", … depending on the engine and the column type. */
export function truthy(c: Cell | undefined): boolean {
  if (typeof c === "boolean") return c;
  if (typeof c === "number") return c !== 0;
  if (typeof c === "string") return /^(t|true|y|yes|1)$/i.test(c.trim());
  return false;
}

export function numberOrNull(c: Cell | undefined): number | null {
  if (typeof c === "number") return Number.isFinite(c) ? c : null;
  if (typeof c === "string" && /^-?\d+$/.test(c.trim())) return Number(c.trim());
  return null;
}

// ---- writing SQL ------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f]/;

/** A name that goes into SQL: not empty, no control characters, at most `max` characters. */
export function checkName(name: string, what: string, max = 127): string {
  const n = name.trim();
  if (!n) throw new AccessSqlError(`${what} is required.`);
  if (CONTROL.test(n)) throw new AccessSqlError(`${what} cannot contain control characters.`);
  if (n.length > max) throw new AccessSqlError(`${what} is longer than ${max} characters.`);
  return n;
}

export function checkSecret(value: string, what: string): string {
  if (!value) throw new AccessSqlError(`${what} is required.`);
  if (/[\u0000\r\n]/.test(value)) throw new AccessSqlError(`${what} cannot contain line breaks or NUL characters.`);
  return value;
}

/** `"name"` with embedded quotes doubled (PostgreSQL, Redshift). */
export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** `` `name` `` with embedded backticks doubled (MySQL). */
export const quoteBacktick = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

export const MASK = "'••••••••'";

/** Privilege names come from fixed lists; this keeps anything else out of a statement. */
export function checkPrivileges(privileges: string[], allowed: string[]): string[] {
  const out = privileges.filter((p) => allowed.includes(p));
  if (out.length === 0) throw new AccessSqlError("Choose at least one privilege.");
  return out;
}

/** Joins statements into the script that is sent. */
export function scriptOf(stmts: Stmt[], transactional: boolean): string {
  const body = stmts.map((s) => `${s.sql};`);
  return (transactional && stmts.length > 1 ? ["BEGIN;", ...body, "COMMIT;"] : body).join("\n");
}

export const displayOf = (stmts: Stmt[]): string => stmts.map((s) => `${s.display};`).join("\n");

/** Whether a principal matches what is typed in the filter box. */
export function matchesFilter(p: Principal, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return `${p.name}${p.host ? `@${p.host}` : ""}`.toLowerCase().includes(needle);
}

export const principalLabel = (p: Principal): string => (p.host !== null ? `${p.name}@${p.host}` : p.name);

// ---- history and display ----------------------------------------------------------------------

/** What history keeps of a change: a one-line summary, never the statements (they can hold a password). */
export const accessHistorySql = (title: string): string => summaryLine(ACCESS_SUMMARY, title);

/** The error history keeps for a failed change. A server error can echo the statement, so none is kept when it held a password. */
export const accessHistoryError = (stmts: Stmt[], message: string): string => (stmts.some((s) => s.sql !== s.display) ? "The change failed. The server's message is not kept because the change included a password." : message);

// Control characters, Unicode line breaks and the bidirectional marks, embeddings, overrides and
// isolates that can make a name read differently from what is sent.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** For display only: shows each such character as `\u{…}`, so the reviewer sees exactly what is there. */
export const visibleText = (s: string): string => s.replace(INVISIBLE, (c) => `\\u{${c.charCodeAt(0).toString(16).toUpperCase()}}`);
