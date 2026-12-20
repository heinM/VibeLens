// PostgreSQL object permissions: who holds which privilege on one database, schema, table, view,
// sequence, function or procedure, the objects it contains, and the GRANT / REVOKE statements for
// a change. Pure, like pgAccess: the Permissions tab runs the reads and shows every statement
// for review before it runs.
//
// The ACL reads return role oids, never role names. Names come from the roles read of pgAccess
// (`pg_roles`), which Rust exempts from value masking (masking/catalog.rs); the reads here are
// not exempt and do not need to be, so that allow-list stays as short as it was. Rust tests
// (permissions_masking_test.rs) run their rows through masking: oids, privilege names, booleans,
// the version number and ordinary names pass untouched. A schema, object or argument name that
// itself looks like personal data arrives as a marker object instead of text; the parsers here
// take only plain text, leave such a row out and say so.
import type { Cell } from "../../ipc/types";
import { AccessSqlError, checkName, errorOf, numberOrNull, quoteIdent, rowsOf, stmt, text, truthy, type ReadQuery, type ReadResults, type Stmt } from "./accessModel";

export type PgObjectKind = "database" | "schema" | "table" | "partitionedTable" | "foreignTable" | "view" | "materializedView" | "sequence" | "function" | "procedure";
export type PrivClass = "database" | "schema" | "relation" | "sequence" | "routine";

export interface PgObject {
  kind: PgObjectKind;
  /** Empty for a database and for a schema. */
  schema: string;
  /** The database, schema, relation or routine name. */
  name: string;
  /** Identity arguments of a function or procedure, without the parentheses; null otherwise. */
  args: string | null;
}

const KINDS: readonly PgObjectKind[] = ["database", "schema", "table", "partitionedTable", "foreignTable", "view", "materializedView", "sequence", "function", "procedure"];
export const isPgObjectKind = (k: unknown): k is PgObjectKind => typeof k === "string" && (KINDS as readonly string[]).includes(k);

export const KIND_LABEL: Record<PgObjectKind, string> = {
  database: "Database",
  schema: "Schema",
  table: "Table",
  partitionedTable: "Partitioned table",
  foreignTable: "Foreign table",
  view: "View",
  materializedView: "Materialized view",
  sequence: "Sequence",
  function: "Function",
  procedure: "Procedure",
};

export const classOf = (kind: PgObjectKind): PrivClass => (kind === "database" || kind === "schema" || kind === "sequence" ? kind : kind === "function" || kind === "procedure" ? "routine" : "relation");

export const CLASS_LABEL: Record<PrivClass, string> = { database: "Databases", schema: "Schemas", relation: "Tables and views", sequence: "Sequences", routine: "Functions and procedures" };

const PRIVILEGES: Record<PrivClass, string[]> = {
  database: ["CONNECT", "CREATE", "TEMPORARY"],
  schema: ["USAGE", "CREATE"],
  relation: ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"],
  sequence: ["USAGE", "SELECT", "UPDATE"],
  routine: ["EXECUTE"],
};

/** MAINTAIN (VACUUM, ANALYZE, REFRESH, …) is a table privilege from PostgreSQL 17. */
const MAINTAIN_FROM = 170000;

/** The privileges that can be granted on objects of a class, on a server of this version. */
export function privilegesFor(cls: PrivClass, versionNum: number | null): string[] {
  return cls === "relation" && versionNum !== null && versionNum >= MAINTAIN_FROM ? [...PRIVILEGES.relation, "MAINTAIN"] : PRIVILEGES[cls];
}

export const PRIVILEGE_HINT: Record<string, string> = {
  CONNECT: "Connect to the database.",
  TEMPORARY: "Create temporary tables.",
  USAGE: "Schema: look up the objects in it. Sequence: currval and nextval.",
  CREATE: "Database: create schemas. Schema: create objects in it.",
  SELECT: "Read rows; on a sequence, read its current value.",
  INSERT: "Add rows.",
  UPDATE: "Change rows; on a sequence, nextval and setval.",
  DELETE: "Remove rows.",
  TRUNCATE: "Empty the table.",
  REFERENCES: "Create a foreign key that points at the table.",
  TRIGGER: "Create a trigger on the table.",
  MAINTAIN: "VACUUM, ANALYZE, CLUSTER, REFRESH MATERIALIZED VIEW, REINDEX and LOCK TABLE.",
  EXECUTE: "Call the function or procedure.",
};

