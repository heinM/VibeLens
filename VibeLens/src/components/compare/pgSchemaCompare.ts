// Comparing two PostgreSQL schemas and writing the SQL that brings the target in line with the
// source. Pure: the Compare tab runs the catalog reads on both sides, shows the differences and
// every statement for review before anything runs (and only ever on the target).
//
// Definitions are taken from the server (pg_get_constraintdef, pg_get_indexdef, pg_get_viewdef,
// pg_get_functiondef, format_type), never rebuilt. Two rules keep that safe:
//  - a cell that did not arrive as text (masked, truncated) makes its object "could not be read":
//    it is never treated as empty, never counted as identical and never written into a statement;
//  - a definition that is not plainly one statement is refused (see pgSqlText.fragmentProblem).
import type { Cell } from "../../ipc/types";
import { AccessSqlError, checkName, errorOf, quoteIdent, rowsOf, type ReadQuery, type ReadResults } from "../access/accessModel";
import { checkArgs, dollarQuote } from "../access/pgObjectAccess";
import { fragmentProblem, identifiersIn, replaceQualifier } from "./pgSqlText";

export type Group = "table" | "view" | "sequence" | "routine" | "enum";
export const GROUPS: readonly Group[] = ["enum", "sequence", "table", "view", "routine"];
export const GROUP_LABEL: Record<Group, string> = { table: "Tables", view: "Views and materialized views", sequence: "Sequences", routine: "Functions and procedures", enum: "Enum types" };

/** What the comparison leaves out, said in the tab so nobody assumes it was compared. */
export const NOT_COMPARED: readonly string[] = [
  "privileges (GRANT) and owners",
  "comments",
  "triggers and rules",
  "row-level security policies",
  "partitions and their bounds, inheritance",
  "extensions and what they install",
  "aggregates, domains, composite and range types",
  "column collations, storage settings, tablespaces, statistics targets and the order of columns",
  "view options (security_invoker, security_barrier, check option)",
  "foreign tables, and whether a table is UNLOGGED",
  "identity sequence options and the current value of sequences",
  "table data",
];

// ---- reads --------------------------------------------------------------------------------------

/** Rows asked for per read; one more is requested so a further page can be told from the end. */
export const PAGE = 4000;
/** Pages read per catalog before the comparison of that kind is given up, with a warning. */
export const MAX_PAGES = 10;

export const READ_KEYS = ["path", "tables", "columns", "constraints", "indexes", "views", "sequences", "routines", "enums"] as const;
export type ReadKey = (typeof READ_KEYS)[number];

const READ_LABEL: Record<ReadKey, string> = { path: "search_path", tables: "tables", columns: "columns", constraints: "constraints", indexes: "indexes", views: "views", sequences: "sequences", routines: "functions and procedures", enums: "enum types" };
/** A kind of object is compared only when every read it rests on came back whole. */
// (The search_path read belongs to no kind: without it the comparison still runs, with a warning.)
const NEEDS: Record<Group, ReadKey[]> = { table: ["tables", "columns", "constraints", "indexes"], view: ["views"], sequence: ["sequences"], routine: ["routines"], enum: ["enums"] };

const REL = "pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace";
const NOT_EXTENSION = (cls: string, oid: string) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend x WHERE x.classid = '${cls}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`;

// Result columns are named neutrally (rel, col, con, …): a column whose name looks like personal
// data ("name", "owner") would be masked wholesale by the engine.
const SQL: Record<ReadKey, (s: string) => string> = {
  // One row when the schema exists: the schemas the connection's search_path resolves to. The
  // server prints a name without its schema when that schema is on the path, so what a bare name
  // in a definition means depends on this.
  path: (s) => `SELECT pg_catalog.array_to_string(pg_catalog.current_schemas(false), chr(10)) AS path_list FROM pg_catalog.pg_namespace n WHERE n.nspname = ${s}`,
  tables: (s) =>
    `SELECT c.relname AS rel, pg_catalog.pg_get_partkeydef(c.oid) AS part_key, (SELECT count(*) FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal)::text AS trigger_count, (SELECT count(*) FROM pg_catalog.pg_policy y WHERE y.polrelid = c.oid)::text AS policy_count, c.relrowsecurity::text AS rls FROM ${REL} WHERE n.nspname = ${s} AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1`,
  columns: (s) =>
    `SELECT c.relname AS rel, a.attname AS col, pg_catalog.format_type(a.atttypid, a.atttypmod) AS col_type, a.attnotnull::text AS not_null, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr, a.attidentity::text AS ident, a.attgenerated::text AS gen FROM ${REL} JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE n.nspname = ${s} AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY c.relname, a.attnum`,
  constraints: (s) =>
    `SELECT c.relname AS rel, k.conname AS con, k.contype::text AS con_type, pg_catalog.pg_get_constraintdef(k.oid) AS def FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relkind IN ('r','p') AND NOT c.relispartition AND k.contype IN ('p','u','c','f','x') ORDER BY 1, 2`,
  // Indexes that back a constraint come and go with it, so they are left to the constraints read.
  indexes: (s) =>
    `SELECT c.relname AS rel, i.relname AS idx, pg_catalog.pg_get_indexdef(x.indexrelid) AS def FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid JOIN pg_catalog.pg_class c ON c.oid = x.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relkind IN ('r','p','m') AND NOT c.relispartition AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = x.indexrelid) ORDER BY 1, 2`,
  views: (s) =>
    `SELECT c.relname AS rel, c.relkind::text AS rel_kind, pg_catalog.pg_get_viewdef(c.oid, true) AS def, (SELECT pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod), chr(10) ORDER BY a.attnum) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols FROM ${REL} WHERE n.nspname = ${s} AND c.relkind IN ('v','m') ORDER BY 1`,
  // A sequence that belongs to an identity column is part of that column, and is left out. Bounds
  // that are the type's own defaults come back as NULL, so they are written as NO MINVALUE / NO MAXVALUE.
  sequences: (s) =>
    `SELECT c.relname AS rel, pg_catalog.format_type(q.seqtypid, NULL) AS seq_type, q.seqstart::text AS start_v, q.seqincrement::text AS step_v, CASE WHEN q.seqmin = (CASE WHEN q.seqincrement > 0 THEN 1 WHEN q.seqtypid = 21 THEN -32768 WHEN q.seqtypid = 23 THEN -2147483648 ELSE -9223372036854775808 END) THEN NULL ELSE q.seqmin::text END AS min_v, CASE WHEN q.seqmax = (CASE WHEN q.seqincrement < 0 THEN -1 WHEN q.seqtypid = 21 THEN 32767 WHEN q.seqtypid = 23 THEN 2147483647 ELSE 9223372036854775807 END) THEN NULL ELSE q.seqmax::text END AS max_v, q.seqcache::text AS cache_v, q.seqcycle::text AS cycles, oc.relname AS owned_rel, oa.attname AS owned_col FROM pg_catalog.pg_sequence q JOIN pg_catalog.pg_class c ON c.oid = q.seqrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_catalog.pg_depend o ON o.classid = 'pg_catalog.pg_class'::regclass AND o.objid = c.oid AND o.refclassid = 'pg_catalog.pg_class'::regclass AND o.deptype = 'a' LEFT JOIN pg_catalog.pg_class oc ON oc.oid = o.refobjid LEFT JOIN pg_catalog.pg_attribute oa ON oa.attrelid = o.refobjid AND oa.attnum = o.refobjsubid WHERE n.nspname = ${s} AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend i WHERE i.classid = 'pg_catalog.pg_class'::regclass AND i.objid = c.oid AND i.deptype = 'i') ORDER BY 1`,
  routines: (s) =>
    `SELECT p.proname AS fn, p.prokind::text AS fn_kind, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, pg_catalog.pg_get_function_result(p.oid) AS result, pg_catalog.pg_get_functiondef(p.oid) AS def FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${s} AND p.prokind IN ('f','p') AND ${NOT_EXTENSION("pg_catalog.pg_proc", "p.oid")} ORDER BY 1, 3`,
  enums: (s) =>
    `SELECT t.typname AS enum_type, e.enumlabel AS label FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid WHERE n.nspname = ${s} AND ${NOT_EXTENSION("pg_catalog.pg_type", "t.oid")} ORDER BY t.typname, e.enumsortorder`,
};

