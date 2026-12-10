// PostgreSQL roles: pg_roles and pg_auth_members for who exists and who belongs to what, the ACL
// columns (through aclexplode) for what a role may do. Reads filter by role oid, so no name is
// ever spliced into a catalog query.
import {
  AccessSqlError,
  MASK,
  checkName,
  checkPrivileges,
  checkSecret,
  errorOf,
  numberOrNull,
  quoteIdent,
  rowsOf,
  stmt,
  text,
  truthy,
  type AccessDialect,
  type AccessOverview,
  type AlterSpec,
  type GrantRow,
  type GrantScope,
  type Principal,
  type Stmt,
  type TargetDef,
} from "./accessModel";

/**
 * `'text'` for PostgreSQL. A backslash is refused rather than escaped: it is an escape character
 * when the server runs with standard_conforming_strings off, so no spelling is right on every server.
 */
export function pgLiteral(s: string, what = "The value"): string {
  if (s.includes("\\")) throw new AccessSqlError(`${what} contains a backslash, which PostgreSQL reads differently depending on standard_conforming_strings. Use a SQL tab for this one.`);
  return `'${s.replace(/'/g, "''")}'`;
}

const ATTRS: { id: string; on: string; off: string; column: string; label: string; hint: string }[] = [
  { id: "login", on: "LOGIN", off: "NOLOGIN", column: "rolcanlogin", label: "Can sign in", hint: "LOGIN: a user. Without it the role is a group of privileges." },
  { id: "superuser", on: "SUPERUSER", off: "NOSUPERUSER", column: "rolsuper", label: "Superuser", hint: "Bypasses every permission check. Managed services (RDS, Aurora, Azure) do not allow it." },
  { id: "createdb", on: "CREATEDB", off: "NOCREATEDB", column: "rolcreatedb", label: "Create databases", hint: "CREATEDB" },
  { id: "createrole", on: "CREATEROLE", off: "NOCREATEROLE", column: "rolcreaterole", label: "Manage roles", hint: "CREATEROLE: create, alter and drop other roles." },
  { id: "inherit", on: "INHERIT", off: "NOINHERIT", column: "rolinherit", label: "Inherits privileges", hint: "INHERIT: uses the privileges of roles it is a member of without SET ROLE." },
  { id: "replication", on: "REPLICATION", off: "NOREPLICATION", column: "rolreplication", label: "Replication", hint: "REPLICATION: may start streaming replication and backups." },
  { id: "bypassrls", on: "BYPASSRLS", off: "NOBYPASSRLS", column: "rolbypassrls", label: "Bypass row security", hint: "BYPASSRLS: ignores row-level security policies." },
];

const TABLE_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const TARGETS: TargetDef[] = [
  { type: "database", label: "Database", fields: [{ key: "database", label: "Database" }], privileges: ["CONNECT", "CREATE", "TEMPORARY"] },
  { type: "schema", label: "Schema", fields: [{ key: "schema", label: "Schema" }], privileges: ["USAGE", "CREATE"] },
  { type: "allTables", label: "All tables in a schema", fields: [{ key: "schema", label: "Schema" }], privileges: TABLE_PRIVS },
  { type: "table", label: "Table or view", fields: [{ key: "schema", label: "Schema" }, { key: "table", label: "Table or view" }], privileges: TABLE_PRIVS },
];

const isSystem = (name: string) => /^pg_/.test(name) || /^(rds|rdsadmin|rds_[a-z_]+|azure_[a-z_]+|azuresu|cloudsql[a-z_]*|aws_[a-z_]+)$/.test(name);

const ref = (p: Principal) => quoteIdent(p.name);

function oid(p: Principal): string {
  if (!p.ref || !/^\d+$/.test(p.ref)) throw new AccessSqlError(`The id of ${p.name} is not known; refresh and try again.`);
  return p.ref;
}

function validUntilClause(v: string): string {
  const t = v.trim();
  return `VALID UNTIL ${pgLiteral(t === "" ? "infinity" : checkName(t, "Valid until", 64), "Valid until")}`;
}

function connLimitClause(n: number | null): string {
  if (n !== null && (!Number.isInteger(n) || n < -1)) throw new AccessSqlError("The connection limit is a whole number, or empty for no limit.");
  return `CONNECTION LIMIT ${n === null ? -1 : n}`;
}

function objectSql(scope: GrantScope, schemaOrDb: string, name: string): string | null {
  if (scope === "database") return `DATABASE ${quoteIdent(schemaOrDb)}`;
  if (scope === "schema") return `SCHEMA ${quoteIdent(schemaOrDb)}`;
  if (scope === "table" || scope === "view") return `TABLE ${quoteIdent(schemaOrDb)}.${quoteIdent(name)}`;
  if (scope === "sequence") return `SEQUENCE ${quoteIdent(schemaOrDb)}.${quoteIdent(name)}`;
  return null;
}