/** `aclexplode` reports the pseudo-role PUBLIC (every role) as oid 0. */
export const PUBLIC_OID = "0";

// ---- writing SQL ------------------------------------------------------------------------------

/**
 * `$q$text$q$`: a string constant in which neither quotes nor backslashes mean anything, so it
 * reads the same whatever standard_conforming_strings is. The tag grows until the text cannot end it.
 */
export function dollarQuote(s: string): string {
  let tag = "q";
  while (s.includes(`$${tag}$`)) tag += "q";
  return `$${tag}$${s}$${tag}$`;
}

/**
 * The identity arguments of a routine, as the server wrote them (`a integer, VARIADIC b text[]`).
 * They go into a statement as they are, so anything that is not a plain argument list is refused:
 * outside a quoted identifier only letters, digits, `_ , . [ ]`, spaces and balanced parentheses.
 */
export function checkArgs(args: string): string {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (quoted) {
      if (c === "\u0000") break;
      if (c === '"') {
        if (args[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (--depth < 0) break;
    } else if (!/[\p{L}\p{N}_ ,.[\]]/u.test(c)) {
      depth = -1;
      break;
    }
  }
  if (quoted || depth !== 0 || args.includes("\u0000")) throw new AccessSqlError("The argument list of this routine cannot be written into a statement safely. Use a SQL tab for this one.");
  return args.trim();
}

const qualified = (o: PgObject): string => `${quoteIdent(checkName(o.schema, "Schema", 63))}.${quoteIdent(checkName(o.name, "Name", 63))}`;

/** The object as it is named after `ON <keyword>`. */
function nameSql(o: PgObject): string {
  if (o.kind === "database" || o.kind === "schema") return quoteIdent(checkName(o.name, KIND_LABEL[o.kind], 63));
  if (classOf(o.kind) === "routine") return `${qualified(o)}(${checkArgs(o.args ?? "")})`;
  return qualified(o);
}

const KEYWORD: Record<PgObjectKind, string> = {
  database: "DATABASE",
  schema: "SCHEMA",
  table: "TABLE",
  partitionedTable: "TABLE",
  foreignTable: "TABLE",
  view: "TABLE",
  materializedView: "TABLE",
  sequence: "SEQUENCE",
  function: "FUNCTION",
  procedure: "PROCEDURE",
};

export const objectSql = (o: PgObject): string => `${KEYWORD[o.kind]} ${nameSql(o)}`;

/** How the object is shown: `sales.orders`, `sales.total(a integer)`, `shop`. */
export function objectLabel(o: PgObject): string {
  if (o.kind === "database" || o.kind === "schema") return o.name;
  return `${o.schema}.${o.name}${classOf(o.kind) === "routine" ? `(${o.args ?? ""})` : ""}`;
}

export const objectKey = (o: PgObject): string => [o.kind, o.schema, o.name, o.args ?? ""].join("\u0001");

/** A grantee: PUBLIC, or a role by the name the server gave. */
export interface Grantee {
  oid: string;
  name: string;
}

const granteeSql = (g: Grantee): string => (g.oid === PUBLIC_OID ? "PUBLIC" : quoteIdent(checkName(g.name, "Role", 63)));

function checkPrivs(privileges: string[], cls: PrivClass): string[] {
  // MAINTAIN is accepted whatever the version: an existing grant of it can always be revoked.
  const allowed = privilegesFor(cls, MAINTAIN_FROM);
  const out = allowed.filter((p) => privileges.includes(p));
  if (out.length !== new Set(privileges).size) throw new AccessSqlError("A privilege that does not apply to this kind of object was chosen.");
  return out;
}

// ---- reading the privileges of one object -----------------------------------------------------

const ACL_COLUMNS = "a.grantee::text AS grantee_oid, a.grantor::text AS grantor_oid, a.privilege_type::text AS privilege, a.is_grantable AS grantable, current_setting('server_version_num') AS version_num";

/** One read: the object's owner and its access list, with PostgreSQL's built-in defaults when no grant was ever made. */
export function aclQuery(o: PgObject): ReadQuery {
  const cls = classOf(o.kind);
  const name = dollarQuote(checkName(o.name, "Name", 63));
  const order = " ORDER BY 3, 5";
  let sql: string;
  if (cls === "database") {
    sql = `SELECT d.datdba::text AS owner_oid, (d.datacl IS NULL) AS acl_default, ${ACL_COLUMNS}, 0 AS column_acls FROM pg_catalog.pg_database d LEFT JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a ON true WHERE d.datname = ${name}`;
  } else if (cls === "schema") {
    sql = `SELECT n.nspowner::text AS owner_oid, (n.nspacl IS NULL) AS acl_default, ${ACL_COLUMNS}, 0 AS column_acls FROM pg_catalog.pg_namespace n LEFT JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a ON true WHERE n.nspname = ${name}`;
  } else {
    const schema = dollarQuote(checkName(o.schema, "Schema", 63));
    if (cls === "routine") {
      sql = `SELECT p.proowner::text AS owner_oid, (p.proacl IS NULL) AS acl_default, ${ACL_COLUMNS}, 0 AS column_acls FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace LEFT JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a ON true WHERE n.nspname = ${schema} AND p.proname = ${name} AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ${dollarQuote(checkArgs(o.args ?? ""))}`;
    } else {
      const seq = cls === "sequence";
      sql = `SELECT c.relowner::text AS owner_oid, (c.relacl IS NULL) AS acl_default, ${ACL_COLUMNS}, (SELECT count(*) FROM pg_catalog.pg_attribute t WHERE t.attrelid = c.oid AND t.attacl IS NOT NULL AND NOT t.attisdropped) AS column_acls FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('${seq ? "s" : "r"}', c.relowner))) a ON true WHERE n.nspname = ${schema} AND c.relname = ${name} AND c.relkind IN (${seq ? "'S'" : "'r','p','v','m','f'"})`;
    }
  }
  return { key: "acl", sql: sql + order };
}

/** What a grantee holds: privilege → whether it may grant it on. */
export type Held = Map<string, boolean>;

export interface ObjectAcl {
  /** False when the object was not found (dropped, renamed, or in another database). */
  found: boolean;
  ownerOid: string | null;
  /** No grant was ever made on the object: what is shown is PostgreSQL's built-in default. */
  isDefault: boolean;
  versionNum: number | null;
  /** Columns with grants of their own (not shown; they are managed in SQL). */
  columnAcls: number;
  /** By grantee oid (`PUBLIC_OID` for PUBLIC). */
  held: Map<string, Held>;
  /** Grantee oid → oids of the roles that made its grants, when not the owner. */
  grantors: Map<string, string[]>;
  warnings: string[];
}

/** A cell that holds something, but not as plain text, a number or a boolean: a masked or cut value (`{"$masked": …}`). */
const unreadable = (c: Cell | undefined): boolean => typeof c === "object" && c !== null;

/** A role oid as the reads return it (`0` to `4294967295`, as text), or "" for anything else. */
const oidText = (c: Cell | undefined): string => {
  const t = text(c);
  return /^\d{1,10}$/.test(t) ? t : "";
};

export function parseAcl(res: ReadResults): ObjectAcl {
  const out: ObjectAcl = { found: false, ownerOid: null, isDefault: false, versionNum: null, columnAcls: 0, held: new Map(), grantors: new Map(), warnings: [] };
  const e = errorOf(res, "acl");
  if (e) {
    out.warnings.push(`The privileges could not be read: ${e}`);
    return out;
  }
  const rows = rowsOf(res, "acl");
  if (rows.length === 0) return out;
  out.found = true;
  out.ownerOid = oidText(rows[0].owner_oid) || null;
  out.isDefault = truthy(rows[0].acl_default);
  out.versionNum = numberOrNull(rows[0].version_num);
  out.columnAcls = numberOrNull(rows[0].column_acls) ?? 0;
  // None of these is a name, so masking leaves them alone (the Rust tests hold that). Should one
  // arrive as anything but text all the same, say so: an owner or a version silently missing
  // would show the wrong chips and columns.
  const first = rows[0];
  if (out.ownerOid === null || out.versionNum === null || unreadable(first.acl_default) || unreadable(first.column_acls)) {
    out.warnings.push("Part of what the server reported about this object (its owner, the server version or its default privileges) could not be read as text. What is shown may be incomplete.");
  }
  let skipped = 0;
  for (const r of rows) {
    // An object whose access list is empty still gives one row, with no grantee.
    if (r.grantee_oid === null && r.privilege === null) continue;
    const grantee = oidText(r.grantee_oid);
    const privilege = text(r.privilege);
    // A grant is shown only when all of it was read; one that was not is never guessed at.
    if (!grantee || !/^[A-Z]+$/.test(privilege) || unreadable(r.grantable) || unreadable(r.grantor_oid)) {
      skipped++;
      continue;
    }
    let held = out.held.get(grantee);
    if (!held) out.held.set(grantee, (held = new Map()));
    // The same privilege can be granted by more than one role; it can be passed on if any of them allowed it.
    held.set(privilege, (held.get(privilege) ?? false) || truthy(r.grantable));
    const grantor = oidText(r.grantor_oid);
    if (grantor && grantor !== out.ownerOid) {
      const list = out.grantors.get(grantee) ?? [];
      if (!list.includes(grantor)) out.grantors.set(grantee, [...list, grantor]);
    }
  }
  if (skipped) out.warnings.push(`${skipped} ${skipped === 1 ? "grant was" : "grants were"} left out because ${skipped === 1 ? "it" : "they"} could not be read as text. Use a SQL tab to see ${skipped === 1 ? "it" : "them"}.`);
  return out;
}

// ---- the objects an object contains -----------------------------------------------------------

export const MAX_CONTAINED = 5000;

/** What is listed under an object: a database's schemas, a schema's objects, a partitioned table's partitions. */
export function containedTitle(kind: PgObjectKind): string | null {
  return kind === "database" ? "Schemas in this database" : kind === "schema" ? "Objects in this schema" : kind === "partitionedTable" ? "Partitions" : null;
}

const RELKIND_CASE = "CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materializedView' WHEN 'f' THEN 'foreignTable' WHEN 'p' THEN 'partitionedTable' ELSE 'table' END";

/** The read that lists them, or null when the object contains nothing. One row more than the cap is asked for, to tell when the list is cut. */
export function containedQuery(o: PgObject): ReadQuery | null {
  const limit = ` LIMIT ${MAX_CONTAINED + 1}`;
  if (o.kind === "database") {
    return {
      key: "contained",
      sql: `SELECT 'schema' AS obj_kind, '' AS obj_schema, n.nspname::text AS obj_name, '' AS obj_args, n.nspowner::text AS owner_oid FROM pg_catalog.pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 3${limit}`,
    };
  }
  if (o.kind === "schema") {
    const schema = dollarQuote(checkName(o.name, "Schema", 63));
    return {
      key: "contained",
      sql:
        `SELECT ${RELKIND_CASE} AS obj_kind, n.nspname::text AS obj_schema, c.relname::text AS obj_name, '' AS obj_args, c.relowner::text AS owner_oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema} AND c.relkind IN ('r','p','v','m','f','S')` +
        ` UNION ALL SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END, n.nspname::text, p.proname::text, pg_catalog.pg_get_function_identity_arguments(p.oid), p.proowner::text FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${schema}` +
        ` ORDER BY 1, 3, 4${limit}`,
    };
  }
  if (o.kind === "partitionedTable") {
    const schema = dollarQuote(checkName(o.schema, "Schema", 63));
    const name = dollarQuote(checkName(o.name, "Name", 63));
    return {
      key: "contained",
      sql:
        `WITH RECURSIVE parts AS (SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhparent JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema} AND c.relname = ${name} UNION ALL SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN parts p ON i.inhparent = p.inhrelid)` +
        ` SELECT ${RELKIND_CASE} AS obj_kind, n.nspname::text AS obj_schema, c.relname::text AS obj_name, '' AS obj_args, c.relowner::text AS owner_oid FROM parts JOIN pg_catalog.pg_class c ON c.oid = parts.inhrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ORDER BY 2, 3${limit}`,
    };
  }
  return null;
}

export interface Contained {
  object: PgObject;
  ownerOid: string | null;
}

export function parseContained(res: ReadResults): { objects: Contained[]; truncated: boolean; warnings: string[] } {
  const e = errorOf(res, "contained");
  if (e) return { objects: [], truncated: false, warnings: [`The contained objects could not be read: ${e}`] };
  const objects: Contained[] = [];
  let unreadable = 0;
  for (const r of rowsOf(res, "contained")) {
    const kind = text(r.obj_kind);
    const name = text(r.obj_name);
    // A name that did not arrive as text (masked as personal data, or cut) cannot be put into a statement.
    // Kind and name must be text themselves: a number or a boolean is not a name the server gave.
    if (typeof r.obj_kind !== "string" || typeof r.obj_name !== "string" || !isPgObjectKind(kind) || !name || typeof r.obj_args !== "string" || typeof r.obj_schema !== "string" || (kind !== "schema" && !r.obj_schema)) {
      unreadable++;
      continue;
    }
    objects.push({ object: { kind, schema: r.obj_schema, name, args: classOf(kind) === "routine" ? r.obj_args : null }, ownerOid: text(r.owner_oid) || null });
  }
  const truncated = objects.length + unreadable > MAX_CONTAINED;
  const warnings: string[] = [];
  if (truncated) warnings.push(`Only the first ${MAX_CONTAINED.toLocaleString("en")} are listed. For the rest, use Roles & access (Grant → All tables in a schema) or a SQL tab.`);
  if (unreadable) warnings.push(`${unreadable} ${unreadable === 1 ? "name was" : "names were"} left out because ${unreadable === 1 ? "it" : "they"} could not be read as text.`);
  return { objects: objects.slice(0, MAX_CONTAINED), truncated, warnings };
}

// ---- changing the privileges of one object ----------------------------------------------------

/**
 * The statements that take `current` to `wanted` for one grantee. Revokes come first, so a
 * statement that fails leaves fewer privileges rather than more.
 */
export function diffGrantee(o: PgObject, g: Grantee, current: Held, wanted: Held): Stmt[] {
  const cls = classOf(o.kind);
  const on = objectSql(o);
  const who = granteeSql(g);
  const revoke: string[] = [];
  const revokeOption: string[] = [];
  const grant: string[] = [];
  const grantOption: string[] = [];
  for (const [p, canGrant] of current) {
    if (!wanted.has(p)) revoke.push(p);
    else if (canGrant && !wanted.get(p)) revokeOption.push(p);
  }
  for (const [p, canGrant] of wanted) {
    if (canGrant && current.get(p) !== true) grantOption.push(p);
    else if (!canGrant && !current.has(p)) grant.push(p);
  }
  if (grantOption.length > 0 && g.oid === PUBLIC_OID) throw new AccessSqlError("PUBLIC cannot be given the right to grant a privilege on; PostgreSQL allows that only for a role.");
  // A privilege being taken away is named as the server reported it, whatever this version offers.
  const reported = (list: string[]) => {
    if (list.some((p) => !/^[A-Z]+$/.test(p))) throw new AccessSqlError("The server reported a privilege name that cannot be written into a statement. Use a SQL tab for this one.");
    return list.join(", ");
  };
  const offered = (list: string[]) => checkPrivs(list, cls).join(", ");
  const out: Stmt[] = [];
  if (revoke.length) out.push(stmt(`REVOKE ${reported(revoke)} ON ${on} FROM ${who}`));
  if (revokeOption.length) out.push(stmt(`REVOKE GRANT OPTION FOR ${reported(revokeOption)} ON ${on} FROM ${who}`));
  if (grant.length) out.push(stmt(`GRANT ${offered(grant)} ON ${on} TO ${who}`));
  if (grantOption.length) out.push(stmt(`GRANT ${offered(grantOption)} ON ${on} TO ${who} WITH GRANT OPTION`));
  return out;
}

export const sameHeld = (a: Held, b: Held): boolean => a.size === b.size && [...a].every(([p, g]) => b.get(p) === g);

/** Clicking a cell moves it on: not granted → granted → granted and may grant it on → not granted. PUBLIC skips the third. */
export function nextCell(held: Held, privilege: string, isPublic: boolean): Held {
  const next = new Map(held);
  if (!held.has(privilege)) next.set(privilege, false);
  else if (held.get(privilege) === false && !isPublic) next.set(privilege, true);
  else next.delete(privilege);
  return next;
}

// ---- the same change on many objects ----------------------------------------------------------

export interface BulkSpec {
  action: "grant" | "revoke";
  grantees: Grantee[];
  /** The objects to change; each class gets the privileges chosen for it. */
  objects: PgObject[];
  privileges: Partial<Record<PrivClass, string[]>>;
  withGrantOption: boolean;
  /** Also the object that contains them: its own privileges (USAGE on the schema, CONNECT on the database). */
  parent: { object: PgObject; privileges: string[] } | null;
  /** Schema only: also for objects created later in this schema by the role running the statement. */
  defaultsInSchema: string | null;
}

/** Objects named in one statement; keeps a statement readable and well under any length limit. */
const PER_STATEMENT = 50;

const DEFAULT_CLASS_WORD: Partial<Record<PrivClass, string>> = { relation: "TABLES", sequence: "SEQUENCES", routine: "ROUTINES" };

export function bulkStatements(spec: BulkSpec): Stmt[] {
  if (spec.grantees.length === 0) throw new AccessSqlError("Choose at least one role.");
  const grant = spec.action === "grant";
  if (grant && spec.withGrantOption && spec.grantees.some((g) => g.oid === PUBLIC_OID)) throw new AccessSqlError("PUBLIC cannot be given the right to grant a privilege on; PostgreSQL allows that only for a role.");
  const who = spec.grantees.map(granteeSql).join(", ");
  const tail = grant ? ` TO ${who}${spec.withGrantOption ? " WITH GRANT OPTION" : ""}` : ` FROM ${who}`;
  const verb = grant ? "GRANT" : "REVOKE";
  const out: Stmt[] = [];
  const parent = spec.parent && spec.parent.privileges.length > 0 ? stmt(`${verb} ${checkPrivs(spec.parent.privileges, classOf(spec.parent.object.kind)).join(", ")} ON ${objectSql(spec.parent.object)}${tail}`) : null;
  // Granting: the container first, so the objects are reachable as soon as they are granted.
  if (parent && grant) out.push(parent);
  // One statement names objects of one keyword (TABLE, SEQUENCE, FUNCTION, PROCEDURE, SCHEMA).
  const byKeyword = new Map<string, { cls: PrivClass; objects: PgObject[] }>();
  for (const o of spec.objects) {
    const cls = classOf(o.kind);
    if (!spec.privileges[cls]?.length) continue;
    const entry = byKeyword.get(KEYWORD[o.kind]) ?? { cls, objects: [] };
    entry.objects.push(o);
    byKeyword.set(KEYWORD[o.kind], entry);
  }
  for (const [keyword, { cls, objects }] of byKeyword) {
    const privs = checkPrivs(spec.privileges[cls] ?? [], cls).join(", ");
    for (let i = 0; i < objects.length; i += PER_STATEMENT) {
      out.push(stmt(`${verb} ${privs} ON ${keyword} ${objects.slice(i, i + PER_STATEMENT).map(nameSql).join(", ")}${tail}`));
    }
  }
  if (spec.defaultsInSchema !== null) {
    const schema = quoteIdent(checkName(spec.defaultsInSchema, "Schema", 63));
    for (const cls of ["relation", "sequence", "routine"] as const) {
      const privs = spec.privileges[cls];
      if (!privs?.length) continue;
      out.push(stmt(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} ${verb} ${checkPrivs(privs, cls).join(", ")} ON ${DEFAULT_CLASS_WORD[cls]}${tail}`));
    }
  }
  if (parent && !grant) out.push(parent);
  if (out.length === 0) throw new AccessSqlError("Choose at least one privilege for the objects that are selected.");
  return out;
}