/** The databases of a server, and the schemas of a database, for the pickers. Capped: a picker is not a catalog browser. */
export const LIST_CAP = 2000;
export const databasesQuery = (): ReadQuery => ({ key: "databases", sql: `SELECT d.datname AS db FROM pg_catalog.pg_database d WHERE d.datallowconn AND NOT d.datistemplate ORDER BY 1 LIMIT ${LIST_CAP}` });
export const schemasQuery = (): ReadQuery => ({ key: "schemas", sql: `SELECT n.nspname AS sch FROM pg_catalog.pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 1 LIMIT ${LIST_CAP}` });
/** The readable values of a one-column list read; an unreadable (masked) one is left out. */
export const parseList = (res: ReadResults, key: "databases" | "schemas"): string[] => rowsOf(res, key).flatMap((r) => (typeof Object.values(r)[0] === "string" ? [Object.values(r)[0] as string] : []));

/** One catalog read of a schema, a page at a time. Read-only, one statement. */
export function schemaQuery(key: ReadKey, schema: string, page = 0): ReadQuery {
  return { key, sql: `${SQL[key](dollarQuote(checkName(schema, "Schema", 63)))} LIMIT ${PAGE + 1} OFFSET ${page * PAGE}` };
}

// ---- model --------------------------------------------------------------------------------------

export interface Column {
  name: string;
  type: string;
  notNull: boolean;
  /** The default, or the expression of a generated column. */
  expr: string | null;
  /** "" none, "a" always, "d" by default. */
  identity: string;
  /** "" not generated, "s" stored, "v" virtual. */
  generated: string;
}

export interface Table {
  name: string;
  partKey: string | null;
  triggers: number;
  policies: number;
  rls: boolean;
  columns: Column[];
  /** By constraint name; `type` is p, u, c, f or x. */
  constraints: Map<string, { type: string; def: string }>;
  /** By index name: the CREATE INDEX statement. */
  indexes: Map<string, string>;
}

export interface View {
  name: string;
  materialized: boolean;
  def: string;
  /** `name type` of each column, in order. */
  columns: string[];
  /** Indexes of a materialized view, by name: the CREATE INDEX statement. */
  indexes: Map<string, string>;
}

export interface Sequence {
  name: string;
  type: string;
  start: string;
  step: string;
  min: string | null;
  max: string | null;
  cache: string;
  cycle: boolean;
  ownedBy: { table: string; column: string } | null;
}

export interface Routine {
  name: string;
  procedure: boolean;
  args: string;
  result: string | null;
  def: string;
}

export interface Snapshot {
  schema: string;
  /** False when the database has no schema of this name. */
  found: boolean;
  /** The schemas on the connection's search_path, in order; null when that could not be read. */
  path: string[] | null;
  tables: Map<string, Table>;
  views: Map<string, View>;
  sequences: Map<string, Sequence>;
  routines: Map<string, Routine>;
  enums: Map<string, string[]>;
  /** `group:name` of objects with a value that could not be read. */
  unreadable: Set<string>;
  /** Kinds that were not read whole (an error, or more rows than the cap). */
  skipped: Set<Group>;
  warnings: string[];
}

const BAD = Symbol("unreadable");
type Read = string | null | typeof BAD;
/** A cell as text; null stays null; anything that is not plain (masked, truncated, bytes) is unreadable. */
const rd = (c: Cell | undefined): Read => (c === null || c === undefined ? null : typeof c === "string" ? c : typeof c === "number" || typeof c === "boolean" ? String(c) : BAD);
const yes = (s: string): boolean => /^(t|true)$/i.test(s);

