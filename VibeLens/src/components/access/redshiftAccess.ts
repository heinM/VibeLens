// Amazon Redshift users, groups and roles: pg_user and pg_group for the classic model, the
// SVV_ROLES / SVV_USER_GRANTS / SVV_ROLE_GRANTS views for role-based access control, and the
// SVV_*_PRIVILEGES views for what each of them may do.
import {
  AccessSqlError,
  MASK,
  checkName,
  checkPrivileges,
  checkSecret,
  errorOf,
  quoteIdent,
  rowsOf,
  stmt,
  text,
  truthy,
  type AccessDialect,
  type AccessOverview,
  type GrantRow,
  type GrantScope,
  type Membership,
  type Principal,
  type PrincipalKind,
  type Stmt,
  type TargetDef,
} from "./accessModel";

/**
 * `'text'` for Redshift. Redshift reads a backslash in a literal as an escape, and VibeLens
 * refuses any Redshift script with one (its write guard could be made to misread the script), so
 * a value with a backslash is refused here with a reason instead of failing at run time.
 */
export function rsLiteral(s: string, what = "The value"): string {
  if (s.includes("\\")) throw new AccessSqlError(`${what} contains a backslash, which VibeLens does not send to Redshift inside a quoted value. Use a SQL tab for this one.`);
  return `'${s.replace(/'/g, "''")}'`;
}

const idOf = (kind: PrincipalKind, name: string) => `${kind}:${name}`;
const ref = (p: Principal) => quoteIdent(p.name);
/** How a principal is named after TO / FROM in GRANT and REVOKE. */
const grantee = (p: Principal) => (p.kind === "user" ? ref(p) : `${p.kind === "group" ? "GROUP" : "ROLE"} ${ref(p)}`);

const TABLE_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "DROP", "REFERENCES", "TRUNCATE"];
const TARGETS: TargetDef[] = [
  { type: "database", label: "Database", fields: [{ key: "database", label: "Database" }], privileges: ["CREATE", "TEMPORARY"] },
  { type: "schema", label: "Schema", fields: [{ key: "schema", label: "Schema" }], privileges: ["USAGE", "CREATE"] },
  { type: "allTables", label: "All tables in a schema", fields: [{ key: "schema", label: "Schema" }], privileges: TABLE_PRIVS },
  { type: "table", label: "Table or view", fields: [{ key: "schema", label: "Schema" }, { key: "table", label: "Table or view" }], privileges: TABLE_PRIVS },
];

const SYSTEM_USER = /^(rdsdb|padb_harvest)$/;
const SYSTEM_ROLE = /^(sys:|ds:)/;

function userOptions(attrs: Record<string, boolean>, prev: Record<string, boolean> | null): string[] {
  const words: string[] = [];
  const pair = (id: string, on: string, off: string) => {
    const want = attrs[id];
    if (want === undefined) return;
    if (prev ? want !== !!prev[id] : want) words.push(want ? on : off);
  };
  pair("createdb", "CREATEDB", "NOCREATEDB");
  pair("superuser", "CREATEUSER", "NOCREATEUSER");
  return words;
}

function connLimitClause(n: number | null): string {
  if (n !== null && (!Number.isInteger(n) || n < 0)) throw new AccessSqlError("The connection limit is a whole number, or empty for no limit.");
  return `CONNECTION LIMIT ${n === null ? "UNLIMITED" : n}`;
}

const validUntilClause = (v: string) => `VALID UNTIL ${rsLiteral(v.trim() === "" ? "infinity" : checkName(v, "Valid until", 64))}`;

function privilegeRows(res: Parameters<AccessDialect["parseGrants"]>[1], key: string, scope: GrantScope, p: Principal): GrantRow[] {
  const byObject = new Map<string, GrantRow>();
  for (const r of rowsOf(res, key)) {
    const parent = text(r.parent);
    const name = text(r.name);
    const k = `${parent}\u0000${name}`;
    let row = byObject.get(k);
    if (!row) {
      const on = scope === "database" ? `DATABASE ${quoteIdent(parent)}` : scope === "schema" ? `SCHEMA ${quoteIdent(parent)}` : `TABLE ${quoteIdent(parent)}.${quoteIdent(name)}`;
      row = { scope, object: name ? `${parent}.${name}` : parent, privileges: [], grantable: false, revoke: [stmt(`REVOKE ALL ON ${on} FROM ${grantee(p)}`)] };
      byObject.set(k, row);
    }
    row.privileges.push(text(r.privilege_type));
    row.grantable = row.grantable || truthy(r.admin_option);
  }
  return [...byObject.values()];
}