export const pgAccess: AccessDialect = {
  engineLabel: "PostgreSQL",
  kinds: [
    { kind: "user", label: "User", hint: "A role that can sign in (LOGIN)." },
    { kind: "role", label: "Role", hint: "A group of privileges that users are made members of (NOLOGIN)." },
  ],
  attrs: ATTRS.map((a) => ({ id: a.id, label: a.label, hint: a.hint, kinds: ["user", "role"] })),
  hasHost: false,
  transactional: true,
  hasPassword: () => true,
  hasConnLimit: () => true,
  hasValidUntil: () => true,
  canRename: () => true,
  canJoin: (role, member) => role.id !== member.id,
  hasAdminOption: () => true,
  hasGrantOption: true,
  grantScopeNote: (database) => `Database privileges are for every database; schema, table and sequence privileges are the ones in ${database ? `database ${database}` : "the connection's database"}. Privileges a role gets through membership are not repeated here.`,

  overviewQueries: () => [
    {
      key: "roles",
      sql: "SELECT r.oid::text AS oid, r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls, r.rolconnlimit, r.rolvaliduntil::text AS valid_until FROM pg_catalog.pg_roles r ORDER BY r.rolname",
    },
    {
      key: "members",
      sql: "SELECT r.rolname AS role, m.rolname AS member, am.admin_option FROM pg_catalog.pg_auth_members am JOIN pg_catalog.pg_roles r ON r.oid = am.roleid JOIN pg_catalog.pg_roles m ON m.oid = am.member ORDER BY 1, 2",
    },
    {
      key: "me",
      sql: "SELECT current_user::text AS me, (SELECT rolsuper OR rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_manage",
    },
  ],

  parseOverview(res): AccessOverview {
    const warnings: string[] = [];
    const rolesError = errorOf(res, "roles");
    if (rolesError) warnings.push(`The roles could not be read: ${rolesError}`);
    const membersError = errorOf(res, "members");
    if (membersError) warnings.push(`Role memberships could not be read: ${membersError}`);
    const principals: Principal[] = rowsOf(res, "roles").map((r) => {
      const name = text(r.rolname);
      const canLogin = truthy(r.rolcanlogin);
      const limit = numberOrNull(r.rolconnlimit);
      const until = text(r.valid_until);
      return {
        id: name,
        name,
        host: null,
        kind: canLogin ? "user" : "role",
        canLogin,
        superuser: truthy(r.rolsuper),
        attrs: Object.fromEntries(ATTRS.map((a) => [a.id, truthy(r[a.column])])),
        connLimit: limit === null || limit < 0 ? null : limit,
        validUntil: until && until !== "infinity" ? until : null,
        system: isSystem(name),
        notes: [],
        ref: text(r.oid) || null,
      };
    });
    const me = rowsOf(res, "me")[0];
    return {
      me: me ? text(me.me) || null : null,
      canManage: me && me.can_manage !== null ? truthy(me.can_manage) : null,
      principals,
      memberships: rowsOf(res, "members").map((m) => ({ role: text(m.role), member: text(m.member), admin: truthy(m.admin_option) })),
      warnings,
    };
  },

  grantQueries(p) {
    const id = oid(p);
    return [
      {
        key: "grants",
        sql: [
          `SELECT 'database' AS scope, d.datname::text AS parent, '' AS name, a.privilege_type, a.is_grantable FROM pg_catalog.pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a WHERE a.grantee = ${id}`,
          `SELECT 'schema', n.nspname::text, '', a.privilege_type, a.is_grantable FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a WHERE a.grantee = ${id}`,
          `SELECT CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END, n.nspname::text, c.relname::text, a.privilege_type, a.is_grantable FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE a.grantee = ${id}`,
        ].join(" UNION ALL ") + " ORDER BY 1, 2, 3, 4 LIMIT 5000",
      },
      {
        key: "owned",
        sql: `SELECT (SELECT count(*) FROM pg_catalog.pg_class WHERE relowner = ${id}) + (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspowner = ${id}) + (SELECT count(*) FROM pg_catalog.pg_database WHERE datdba = ${id}) AS owned`,
      },
    ];
  },

  parseGrants(p, res) {
    const warnings: string[] = [];
    const e = errorOf(res, "grants");
    if (e) warnings.push(`Privileges could not be read: ${e}`);
    const owned = numberOrNull(rowsOf(res, "owned")[0]?.owned);
    if (owned) warnings.push(`${p.name} owns ${owned} ${owned === 1 ? "object" : "objects"} here (owners have every privilege on what they own). It cannot be dropped until they are reassigned or dropped.`);
    const byObject = new Map<string, GrantRow & { parent: string; name: string }>();
    for (const r of rowsOf(res, "grants")) {
      const scope = text(r.scope) as GrantScope;
      const parent = text(r.parent);
      const name = text(r.name);
      const key = `${scope}\u0000${parent}\u0000${name}`;
      let row = byObject.get(key);
      if (!row) {
        row = { scope, object: name ? `${parent}.${name}` : parent, privileges: [], grantable: false, revoke: null, parent, name };
        byObject.set(key, row);
      }
      row.privileges.push(text(r.privilege_type));
      row.grantable = row.grantable || truthy(r.is_grantable);
    }
    const grants = [...byObject.values()].map(({ parent, name, ...row }) => {
      const on = objectSql(row.scope, parent, name);
      return { ...row, revoke: on ? [stmt(`REVOKE ALL PRIVILEGES ON ${on} FROM ${ref(p)}`)] : null };
    });
    return { grants, warnings };
  },

  create(spec, all) {
    const name = checkName(spec.name, "Name", 63);
    const words = [`CREATE ROLE ${quoteIdent(name)} WITH`, spec.kind === "user" ? "LOGIN" : "NOLOGIN"];
    for (const a of ATTRS) {
      if (a.id === "login") continue;
      // INHERIT is the default; say so only when it is turned off.
      if (a.id === "inherit") {
        if (spec.attrs.inherit === false) words.push(a.off);
      } else if (spec.attrs[a.id]) words.push(a.on);
    }
    if (spec.connLimit !== null) words.push(connLimitClause(spec.connLimit));
    if (spec.validUntil.trim()) words.push(validUntilClause(spec.validUntil));
    let sql = words.join(" ");
    let display = sql;
    if (spec.password) {
      sql += ` PASSWORD ${pgLiteral(checkSecret(spec.password, "Password"), "The password")}`;
      display += ` PASSWORD ${MASK}`;
    }
    const out: Stmt[] = [{ sql, display }];
    for (const id of spec.memberOf) {
      const role = all.find((x) => x.id === id);
      if (role) out.push(stmt(`GRANT ${ref(role)} TO ${quoteIdent(name)}`));
    }
    return out;
  },

  alter(p, next: AlterSpec) {
    const words: string[] = [];
    for (const a of ATTRS) {
      const want = next.attrs[a.id];
      if (want !== undefined && want !== !!p.attrs[a.id]) words.push(want ? a.on : a.off);
    }
    if (next.connLimit !== p.connLimit) words.push(connLimitClause(next.connLimit));
    if (next.validUntil.trim() !== (p.validUntil ?? "")) words.push(validUntilClause(next.validUntil));
    return words.length ? [stmt(`ALTER ROLE ${ref(p)} WITH ${words.join(" ")}`)] : [];
  },

  setPassword: (p, password) => [{ sql: `ALTER ROLE ${ref(p)} WITH PASSWORD ${pgLiteral(checkSecret(password, "Password"), "The password")}`, display: `ALTER ROLE ${ref(p)} WITH PASSWORD ${MASK}` }],
  rename: (p, newName) => [stmt(`ALTER ROLE ${ref(p)} RENAME TO ${quoteIdent(checkName(newName, "New name", 63))}`)],
  drop: (p) => [stmt(`DROP ROLE ${ref(p)}`)],
  grantMembership: (role, member, admin) => [stmt(`GRANT ${ref(role)} TO ${ref(member)}${admin ? " WITH ADMIN OPTION" : ""}`)],
  revokeMembership: (role, member) => [stmt(`REVOKE ${ref(role)} FROM ${ref(member)}`)],

  targets: TARGETS,
  grantPrivileges(p, target, privileges, withGrantOption) {
    const def = TARGETS.find((t) => t.type === target.type);
    if (!def) throw new AccessSqlError("Choose what to grant privileges on.");
    const privs = checkPrivileges(privileges, def.privileges).join(", ");
    const on =
      target.type === "database"
        ? `DATABASE ${quoteIdent(checkName(target.database, "Database", 63))}`
        : target.type === "schema"
          ? `SCHEMA ${quoteIdent(checkName(target.schema, "Schema", 63))}`
          : target.type === "allTables"
            ? `ALL TABLES IN SCHEMA ${quoteIdent(checkName(target.schema, "Schema", 63))}`
            : `TABLE ${quoteIdent(checkName(target.schema, "Schema", 63))}.${quoteIdent(checkName(target.table, "Table", 63))}`;
    return [stmt(`GRANT ${privs} ON ${on} TO ${ref(p)}${withGrantOption ? " WITH GRANT OPTION" : ""}`)];
  },
};