/** Reads the rows of every catalog read into a snapshot. `cut` names the reads that hit the page cap. */
export function parseSnapshot(schema: string, res: ReadResults, cut: readonly string[] = []): Snapshot {
  const snap: Snapshot = { schema, found: true, path: null, tables: new Map(), views: new Map(), sequences: new Map(), routines: new Map(), enums: new Map(), unreadable: new Set(), skipped: new Set(), warnings: [] };
  const failed = new Set<ReadKey>();
  for (const k of READ_KEYS) {
    const e = errorOf(res, k);
    if (e || !res[k]) {
      failed.add(k);
      snap.warnings.push(`The ${READ_LABEL[k]} of schema ${schema} could not be read${e ? `: ${e}` : "."}`);
    } else if (cut.includes(k)) {
      failed.add(k);
      snap.warnings.push(`Schema ${schema} has more than ${(PAGE * MAX_PAGES).toLocaleString("en")} ${READ_LABEL[k]}; they were not read to the end.`);
    }
  }
  for (const g of GROUPS) if (NEEDS[g].some((k) => failed.has(k))) snap.skipped.add(g);

  const lost = new Map<Group, number>();
  /** The row's values when all the required ones are text; otherwise marks the object (or counts the row) and gives null. */
  const take = (group: Group, row: Record<string, Cell>, id: string[], required: string[], optional: string[] = []): Record<string, string | null> | null => {
    const out: Record<string, string | null> = {};
    let bad = false;
    for (const k of [...id, ...required, ...optional]) {
      const v = rd(row[k]);
      if (v === BAD || (v === null && !optional.includes(k))) bad = true;
      else out[k] = v;
    }
    if (!bad) return out;
    // The key the object has in its map, when the row at least says which object it is.
    const name = id.map((k) => out[k]);
    if (name.every((v) => typeof v === "string")) snap.unreadable.add(`${group}:${group === "routine" ? routineKey(name[0]!, name[1]!, schema) : name[0]!}`);
    else lost.set(group, (lost.get(group) ?? 0) + 1);
    return null;
  };

  if (!failed.has("path")) {
    const rows = rowsOf(res, "path");
    const list = rd(rows[0]?.path_list);
    if (rows.length === 0) {
      snap.found = false;
      snap.warnings.push(`There is no schema called ${schema} in this database.`);
    } else snap.path = list === BAD ? null : (list ?? "").split("\n").filter(Boolean);
  }
  for (const row of rowsOf(res, "tables")) {
    const r = take("table", row, ["rel"], ["trigger_count", "policy_count", "rls"], ["part_key"]);
    if (r) snap.tables.set(r.rel!, { name: r.rel!, partKey: r.part_key ?? null, triggers: Number(r.trigger_count) || 0, policies: Number(r.policy_count) || 0, rls: yes(r.rls!), columns: [], constraints: new Map(), indexes: new Map() });
  }
  for (const row of rowsOf(res, "columns")) {
    const r = take("table", row, ["rel"], ["col", "col_type", "not_null", "ident", "gen"], ["default_expr"]);
    if (r) snap.tables.get(r.rel!)?.columns.push({ name: r.col!, type: r.col_type!, notNull: yes(r.not_null!), expr: r.default_expr ?? null, identity: r.ident!, generated: r.gen! });
  }
  for (const row of rowsOf(res, "constraints")) {
    const r = take("table", row, ["rel"], ["con", "con_type", "def"]);
    if (r) snap.tables.get(r.rel!)?.constraints.set(r.con!, { type: r.con_type!, def: r.def! });
  }
  for (const row of rowsOf(res, "views")) {
    const r = take("view", row, ["rel"], ["rel_kind", "def", "cols"]);
    // pg_get_viewdef ends the query with a semicolon.
    if (r) snap.views.set(r.rel!, { name: r.rel!, materialized: r.rel_kind === "m", def: r.def!.trim().replace(/;$/, "").trimEnd(), columns: r.cols!.split("\n"), indexes: new Map() });
  }
  for (const row of rowsOf(res, "indexes")) {
    const rel = rd(row.rel);
    const mat = typeof rel === "string" && snap.views.has(rel);
    const r = take(mat ? "view" : "table", row, ["rel"], ["idx", "def"]);
    if (r) (mat ? snap.views.get(r.rel!) : snap.tables.get(r.rel!))?.indexes.set(r.idx!, r.def!);
  }
  for (const row of rowsOf(res, "sequences")) {
    const r = take("sequence", row, ["rel"], ["seq_type", "start_v", "step_v", "cache_v", "cycles"], ["min_v", "max_v", "owned_rel", "owned_col"]);
    if (r) snap.sequences.set(r.rel!, { name: r.rel!, type: r.seq_type!, start: r.start_v!, step: r.step_v!, min: r.min_v ?? null, max: r.max_v ?? null, cache: r.cache_v!, cycle: yes(r.cycles!), ownedBy: r.owned_rel && r.owned_col ? { table: r.owned_rel, column: r.owned_col } : null });
  }
  for (const row of rowsOf(res, "routines")) {
    const r = take("routine", row, ["fn", "args"], ["fn_kind", "def"], ["result"]);
    if (r) snap.routines.set(routineKey(r.fn!, r.args!, schema), { name: r.fn!, procedure: r.fn_kind === "p", args: r.args!, result: r.result ?? null, def: r.def!.trim() });
  }
  for (const row of rowsOf(res, "enums")) {
    const r = take("enum", row, ["enum_type"], ["label"]);
    if (r) snap.enums.set(r.enum_type!, [...(snap.enums.get(r.enum_type!) ?? []), r.label!]);
  }
  // An object with one unreadable row is not half-known: it is dropped from the snapshot and reported.
  for (const key of snap.unreadable) {
    const at = key.indexOf(":");
    (({ table: snap.tables, view: snap.views, sequence: snap.sequences, routine: snap.routines, enum: snap.enums }) as Record<string, Map<string, unknown>>)[key.slice(0, at)].delete(key.slice(at + 1));
  }
  // A row that does not even say which object it belongs to (its name arrived masked) could hide
  // an object, and a hidden object would look like one that exists on the other side only.
  for (const [g, n] of lost) {
    snap.skipped.add(g);
    snap.warnings.push(`${n} catalog ${n === 1 ? "row" : "rows"} of schema ${schema} could not be read (an object name arrived masked or cut short).`);
  }
  return snap;
}

/**
 * A definition with its own schema's qualifier replaced by a marker, so the two sides compare
 * whatever each schema is called, while a name printed with the schema stays different from a
 * bare one (which is found through the search_path, and may be in another schema).
 */
const bare = (sql: string, schema: string): string => replaceQualifier(sql, schema, "\u0001.").sql;

/**
 * Whether a bare name means the same on both sides. The server leaves the schema off a name that
 * the search_path finds. That is unambiguous when, on both sides alike, the compared schema is
 * either off the path (its names are printed in full, and the rest of the path is the same), or
 * is the only schema on it.
 */
export function pathsAgree(src: Snapshot, tgt: Snapshot): boolean {
  if (!src.path || !tgt.path) return false;
  const a = src.path.filter((x) => x !== src.schema);
  const b = tgt.path.filter((x) => x !== tgt.schema);
  const inA = a.length !== src.path.length;
  const inB = b.length !== tgt.path.length;
  return inA === inB && a.join("\u0001") === b.join("\u0001") && (!inA || a.length === 0);
}
const routineKey = (name: string, args: string, schema: string): string => `${name}(${bare(args, schema)})`;