export const redshiftAccess: AccessDialect = {
  engineLabel: "Amazon Redshift",
  kinds: [
    { kind: "user", label: "User", hint: "A database user. Users from an identity provider are created by Redshift at first sign-in." },
    { kind: "role", label: "Role", hint: "Role-based access control: privileges are granted to the role, and the role to users or other roles." },
    { kind: "group", label: "Group", hint: "The older way to give several users the same privileges." },
  ],
  attrs: [
    { id: "createdb", label: "Create databases", hint: "CREATEDB", kinds: ["user"] },
    { id: "superuser", label: "Superuser", hint: "CREATEUSER: every privilege, including creating users.", kinds: ["user"] },
  ],
  hasHost: false,
  transactional: false,
  hasPassword: (kind) => kind === "user",
  hasConnLimit: (kind) => kind === "user",
  hasValidUntil: (kind) => kind === "user",
  canRename: () => true,
  canJoin: (role, member) => (role.kind === "group" ? member.kind === "user" : role.kind === "role" && member.kind !== "group" && role.id !== member.id),
  hasAdminOption: (role, member) => role.kind === "role" && member.kind === "user",
  hasGrantOption: false,
  grantScopeNote: (database) => `Privileges granted directly, as the SVV_*_PRIVILEGES views report them for ${database ? `database ${database}` : "the connection's database"}. Privileges that come through a group or role are listed there.`,

  overviewQueries: () => [
    { key: "users", sql: "SELECT usename, usecreatedb, usesuper, valuntil FROM pg_user ORDER BY usename" },
    { key: "groups", sql: "SELECT groname FROM pg_group ORDER BY groname" },
    { key: "groupMembers", sql: "SELECT g.groname, u.usename FROM pg_group g JOIN pg_user u ON u.usesysid = ANY(g.grolist) ORDER BY 1, 2" },
    { key: "roles", sql: "SELECT role_name FROM svv_roles ORDER BY role_name" },
    { key: "userRoles", sql: "SELECT user_name, role_name, admin_option FROM svv_user_grants" },
    { key: "roleRoles", sql: "SELECT role_name, granted_role_name FROM svv_role_grants" },
    { key: "me", sql: "SELECT current_user AS me, (SELECT usesuper FROM pg_user WHERE usename = current_user) AS can_manage" },
  ],

  parseOverview(res): AccessOverview {
    const warnings: string[] = [];
    const say = (key: string, what: string) => {
      const e = errorOf(res, key);
      if (e) warnings.push(`${what} could not be read: ${e}`);
    };
    say("users", "The users");
    say("groups", "The groups");
    say("groupMembers", "Group members");
    say("roles", "The roles (role-based access control)");
    if (!errorOf(res, "roles")) {
      say("userRoles", "Which users have which roles");
      say("roleRoles", "Which roles have which roles");
    }
    const principals: Principal[] = [
      ...rowsOf(res, "users").map((u): Principal => {
        const name = text(u.usename);
        const until = text(u.valuntil);
        const superuser = truthy(u.usesuper);
        return {
          id: idOf("user", name),
          name,
          host: null,
          kind: "user",
          canLogin: true,
          superuser,
          attrs: { createdb: truthy(u.usecreatedb), superuser },
          // Redshift does not report a user's connection limit outside PG_USER_INFO (superusers only).
          connLimit: null,
          validUntil: until && until !== "infinity" ? until : null,
          system: SYSTEM_USER.test(name),
          notes: /^[A-Za-z0-9_-]+:/.test(name) ? ["from an identity provider"] : [],
          ref: null,
        };
      }),
      ...rowsOf(res, "roles").map((r): Principal => {
        const name = text(r.role_name);
        return { id: idOf("role", name), name, host: null, kind: "role", canLogin: false, superuser: false, attrs: {}, connLimit: null, validUntil: null, system: SYSTEM_ROLE.test(name), notes: [], ref: null };
      }),
      ...rowsOf(res, "groups").map((g): Principal => {
        const name = text(g.groname);
        return { id: idOf("group", name), name, host: null, kind: "group", canLogin: false, superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: null };
      }),
    ];
    const memberships: Membership[] = [
      ...rowsOf(res, "groupMembers").map((m) => ({ role: idOf("group", text(m.groname)), member: idOf("user", text(m.usename)), admin: false })),
      ...rowsOf(res, "userRoles").map((m) => ({ role: idOf("role", text(m.role_name)), member: idOf("user", text(m.user_name)), admin: truthy(m.admin_option) })),
      ...rowsOf(res, "roleRoles").map((m) => ({ role: idOf("role", text(m.granted_role_name)), member: idOf("role", text(m.role_name)), admin: false })),
    ];
    const me = rowsOf(res, "me")[0];
    return { me: me ? text(me.me) || null : null, canManage: me && me.can_manage !== null ? truthy(me.can_manage) : null, principals, memberships, warnings };
  },

  grantQueries(p) {
    const who = `identity_name = ${rsLiteral(p.name, "The name")} AND identity_type = ${rsLiteral(p.kind)}`;
    return [
      { key: "databases", sql: `SELECT database_name AS parent, '' AS name, privilege_type, admin_option FROM svv_database_privileges WHERE ${who} ORDER BY 1, 3 LIMIT 2000` },
      { key: "schemas", sql: `SELECT namespace_name AS parent, '' AS name, privilege_type, admin_option FROM svv_schema_privileges WHERE ${who} ORDER BY 1, 3 LIMIT 2000` },
      { key: "relations", sql: `SELECT namespace_name AS parent, relation_name AS name, privilege_type, admin_option FROM svv_relation_privileges WHERE ${who} ORDER BY 1, 2, 3 LIMIT 5000` },
    ];
  },

  parseGrants(p, res) {
    const warnings: string[] = [];
    for (const [key, what] of [["databases", "Database"], ["schemas", "Schema"], ["relations", "Table"]] as const) {
      const e = errorOf(res, key);
      if (e) warnings.push(`${what} privileges could not be read: ${e}`);
    }
    return { grants: [...privilegeRows(res, "databases", "database", p), ...privilegeRows(res, "schemas", "schema", p), ...privilegeRows(res, "relations", "table", p)], warnings };
  },

  create(spec, all) {
    const name = quoteIdent(checkName(spec.name, "Name", 127));
    const out: Stmt[] = [];
    if (spec.kind === "group") out.push(stmt(`CREATE GROUP ${name}`));
    else if (spec.kind === "role") out.push(stmt(`CREATE ROLE ${name}`));
    else {
      const rest = [...userOptions(spec.attrs, null)];
      if (spec.connLimit !== null) rest.push(connLimitClause(spec.connLimit));
      if (spec.validUntil.trim()) rest.push(validUntilClause(spec.validUntil));
      const tail = rest.length ? ` ${rest.join(" ")}` : "";
      // Without a password the user can still sign in through IAM or an identity provider.
      if (spec.password) out.push({ sql: `CREATE USER ${name} PASSWORD ${rsLiteral(checkSecret(spec.password, "Password"), "The password")}${tail}`, display: `CREATE USER ${name} PASSWORD ${MASK}${tail}` });
      else out.push(stmt(`CREATE USER ${name} PASSWORD DISABLE${tail}`));
    }
    const self: Principal = { id: idOf(spec.kind, spec.name.trim()), name: spec.name.trim(), host: null, kind: spec.kind, canLogin: spec.kind === "user", superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: null };
    for (const id of spec.memberOf) {
      const role = all.find((x) => x.id === id);
      if (role && this.canJoin(role, self)) out.push(...this.grantMembership(role, self, false));
    }
    return out;
  },

  alter(p, next) {
    if (p.kind !== "user") return [];
    const words = userOptions(next.attrs, p.attrs);
    if (next.connLimit !== p.connLimit) words.push(connLimitClause(next.connLimit));
    if (next.validUntil.trim() !== (p.validUntil ?? "")) words.push(validUntilClause(next.validUntil));
    return words.length ? [stmt(`ALTER USER ${ref(p)} ${words.join(" ")}`)] : [];
  },

  setPassword: (p, password) => [{ sql: `ALTER USER ${ref(p)} PASSWORD ${rsLiteral(checkSecret(password, "Password"), "The password")}`, display: `ALTER USER ${ref(p)} PASSWORD ${MASK}` }],
  rename: (p, newName) => [stmt(`ALTER ${p.kind.toUpperCase()} ${ref(p)} RENAME TO ${quoteIdent(checkName(newName, "New name", 127))}`)],
  drop: (p) => [stmt(`DROP ${p.kind.toUpperCase()} ${ref(p)}`)],
  grantMembership(role, member, admin) {
    if (role.kind === "group") return [stmt(`ALTER GROUP ${ref(role)} ADD USER ${ref(member)}`)];
    if (member.kind === "role") return [stmt(`GRANT ROLE ${ref(role)} TO ROLE ${ref(member)}`)];
    return [stmt(`GRANT ROLE ${ref(role)} TO ${ref(member)}${admin ? " WITH ADMIN OPTION" : ""}`)];
  },
  revokeMembership(role, member) {
    if (role.kind === "group") return [stmt(`ALTER GROUP ${ref(role)} DROP USER ${ref(member)}`)];
    if (member.kind === "role") return [stmt(`REVOKE ROLE ${ref(role)} FROM ROLE ${ref(member)}`)];
    return [stmt(`REVOKE ROLE ${ref(role)} FROM ${ref(member)}`)];
  },

  targets: TARGETS,
  grantPrivileges(p, target, privileges) {
    const def = TARGETS.find((t) => t.type === target.type);
    if (!def) throw new AccessSqlError("Choose what to grant privileges on.");
    const privs = checkPrivileges(privileges, def.privileges).join(", ");
    const on =
      target.type === "database"
        ? `DATABASE ${quoteIdent(checkName(target.database, "Database", 127))}`
        : target.type === "schema"
          ? `SCHEMA ${quoteIdent(checkName(target.schema, "Schema", 127))}`
          : target.type === "allTables"
            ? `ALL TABLES IN SCHEMA ${quoteIdent(checkName(target.schema, "Schema", 127))}`
            : `TABLE ${quoteIdent(checkName(target.schema, "Schema", 127))}.${quoteIdent(checkName(target.table, "Table", 127))}`;
    return [stmt(`GRANT ${privs} ON ${on} TO ${grantee(p)}`)];
  },
};