// ---- differences --------------------------------------------------------------------------------

export type Status = "onlySource" | "onlyTarget" | "different" | "unreadable";
export const STATUS_LABEL: Record<Status, string> = { onlySource: "only in source", onlyTarget: "only in target", different: "different", unreadable: "could not be read" };

/** A statement of the migration; `phase` orders it in the script. */
export interface MigrationStmt {
  phase: number;
  sql: string;
  destructive: boolean;
  /** Must be committed before the rest of the script runs (a value added to an enum type). */
  commitFirst: boolean;
}

/** One difference the user can tick: its detail and the statements that resolve it on the target. */
export interface Change {
  id: string;
  title: string;
  /** What the target has now, and what the source has; null when that side has nothing. */
  target: string | null;
  source: string | null;
  /** Empty when the change cannot be written as SQL; `notes` says why. */
  stmts: MigrationStmt[];
  destructive: boolean;
  notes: string[];
}

export interface ObjectDiff {
  id: string;
  group: Group;
  /** "table", "materialized view", "procedure", … */
  kind: string;
  name: string;
  status: Status;
  /** Things about the object that the comparison does not cover (triggers, policies, partitions). */
  flags: string[];
  changes: Change[];
}

export interface Comparison {
  objects: ObjectDiff[];
  identical: Record<Group, string[]>;
  skipped: Group[];
  warnings: string[];
  /** Source tables that have something the comparison leaves out (triggers, policies, partitions), differing or not. */
  uncovered: string[];
}

// Drops run first, in the reverse of the order things are created in.
const P = { dropFk: 0, dropIndex: 1, dropConstraint: 2, dropView: 3, dropRoutine: 4, dropColumn: 5, dropTable: 6, dropSequence: 7, dropType: 8, type: 10, sequence: 11, table: 12, column: 13, routine: 14, constraint: 15, index: 16, fk: 17, view: 18, owned: 20 } as const;

/** Whether changing a column from `from` to `to` keeps every value (a known widening). Anything else is treated as able to lose data. */
export function isWidening(from: string, to: string): boolean {
  const ints: Record<string, number> = { smallint: 1, integer: 2, bigint: 3 };
  if (ints[from] && ints[to]) return ints[to] >= ints[from];
  if (from === "real" && to === "double precision") return true;
  const vc = /^character varying(?:\((\d+)\))?$/;
  const a = vc.exec(from);
  if (a) {
    if (to === "text") return true;
    const b = vc.exec(to);
    if (b) return !b[1] || (!!a[1] && Number(b[1]) >= Number(a[1]));
  }
  const num = /^numeric(?:\((\d+),(\d+)\))?$/;
  const x = num.exec(from);
  const y = num.exec(to);
  if (x && y) return !y[1] || (!!x[1] && x[2] === y[2] && Number(y[1]) >= Number(x[1]));
  return false;
}

const literal = (s: string): string => (s.includes("\\") ? dollarQuote(s) : `'${s.replace(/'/g, "''")}'`);

/** Views in an order where each comes after the views it reads (by the names its definition mentions). */
function viewOrder(views: Map<string, View>): Map<string, number> {
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (name: string) => {
    if (rank.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const id of identifiersIn(views.get(name)!.def)) if (id !== name && views.has(id)) visit(id);
    visiting.delete(name);
    rank.set(name, rank.size);
  };
  for (const name of [...views.keys()].sort()) visit(name);
  return rank;
}

/** Compares two snapshots and writes, for each difference, the statements that would change the target. */
export function compareSchemas(src: Snapshot, tgt: Snapshot): Comparison {
  const objects: ObjectDiff[] = [];
  const identical: Record<Group, string[]> = { table: [], view: [], sequence: [], routine: [], enum: [] };
  const same = src.schema === tgt.schema;
  const exact = pathsAgree(src, tgt);
  const PATH_NOTE = "The two connections resolve names without a schema differently (search_path): check every such name in this statement before running it.";
  const eq = (a: string, b: string): boolean => bare(a, src.schema) === bare(b, tgt.schema);
  const q = (name: string, what = "Name"): string => {
    // checkName trims, and a trimmed name is another object's name.
    if (name !== name.trim()) throw new AccessSqlError(`${what} starts or ends with a space; write this statement in a SQL tab.`);
    return quoteIdent(checkName(name, what, 63));
  };
  const T = (name: string): string => `${q(tgt.schema, "Schema")}.${q(name)}`;

  /** A source definition made ready for the target: checked to be one statement, its schema qualifier rewritten. */
  const fix = (def: string, notes: Set<string>, named = false): string => {
    const problem = fragmentProblem(def);
    if (problem) throw new AccessSqlError(`${problem} It cannot be written into a script here; use a SQL tab for this one.`);
    const r = same ? { sql: def, count: 0, opaque: false } : replaceQualifier(def, src.schema, `${q(tgt.schema, "Schema")}.`);
    // A CREATE INDEX or CREATE FUNCTION names its schema; if none was found to rewrite, it would be created in the source's.
    if (named && !same && r.count === 0) throw new AccessSqlError(`The definition does not name schema ${src.schema} where it was expected, so it cannot be pointed at ${tgt.schema} reliably. Use a SQL tab for this one.`);
    if (r.count > 0) notes.add(`The source definition names schema ${src.schema}; that was rewritten to ${tgt.schema} in ${r.count} ${r.count === 1 ? "place" : "places"}. Check the statement.`);
    if (r.opaque) notes.add(`The body mentions schema ${src.schema} and was left as it is: text inside a function body is not rewritten.`);
    return r.sql;
  };

  /** Builds one change; a name or definition that cannot be written safely leaves it without statements, with the reason. */
  const change = (id: string, title: string, target: string | null, source: string | null, build: (notes: Set<string>) => { phase: number; sql: string; destructive?: boolean; commitFirst?: boolean }[], extra: string[] = []): Change => {
    const notes = new Set<string>(extra);
    let stmts: MigrationStmt[] = [];
    try {
      stmts = build(notes).map((s) => ({ phase: s.phase, sql: s.sql, destructive: !!s.destructive, commitFirst: !!s.commitFirst }));
    } catch (e) {
      if (!(e instanceof AccessSqlError)) throw e;
      notes.add(e.message);
    }
    if (!exact && stmts.length > 0) notes.add(PATH_NOTE);
    return { id, title, target, source, stmts, destructive: stmts.some((s) => s.destructive), notes: [...notes] };
  };

  // A routine's key carries the marker of its own schema in the argument types; it is not shown.
  const shown = (name: string): string => name.replace(/\u0001\./g, "");
  const push = (group: Group, kind: string, name: string, status: Status, changes: Change[], flags: string[] = []) => objects.push({ id: `${group}:${name}`, group, kind, name: shown(name), status, flags, changes });

  /** Walks the names of one kind on both sides; `skip` when the kind was not read whole. */
  const each = <V>(group: Group, a: Map<string, V>, b: Map<string, V>, kindOf: (v: V) => string, visit: (name: string, s: V | undefined, t: V | undefined) => void) => {
    if (src.skipped.has(group) || tgt.skipped.has(group)) return;
    const unreadable = new Set([...src.unreadable, ...tgt.unreadable].filter((k) => k.startsWith(`${group}:`)).map((k) => k.slice(group.length + 1)));
    for (const name of [...new Set([...a.keys(), ...b.keys(), ...unreadable])].sort()) {
      const s = a.get(name);
      const t = b.get(name);
      if (unreadable.has(name)) push(group, s || t ? kindOf((s ?? t)!) : group, name, "unreadable", []);
      else visit(name, s, t);
    }
  };

  // ---- enum types ----
  each("enum", src.enums, tgt.enums, () => "enum type", (name, s, t) => {
    const id = `enum:${name}`;
    const show = (labels: string[]) => labels.join("\n");
    if (s && !t) push("enum", "enum type", name, "onlySource", [change(id, "Create the type", null, show(s), () => [{ phase: P.type, sql: `CREATE TYPE ${T(name)} AS ENUM (${s.map(literal).join(", ")})` }])]);
    else if (t && !s) push("enum", "enum type", name, "onlyTarget", [change(id, "Drop the type", show(t), null, () => [{ phase: P.dropType, sql: `DROP TYPE ${T(name)}`, destructive: true }])]);
    else if (s && t) {
      if (s.join("\u0001") === t.join("\u0001")) return void identical.enum.push(name);
      // Values can only be added: the target's values must appear in the source, in the same order.
      let at = 0;
      for (const label of s) if (label === t[at]) at++;
      const addable = at === t.length;
      push("enum", "enum type", name, "different", [
        change(
          id,
          addable ? "Add the missing values" : "Values differ",
          show(t),
          show(s),
          () => (addable ? s.flatMap((label, i) => (t.includes(label) ? [] : [{ phase: P.type, sql: `ALTER TYPE ${T(name)} ADD VALUE ${literal(label)} ${i === 0 ? `BEFORE ${literal(t[0])}` : `AFTER ${literal(s[i - 1])}`}`, commitFirst: true }])) : []),
          [addable ? "A value added to an enum cannot be used until it is committed, so these statements run first, apart from the rest of the script." : "PostgreSQL cannot remove or reorder the values of an enum type, so no statement is written. Recreate the type by hand if the target must match."],
        ),
      ]);
    }
  });

  // ---- sequences ----
  const seqOptions = (s: Sequence): string => {
    for (const n of [s.start, s.step, s.cache, s.min ?? "0", s.max ?? "0"]) if (!/^-?\d+$/.test(n)) throw new AccessSqlError("A setting of this sequence is not a whole number.");
    if (!["smallint", "integer", "bigint"].includes(s.type)) throw new AccessSqlError(`The sequence has an unexpected type (${s.type}).`);
    return `AS ${s.type} INCREMENT BY ${s.step} ${s.min === null ? "NO MINVALUE" : `MINVALUE ${s.min}`} ${s.max === null ? "NO MAXVALUE" : `MAXVALUE ${s.max}`} START WITH ${s.start} CACHE ${s.cache} ${s.cycle ? "CYCLE" : "NO CYCLE"}`;
  };
  const seqShow = (s: Sequence): string => `${s.type}, start ${s.start}, increment ${s.step}, min ${s.min ?? "default"}, max ${s.max ?? "default"}, cache ${s.cache}${s.cycle ? ", cycles" : ""}${s.ownedBy ? `\nowned by ${s.ownedBy.table}.${s.ownedBy.column}` : ""}`;
  const owned = (name: string, s: Sequence) => ({ phase: P.owned, sql: `ALTER SEQUENCE ${T(name)} OWNED BY ${s.ownedBy ? `${T(s.ownedBy.table)}.${q(s.ownedBy.column)}` : "NONE"}` });
  each("sequence", src.sequences, tgt.sequences, () => "sequence", (name, s, t) => {
    const id = `sequence:${name}`;
    if (s && !t) push("sequence", "sequence", name, "onlySource", [change(id, "Create the sequence", null, seqShow(s), () => [{ phase: P.sequence, sql: `CREATE SEQUENCE ${T(name)} ${seqOptions(s)}` }, ...(s.ownedBy ? [owned(name, s)] : [])], ["It starts from its start value; the source's current value is not copied."])]);
    else if (t && !s) push("sequence", "sequence", name, "onlyTarget", [change(id, "Drop the sequence", seqShow(t), null, () => [{ phase: P.dropSequence, sql: `DROP SEQUENCE ${T(name)}`, destructive: true }])]);
    else if (s && t) {
      if (seqShow(s) === seqShow(t)) return void identical.sequence.push(name);
      const optionsDiffer = seqShow({ ...s, ownedBy: null }) !== seqShow({ ...t, ownedBy: null });
      const ownerDiffers = JSON.stringify(s.ownedBy) !== JSON.stringify(t.ownedBy);
      push("sequence", "sequence", name, "different", [change(id, "Change the sequence", seqShow(t), seqShow(s), () => [...(optionsDiffer ? [{ phase: P.sequence, sql: `ALTER SEQUENCE ${T(name)} ${seqOptions(s)}` }] : []), ...(ownerDiffers ? [owned(name, s)] : [])])]);
    }
  });

  // ---- tables ----
  const columnSql = (c: Column, notes: Set<string>): string => {
    const type = fix(c.type, notes);
    const expr = c.expr === null ? null : fix(c.expr, notes);
    let sql = `${q(c.name, "Column")} ${type}`;
    if (c.generated) {
      if (expr === null) throw new AccessSqlError(`The expression of generated column ${c.name} is not known.`);
      sql += ` GENERATED ALWAYS AS (${expr}) ${c.generated === "v" ? "VIRTUAL" : "STORED"}`;
    } else if (c.identity) sql += ` GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
    else if (expr !== null) sql += ` DEFAULT ${expr}`;
    return sql + (c.notNull ? " NOT NULL" : "");
  };
  const columnShow = (c: Column): string => `${c.name} ${c.type}${c.generated ? ` generated always as (${c.expr ?? "?"})${c.generated === "v" ? " virtual" : " stored"}` : c.identity ? ` generated ${c.identity === "a" ? "always" : "by default"} as identity` : c.expr !== null ? ` default ${c.expr}` : ""}${c.notNull ? " not null" : ""}`;
  const addConstraint = (table: string, name: string, c: { type: string; def: string }, notes: Set<string>) => ({ phase: c.type === "f" ? P.fk : P.constraint, sql: `ALTER TABLE ${T(table)} ADD CONSTRAINT ${q(name, "Constraint")} ${fix(c.def, notes)}` });
  const dropConstraint = (table: string, name: string, c: { type: string }) => ({ phase: c.type === "f" ? P.dropFk : P.dropConstraint, sql: `ALTER TABLE ${T(table)} DROP CONSTRAINT ${q(name, "Constraint")}`, destructive: true });
  const CON: Record<string, string> = { p: "primary key", u: "unique constraint", c: "check constraint", f: "foreign key", x: "exclusion constraint" };
  const tableShow = (t: Table): string => [...t.columns.map(columnShow), ...[...t.constraints].map(([n, c]) => `constraint ${n} ${c.def}`), ...[...t.indexes.values()]].join("\n");
  const tableFlags = (s: Table | undefined): string[] => {
    if (!s) return [];
    const out: string[] = [];
    if (s.triggers > 0) out.push(`The source table has ${s.triggers} ${s.triggers === 1 ? "trigger" : "triggers"}. Triggers are not compared and not created.`);
    if (s.policies > 0 || s.rls) out.push(`The source table ${s.rls ? "has row-level security turned on" : "has row-level security policies"}${s.policies > 0 && s.rls ? ` and ${s.policies} ${s.policies === 1 ? "policy" : "policies"}` : ""}. Policies are not compared and not created.`);
    if (s.partKey) out.push("The source table is partitioned. Its partitions are not compared and not created.");
    return out;
  };

  /** The index differences of one table or materialized view. */
  const indexChanges = (id: string, a: Map<string, string>, b: Map<string, string>): Change[] => {
    const out: Change[] = [];
    for (const n of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const x = a.get(n);
      const y = b.get(n);
      const cid = `${id}:index:${n}`;
      const drop = () => ({ phase: P.dropIndex, sql: `DROP INDEX ${T(n)}`, destructive: true });
      if (x && !y) out.push(change(cid, `Create index ${n}`, null, x, (notes) => [{ phase: P.index, sql: fix(x, notes, true) }], ["Writes are blocked while the index is built."]));
      else if (y && !x) out.push(change(cid, `Drop index ${n}`, y, null, () => [drop()]));
      else if (x && y && !eq(x, y)) out.push(change(cid, `Replace index ${n}`, y, x, (notes) => [drop(), { phase: P.index, sql: fix(x, notes, true) }], ["The index is dropped and built again; writes are blocked meanwhile."]));
    }
    return out;
  };

  each("table", src.tables, tgt.tables, (t) => (t.partKey ? "partitioned table" : "table"), (name, s, t) => {
    const kind = (s ?? t)!.partKey ? "partitioned table" : "table";
    const id = `table:${name}`;
    if (s && !t) {
      const create = change(id, "Create the table", null, tableShow(s), (notes) => [
        { phase: P.table, sql: `CREATE TABLE ${T(name)} (\n${s.columns.map((c) => `  ${columnSql(c, notes)}`).join(",\n")}\n)${s.partKey ? ` PARTITION BY ${fix(s.partKey, notes)}` : ""}` },
        ...[...s.constraints].map(([n, c]) => addConstraint(name, n, c, notes)),
        ...[...s.indexes.values()].map((def) => ({ phase: P.index, sql: fix(def, notes, true) })),
      ]);
      return void push("table", kind, name, "onlySource", [create], tableFlags(s));
    }
    if (t && !s) return void push("table", kind, name, "onlyTarget", [change(id, "Drop the table", tableShow(t), null, () => [{ phase: P.dropTable, sql: `DROP TABLE ${T(name)}`, destructive: true }], ["Every row in the table is deleted with it."])]);
    if (!s || !t) return;
    const changes: Change[] = [];
    const alter = `ALTER TABLE ${T(name)}`;
    const tcols = new Map(t.columns.map((c) => [c.name, c]));
    const scols = new Map(s.columns.map((c) => [c.name, c]));
    if (!!s.partKey !== !!t.partKey || (s.partKey && t.partKey && !eq(s.partKey, t.partKey))) changes.push(change(`${id}:partition`, "Partitioning differs", t.partKey ?? "not partitioned", s.partKey ?? "not partitioned", () => [], ["A table cannot be changed to or from partitioned in place, so no statement is written."]));
    for (const c of s.columns) {
      const cid = `${id}:column:${c.name}`;
      const o = tcols.get(c.name);
      const col = () => q(c.name, "Column");
      if (!o) {
        changes.push(change(cid, `Add column ${c.name}`, null, columnShow(c), (notes) => [{ phase: P.column, sql: `${alter} ADD COLUMN ${columnSql(c, notes)}` }], c.notNull && c.expr === null && !c.identity ? ["The column is NOT NULL and has no default: adding it fails if the target table has rows."] : []));
        continue;
      }
      if (c.generated !== o.generated || (c.generated && !eq(c.expr ?? "", o.expr ?? ""))) {
        changes.push(change(`${cid}:generated`, `Column ${c.name}: generated expression differs`, columnShow(o), columnShow(c), () => [], ["A generated column cannot be changed in place on every PostgreSQL version, so no statement is written. Drop the column and add it again by hand."]));
        continue;
      }
      if (!eq(c.type, o.type)) {
        const widening = isWidening(o.type, c.type);
        changes.push(change(`${cid}:type`, `Column ${c.name}: type`, o.type, c.type, (notes) => [{ phase: P.column, sql: `${alter} ALTER COLUMN ${col()} TYPE ${fix(c.type, notes)}`, destructive: !widening }], [widening ? "The table is rewritten or re-checked under an exclusive lock." : "Values that do not fit the new type are cut short or make the statement fail, and there is no USING clause: add one if the values need converting.", "PostgreSQL refuses to change the type of a column that a view uses: drop that view first and create it again afterwards."]));
      }
      if (c.identity !== o.identity) {
        const word = (i: string) => (i === "a" ? "ALWAYS" : "BY DEFAULT");
        changes.push(
          change(`${cid}:identity`, `Column ${c.name}: identity`, o.identity ? `generated ${word(o.identity).toLowerCase()} as identity` : "not an identity column", c.identity ? `generated ${word(c.identity).toLowerCase()} as identity` : "not an identity column", () => [
            !c.identity ? { phase: P.column, sql: `${alter} ALTER COLUMN ${col()} DROP IDENTITY`, destructive: true } : o.identity ? { phase: P.column, sql: `${alter} ALTER COLUMN ${col()} SET GENERATED ${word(c.identity)}` } : { phase: P.column, sql: `${alter} ALTER COLUMN ${col()} ADD GENERATED ${word(c.identity)} AS IDENTITY` },
          ], !c.identity ? ["Dropping the identity drops its sequence and the next value it held."] : !o.identity ? ["The new identity starts at 1; set its next value by hand if the table has rows. The column must be NOT NULL and have no default."] : []),
        );
      }
      // An identity column has no default of its own; that difference is the identity change above.
      if (!c.generated && !c.identity && !o.identity && (c.expr === null ? o.expr !== null : o.expr === null || !eq(c.expr, o.expr))) {
        changes.push(change(`${cid}:default`, `Column ${c.name}: default`, o.expr ?? "no default", c.expr ?? "no default", (notes) => [{ phase: P.column, sql: c.expr === null ? `${alter} ALTER COLUMN ${col()} DROP DEFAULT` : `${alter} ALTER COLUMN ${col()} SET DEFAULT ${fix(c.expr, notes)}` }]));
      }
      if (c.notNull !== o.notNull) {
        changes.push(change(`${cid}:null`, `Column ${c.name}: ${c.notNull ? "NOT NULL" : "allows NULL"}`, o.notNull ? "not null" : "allows null", c.notNull ? "not null" : "allows null", () => [{ phase: P.column, sql: `${alter} ALTER COLUMN ${col()} ${c.notNull ? "SET" : "DROP"} NOT NULL` }], c.notNull ? ["Fails if the column holds NULLs in the target."] : []));
      }
    }
    for (const o of t.columns) {
      if (!scols.has(o.name)) changes.push(change(`${id}:column:${o.name}`, `Drop column ${o.name}`, columnShow(o), null, () => [{ phase: P.dropColumn, sql: `${alter} DROP COLUMN ${q(o.name, "Column")}`, destructive: true }], ["The values in the column are deleted with it."]));
    }
    for (const n of [...new Set([...s.constraints.keys(), ...t.constraints.keys()])].sort()) {
      const a = s.constraints.get(n);
      const b = t.constraints.get(n);
      const cid = `${id}:constraint:${n}`;
      const what = CON[(a ?? b)!.type] ?? "constraint";
      if (a && !b) changes.push(change(cid, `Add ${what} ${n}`, null, a.def, (notes) => [addConstraint(name, n, a, notes)], ["Fails if rows in the target break it."]));
      else if (b && !a) changes.push(change(cid, `Drop ${what} ${n}`, b.def, null, () => [dropConstraint(name, n, b)]));
      else if (a && b && !eq(a.def, b.def)) changes.push(change(cid, `Replace ${what} ${n}`, b.def, a.def, (notes) => [dropConstraint(name, n, b), addConstraint(name, n, a, notes)], ["The constraint is dropped and added again; adding it fails if rows in the target break it."]));
    }
    changes.push(...indexChanges(id, s.indexes, t.indexes));
    if (changes.length === 0) identical.table.push(name);
    else push("table", kind, name, "different", changes, tableFlags(s));
  });

  // ---- views and materialized views ----
  const createRank = viewOrder(src.views);
  const dropRank = viewOrder(tgt.views);
  const viewKind = (v: View) => (v.materialized ? "materialized view" : "view");
  each("view", src.views, tgt.views, viewKind, (name, s, t) => {
    const id = `view:${name}`;
    const word = (v: View) => (v.materialized ? "MATERIALIZED VIEW" : "VIEW");
    // Views are created after the views they read and dropped before them.
    const create = (v: View, notes: Set<string>, replace = false) => ({ phase: P.view + (createRank.get(name) ?? 0) / (createRank.size + 1), sql: `CREATE ${replace ? "OR REPLACE " : ""}${word(v)} ${T(name)} AS\n${fix(v.def, notes)}` });
    const drop = (v: View) => ({ phase: P.dropView + 1 - ((dropRank.get(name) ?? 0) + 1) / (dropRank.size + 1), sql: `DROP ${word(v)} ${T(name)}`, destructive: true });
    const indexes = (v: View, notes: Set<string>) => [...v.indexes.values()].map((def) => ({ phase: P.owned - 0.5, sql: fix(def, notes, true) }));
    const show = (v: View) => [v.def, ...v.indexes.values()].join("\n");
    if (s && !t) push("view", viewKind(s), name, "onlySource", [change(id, `Create the ${viewKind(s)}`, null, show(s), (notes) => [create(s, notes), ...indexes(s, notes)], s.materialized ? ["The query runs on the target to fill the materialized view."] : [])]);
    else if (t && !s) push("view", viewKind(t), name, "onlyTarget", [change(id, `Drop the ${viewKind(t)}`, t.def, null, () => [drop(t)], t.materialized ? ["Indexes on the materialized view are dropped with it."] : [])]);
    else if (s && t) {
      if (s.materialized === t.materialized && eq(s.def, t.def)) {
        const changes = indexChanges(id, s.indexes, t.indexes);
        return void (changes.length === 0 ? identical.view.push(name) : push("view", viewKind(s), name, "different", changes));
      }
      // CREATE OR REPLACE VIEW may only add columns at the end; anything else needs the view dropped.
      const tc = t.columns.map((c) => bare(c, tgt.schema));
      const sc = s.columns.map((c) => bare(c, src.schema));
      const replaceable = !s.materialized && !t.materialized && tc.every((c, i) => c === sc[i]);
      push("view", viewKind(s), name, "different", [
        replaceable
          ? change(id, "Replace the view", t.def, s.def, (notes) => [create(s, notes, true)])
          : change(id, `Drop and create the ${viewKind(s)}`, show(t), show(s), (notes) => [drop(t), create(s, notes), ...indexes(s, notes)], [
              t.materialized || s.materialized ? "A materialized view cannot be replaced in place: it is dropped with its indexes, filled again by running its query on the target, and the source's indexes are created on it." : "Its columns changed, so the view cannot be replaced in place.",
              "The drop fails if other objects depend on it; privileges granted on it are lost.",
            ]),
      ]);
    }
  });

  // ---- functions and procedures ----
  const routineKind = (r: Routine) => (r.procedure ? "procedure" : "function");
  each("routine", src.routines, tgt.routines, routineKind, (name, s, t) => {
    const id = `routine:${shown(name)}`;
    const drop = (r: Routine) => ({ phase: P.dropRoutine, sql: `DROP ${r.procedure ? "PROCEDURE" : "FUNCTION"} ${T(r.name)}(${checkArgs(r.args)})`, destructive: true });
    const create = (r: Routine, notes: Set<string>) => ({ phase: P.routine, sql: fix(r.def, notes, true) });
    if (s && !t) push("routine", routineKind(s), name, "onlySource", [change(id, `Create the ${routineKind(s)}`, null, s.def, (notes) => [create(s, notes)])]);
    else if (t && !s) push("routine", routineKind(t), name, "onlyTarget", [change(id, `Drop the ${routineKind(t)}`, t.def, null, () => [drop(t)])]);
    else if (s && t) {
      if (eq(s.def, t.def)) return void identical.routine.push(shown(name));
      // CREATE OR REPLACE cannot change what a function returns, or turn it into a procedure.
      const replaceable = s.procedure === t.procedure && eq(s.result ?? "", t.result ?? "");
      push("routine", routineKind(s), name, "different", [
        replaceable ? change(id, `Replace the ${routineKind(s)}`, t.def, s.def, (notes) => [create(s, notes)]) : change(id, `Drop and create the ${routineKind(s)}`, t.def, s.def, (notes) => [drop(t), create(s, notes)], ["What it returns changed, so it cannot be replaced in place. The drop fails if other objects depend on it; privileges granted on it are lost."]),
      ]);
    }
  });

  const uncovered: string[] = [];
  if (!src.skipped.has("table")) {
    const list = (what: string, names: string[]) => {
      if (names.length > 0) uncovered.push(`Source tables with ${what}, which are not compared and not created: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`);
    };
    const tables = [...src.tables.values()];
    list("triggers", tables.filter((t) => t.triggers > 0).map((t) => t.name));
    list("row-level security or policies", tables.filter((t) => t.rls || t.policies > 0).map((t) => t.name));
    list("partitions", tables.filter((t) => t.partKey).map((t) => t.name));
  }
  const skipped = GROUPS.filter((g) => src.skipped.has(g) || tgt.skipped.has(g));
  const pathOf = (x: Snapshot) => (x.path ? x.path.join(", ") || "(empty)" : "unknown");
  const pathWarning = exact
    ? []
    : [
        `The search_path of the two connections does not line up (source: ${pathOf(src)}; target: ${pathOf(tgt)}). A definition names an object without its schema when the search_path finds it, so such a name can mean one object in the source and another in the target: an object may be reported as different or identical wrongly, and a statement may point at the wrong object. For a dependable comparison, connect both sides with the same search_path, either without the compared schema on it or with nothing else on it.`,
      ];
  const warnings = [...pathWarning, ...src.warnings.map((w) => `Source: ${w}`), ...tgt.warnings.map((w) => `Target: ${w}`), ...skipped.map((g) => `${GROUP_LABEL[g]} were not compared, because they could not be read whole on both sides.`)];
  const order = (o: ObjectDiff) => GROUPS.indexOf(o.group);
  return { objects: objects.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)), identical, skipped, warnings, uncovered };
}

// ---- the script ---------------------------------------------------------------------------------

export const allChanges = (c: Comparison): Change[] => c.objects.flatMap((o) => o.changes);

/** What is ticked to begin with: every change that has statements and destroys nothing. */
export const defaultSelection = (c: Comparison): Set<string> => new Set(allChanges(c).filter((x) => x.stmts.length > 0 && !x.destructive).map((x) => x.id));

export interface ScriptStmt extends MigrationStmt {
  /** The change the statement belongs to, and its notes. */
  title: string;
  notes: string[];
}

/** The statements of the ticked changes, in the order they must run. */
export function buildScript(c: Comparison, selected: ReadonlySet<string>): ScriptStmt[] {
  const out: ScriptStmt[] = [];
  for (const o of c.objects) for (const x of o.changes) if (selected.has(x.id)) for (const s of x.stmts) out.push({ ...s, title: `${o.kind} ${o.name}: ${x.title}`, notes: x.notes });
  // A stable sort: statements of one phase keep the order of the objects.
  return out.map((s, i) => ({ s, i })).sort((a, b) => a.s.phase - b.s.phase || a.i - b.i).map((x) => x.s);
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");

/** The statements that must be committed on their own first, and the rest. */
export const splitScript = (stmts: ScriptStmt[]): { first: ScriptStmt[]; rest: ScriptStmt[] } => ({ first: stmts.filter((s) => s.commitFirst), rest: stmts.filter((s) => !s.commitFirst) });

/** The script as text for Copy and "Open in SQL tab": each statement under a comment that says what it is for. */
export function scriptText(stmts: ScriptStmt[], header: string): string {
  const { first, rest } = splitScript(stmts);
  const lines = [`-- ${oneLine(header)}`, "-- Review before running. Statements marked DESTRUCTIVE delete data or objects.", ""];
  const add = (s: ScriptStmt) => {
    lines.push(`-- ${s.destructive ? "DESTRUCTIVE. " : ""}${oneLine(s.title)}`);
    for (const n of s.notes) lines.push(`--   ${oneLine(n)}`);
    lines.push(`${s.sql};`, "");
  };
  if (first.length > 0) lines.push("-- These run outside the transaction: a new enum value must be committed before it is used.");
  first.forEach(add);
  if (rest.length > 0) {
    lines.push("BEGIN;", "");
    rest.forEach(add);
    lines.push("COMMIT;", "");
  }
  return lines.join("\n");
}
