import { describe, expect, it } from "vitest";
import type { Cell } from "../../../ipc/types";
import { AccessSqlError, accessHistoryError, accessHistorySql, displayOf, scriptOf, visibleText, type CreateSpec, type Principal, type ReadResults } from "../accessModel";
import { isSummary } from "../../history/historyModel";
import { mysqlAccess, myAccount, myExistingAccount, myId, parseShowGrant } from "../mysqlAccess";
import { pgAccess, pgLiteral } from "../pgAccess";
import { redshiftAccess } from "../redshiftAccess";
import { dialectFor, hasAccessTab } from "../runAccess";

const ok = (columns: string[], rows: Cell[][]) => ({ ok: true as const, columns, rows });
const fail = (error: string) => ({ ok: false as const, error });
const sqls = (stmts: { sql: string }[]) => stmts.map((s) => s.sql);
const spec = (over: Partial<CreateSpec>): CreateSpec => ({ kind: "user", name: "app", host: "%", password: "", attrs: {}, connLimit: null, validUntil: "", memberOf: [], ...over });
const principal = (over: Partial<Principal>): Principal => ({ id: "x", name: "x", host: null, kind: "user", canLogin: true, superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: null, ...over });

describe("which connections have the tab", () => {
  it("is PostgreSQL, MySQL and Redshift", () => {
    expect(["postgres", "mysql", "redshift", "valkey", "iceberg"].map((e) => hasAccessTab(e as never))).toEqual([true, true, true, false, false]);
    expect(dialectFor("postgres")).toBe(pgAccess);
    expect(dialectFor("valkey")).toBeNull();
  });
});

describe("PostgreSQL roles", () => {
  const res: ReadResults = {
    roles: ok(
      ["oid", "rolname", "rolsuper", "rolinherit", "rolcreaterole", "rolcreatedb", "rolcanlogin", "rolreplication", "rolbypassrls", "rolconnlimit", "valid_until"],
      [
        ["10", "postgres", true, true, true, true, true, true, true, -1, null],
        ["16384", "app", false, true, false, false, true, false, false, 5, "2027-01-01 00:00:00+00"],
        ["16385", "readers", false, true, false, false, false, false, false, -1, "infinity"],
        ["3373", "pg_monitor", false, true, false, false, false, false, false, -1, null],
      ],
    ),
    members: ok(["role", "member", "admin_option"], [["readers", "app", false]]),
    me: ok(["me", "can_manage"], [["postgres", true]]),
  };
  const o = pgAccess.parseOverview(res);
  const app = o.principals.find((p) => p.name === "app")!;
  const readers = o.principals.find((p) => p.name === "readers")!;

  it("reads roles, users, limits, expiry and memberships", () => {
    expect(o.me).toBe("postgres");
    expect(o.canManage).toBe(true);
    expect(o.principals.map((p) => [p.name, p.kind, p.superuser, p.system])).toEqual([
      ["postgres", "user", true, false],
      ["app", "user", false, false],
      ["readers", "role", false, false],
      ["pg_monitor", "role", false, true],
    ]);
    expect([app.connLimit, app.validUntil, app.ref]).toEqual([5, "2027-01-01 00:00:00+00", "16384"]);
    expect([readers.connLimit, readers.validUntil]).toEqual([null, null]);
    expect(o.memberships).toEqual([{ role: "readers", member: "app", admin: false }]);
    expect(o.warnings).toEqual([]);
  });
  it("reports a catalog it could not read instead of an empty list", () => {
    const w = pgAccess.parseOverview({ roles: fail("permission denied for pg_roles") }).warnings;
    expect(w[0]).toMatch(/permission denied/);
  });
  it("filters privilege reads by oid, never by a quoted name", () => {
    const q = pgAccess.grantQueries(app);
    expect(q[0].sql).toContain("a.grantee = 16384");
    expect(q.map((x) => x.sql).join(" ")).not.toContain("'app'");
    expect(() => pgAccess.grantQueries(principal({ ref: "1; DROP ROLE x" }))).toThrow(AccessSqlError);
  });
  it("groups privileges by object and revokes per object", () => {
    const g = pgAccess.parseGrants(app, {
      grants: ok(
        ["scope", "parent", "name", "privilege_type", "is_grantable"],
        [
          ["database", "shop", "", "CONNECT", false],
          ["schema", "public", "", "USAGE", false],
          ["table", "public", 'odd"name', "SELECT", true],
          ["table", "public", 'odd"name', "INSERT", false],
        ],
      ),
      owned: ok(["owned"], [[2]]),
    });
    expect(g.grants.map((x) => [x.scope, x.object, x.privileges, x.grantable])).toEqual([
      ["database", "shop", ["CONNECT"], false],
      ["schema", "public", ["USAGE"], false],
      ["table", 'public.odd"name', ["SELECT", "INSERT"], true],
    ]);
    expect(sqls(g.grants[2].revoke!)).toEqual(['REVOKE ALL PRIVILEGES ON TABLE "public"."odd""name" FROM "app"']);
    expect(g.warnings[0]).toMatch(/owns 2 objects/);
  });
  it("creates a user with a masked password and its memberships", () => {
    const s = pgAccess.create(spec({ name: 'new "user"', password: "p'w", attrs: { createdb: true, inherit: true }, connLimit: 3, validUntil: "2027-12-31", memberOf: ["readers"] }), o.principals);
    expect(sqls(s)).toEqual([`CREATE ROLE "new ""user""" WITH LOGIN CREATEDB CONNECTION LIMIT 3 VALID UNTIL '2027-12-31' PASSWORD 'p''w'`, 'GRANT "readers" TO "new ""user"""']);
    expect(displayOf(s)).not.toContain("p''w");
    expect(displayOf(s)).toContain("PASSWORD '••••••••'");
    expect(sqls(pgAccess.create(spec({ kind: "role", name: "writers", attrs: { inherit: false } }), []))).toEqual(['CREATE ROLE "writers" WITH NOLOGIN NOINHERIT']);
  });
  it("alters only what changed", () => {
    expect(pgAccess.alter(app, { attrs: app.attrs, connLimit: 5, validUntil: "2027-01-01 00:00:00+00" })).toEqual([]);
    expect(sqls(pgAccess.alter(app, { attrs: { ...app.attrs, login: false, createdb: true }, connLimit: null, validUntil: "" }))).toEqual([`ALTER ROLE "app" WITH NOLOGIN CREATEDB CONNECTION LIMIT -1 VALID UNTIL 'infinity'`]);
  });
  it("writes membership, rename, drop and grants", () => {
    expect(sqls(pgAccess.grantMembership(readers, app, true))).toEqual(['GRANT "readers" TO "app" WITH ADMIN OPTION']);
    expect(sqls(pgAccess.revokeMembership(readers, app))).toEqual(['REVOKE "readers" FROM "app"']);
    expect(sqls(pgAccess.rename(app, "app2"))).toEqual(['ALTER ROLE "app" RENAME TO "app2"']);
    expect(sqls(pgAccess.drop(app))).toEqual(['DROP ROLE "app"']);
    expect(sqls(pgAccess.grantPrivileges(readers, { type: "allTables", database: "", schema: "sales", table: "" }, ["SELECT", "DROP DATABASE"], false))).toEqual(['GRANT SELECT ON ALL TABLES IN SCHEMA "sales" TO "readers"']);
    expect(sqls(pgAccess.grantPrivileges(readers, { type: "table", database: "", schema: "sales", table: "orders" }, ["SELECT", "UPDATE"], true))).toEqual(['GRANT SELECT, UPDATE ON TABLE "sales"."orders" TO "readers" WITH GRANT OPTION']);
    expect(() => pgAccess.grantPrivileges(readers, { type: "schema", database: "", schema: "", table: "" }, ["USAGE"], false)).toThrow(/Schema is required/);
    expect(() => pgAccess.grantPrivileges(readers, { type: "schema", database: "", schema: "s", table: "" }, ["SELECT"], false)).toThrow(/at least one privilege/);
    expect(() => pgAccess.setPassword(app, "a\nb")).toThrow(AccessSqlError);
    expect(() => pgAccess.rename(app, "a\u0000b")).toThrow(AccessSqlError);
  });
  it("runs several statements in one transaction", () => {
    const s = pgAccess.create(spec({ name: "u", memberOf: ["readers"] }), o.principals);
    expect(scriptOf(s, true).split("\n")).toEqual(["BEGIN;", 'CREATE ROLE "u" WITH LOGIN;', 'GRANT "readers" TO "u";', "COMMIT;"]);
    expect(scriptOf(s, false).split("\n")).toHaveLength(2);
    expect(scriptOf(s.slice(0, 1), true)).toBe('CREATE ROLE "u" WITH LOGIN;');
  });
});

describe("MySQL accounts and roles", () => {
  const res: ReadResults = {
    users: ok(
      ["User", "Host", "account_locked", "password_expired", "plugin", "no_password", "max_user_connections", "Super_priv", "Create_user_priv"],
      [
        ["root", "%", "N", "N", "caching_sha2_password", 0, 0, "Y", "Y"],
        ["app", "10.%", "N", "N", "caching_sha2_password", 0, 20, "N", "N"],
        ["readers", "%", "Y", "Y", "caching_sha2_password", 1, 0, "N", "N"],
        ["mysql.sys", "localhost", "Y", "N", "caching_sha2_password", 0, 0, "N", "N"],
      ],
    ),
    usersBasic: ok(["User", "Host"], []),
    edges: ok(["FROM_USER", "FROM_HOST", "TO_USER", "TO_HOST", "WITH_ADMIN_OPTION"], [["readers", "%", "app", "10.%", "N"]]),
    defaults: ok(["USER", "HOST", "n"], [["app", "10.%", 1]]),
    me: ok(["me"], [["root@%"]]),
  };
  const o = mysqlAccess.parseOverview(res);
  const app = o.principals.find((p) => p.name === "app")!;
  const readers = o.principals.find((p) => p.name === "readers")!;

  it("tells roles from users and reads lock state, limits and default roles", () => {
    expect(o.principals.map((p) => [p.id, p.kind, p.canLogin, p.system])).toEqual([
      [myId("root", "%"), "user", true, false],
      [myId("app", "10.%"), "user", true, false],
      [myId("readers", "%"), "role", false, false],
      [myId("mysql.sys", "localhost"), "user", false, true],
    ]);
    expect([app.connLimit, app.attrs]).toEqual([20, { locked: false, defaultRoles: true }]);
    expect(o.memberships).toEqual([{ role: myId("readers", "%"), member: myId("app", "10.%"), admin: false }]);
    expect([o.me, o.canManage]).toEqual(["root@%", true]);
  });
  it("falls back to names alone on a server without the MySQL 8 columns", () => {
    const old = mysqlAccess.parseOverview({ users: fail("Unknown column 'account_locked'"), usersBasic: ok(["User", "Host"], [["app", "%"]]), edges: fail("Table 'mysql.role_edges' doesn't exist"), me: ok(["me"], [["app@%"]]) });
    expect(old.principals.map((p) => p.id)).toEqual([myId("app", "%")]);
    expect(old.warnings).toHaveLength(2);
    expect(old.canManage).toBeNull();
  });
  it("never reads a password hash", () => {
    expect(mysqlAccess.overviewQueries().map((q) => q.sql).join(" ")).not.toMatch(/SELECT[^;]*\bauthentication_string\s*(,|FROM)/i);
  });
  it("quotes accounts and refuses a backslash", () => {
    expect(myAccount("o'brien", "%")).toBe("'o''brien'@'%'");
    expect(() => myAccount("a\\b", "%")).toThrow(/backslash/);
    expect(() => myAccount("x".repeat(33), "%")).toThrow(/32/);
    expect(() => mysqlAccess.setPassword(app, "p\\w")).toThrow(/backslash/);
  });
  it("keeps accounts whose user or host contains @ apart", () => {
    const o2 = mysqlAccess.parseOverview({ ...res, users: ok(res.users!.ok ? res.users!.columns : [], [["a@b", "c", "N", "N", "", 0, 0, "N", "N"], ["a", "b@c", "N", "N", "", 0, 0, "N", "N"]]), edges: ok(["FROM_USER", "FROM_HOST", "TO_USER", "TO_HOST", "WITH_ADMIN_OPTION"], []), me: ok(["me"], [["a@b@c"]]) });
    expect(new Set(o2.principals.map((p) => p.id)).size).toBe(2);
  });
  it("addresses an existing account exactly as the server spells it", () => {
    const acct = (name: string, host: string | null) => principal({ id: myId(name, host ?? ""), name, host });
    // An empty host is its own account, not '%'.
    expect(sqls(mysqlAccess.drop(acct("app", "")))).toEqual(["DROP USER 'app'@''"]);
    expect(sqls(mysqlAccess.rename(acct("app", ""), " app2 "))).toEqual(["RENAME USER 'app'@'' TO 'app2'@''"]);
    expect(sqls(mysqlAccess.rename(acct("app", "10.%"), "app2"))).toEqual(["RENAME USER 'app'@'10.%' TO 'app2'@'10.%'"]);
    expect(myExistingAccount("o'brien", "%")).toBe("'o''brien'@'%'");
    // A look-alike with spaces around its name or host would be trimmed into another account: refused.
    for (const [n, h] of [[" app", "%"], ["app ", "%"], ["app", " %"], ["", "%"], ["a\nb", "%"]] as const) {
      expect(() => mysqlAccess.drop(acct(n, h))).toThrow(AccessSqlError);
      expect(() => mysqlAccess.setPassword(acct(n, h), "pw")).toThrow(AccessSqlError);
      expect(() => mysqlAccess.grantQueries(acct(n, h))).toThrow(AccessSqlError);
    }
    expect(() => mysqlAccess.drop(acct("app", null))).toThrow(/no host/);
    expect(() => mysqlAccess.drop(acct("app ", "%"))).toThrow(/cannot address it safely/);
    // Typed input for a new account is still trimmed, with an empty host meaning any host.
    expect(sqls(mysqlAccess.create(spec({ kind: "role", name: " writers ", host: "" }), []))).toEqual(["CREATE ROLE 'writers'@'%'"]);
  });
  it("reads SHOW GRANTS into rows with the statement that revokes each", () => {
    const acct = "'app'@'10.%'";
    expect(parseShowGrant("GRANT USAGE ON *.* TO `app`@`10.%`", acct)).toMatchObject({ scope: "global", object: "*.*", revoke: null });
    const db = parseShowGrant("GRANT SELECT, INSERT ON `shop`.* TO `app`@`10.%` WITH GRANT OPTION", acct)!;
    expect([db.scope, db.object, db.privileges, db.grantable]).toEqual(["database", "shop.*", ["SELECT", "INSERT"], true]);
    expect(sqls(db.revoke!)).toEqual(["REVOKE SELECT, INSERT, GRANT OPTION ON `shop`.* FROM 'app'@'10.%'"]);
    const tbl = parseShowGrant("GRANT SELECT (`id`, `name`), UPDATE ON `shop`.`odd``t` TO `app`@`10.%`", acct)!;
    expect([tbl.scope, tbl.object, tbl.privileges]).toEqual(["table", "shop.odd`t", ["SELECT (`id`, `name`)", "UPDATE"]]);
    expect(sqls(tbl.revoke!)).toEqual(["REVOKE SELECT (`id`, `name`), UPDATE ON `shop`.`odd``t` FROM 'app'@'10.%'"]);
    const proc = parseShowGrant("GRANT EXECUTE ON PROCEDURE `shop`.`p` TO `app`@`10.%`", acct)!;
    expect(proc.scope).toBe("other");
    expect(sqls(proc.revoke!)).toEqual(["REVOKE EXECUTE ON PROCEDURE `shop`.`p` FROM 'app'@'10.%'"]);
    const dyn = parseShowGrant("GRANT BACKUP_ADMIN,SYSTEM_VARIABLES_ADMIN ON *.* TO `app`@`10.%`", acct)!;
    expect(sqls(dyn.revoke!)).toEqual(["REVOKE BACKUP_ADMIN, SYSTEM_VARIABLES_ADMIN ON *.* FROM 'app'@'10.%'"]);
    expect(parseShowGrant("GRANT CREATE TEMPORARY TABLES ON `shop`.* TO 'app'@'10.%'", acct)?.privileges).toEqual(["CREATE TEMPORARY TABLES"]);
    // A role grant is a membership, not a privilege.
    expect(parseShowGrant("GRANT `readers`@`%` TO `app`@`10.%`", acct)).toBeNull();
    expect(parseShowGrant("GRANT `readers`@`%` TO `app`@`10.%` WITH ADMIN OPTION", acct)).toBeNull();
  });
  it("rebuilds REVOKE from parsed parts and drops lines that do not parse completely", () => {
    const acct = "'app'@'10.%'";
    // A table name that carries text which the old lazy match would have spliced into REVOKE.
    const odd = parseShowGrant("GRANT SELECT ON `shop`.`x`` TO y; DROP TABLE z; --` TO `app`@`10.%`", acct)!;
    expect(odd.object).toBe("shop.x` TO y; DROP TABLE z; --");
    expect(sqls(odd.revoke!)).toEqual(["REVOKE SELECT ON `shop`.`x`` TO y; DROP TABLE z; --` FROM 'app'@'10.%'"]);
    // A quoted account name that looks like the end of the line does not end it.
    const tricky = parseShowGrant("GRANT SELECT ON `shop`.* TO `x WITH GRANT OPTION`@`%`", acct)!;
    expect(tricky.grantable).toBe(false);
    for (const line of [
      "GRANT SELECT; DROP TABLE t ON `shop`.* TO `app`@`10.%`",
      "GRANT select ON `shop`.* TO `app`@`10.%`",
      "GRANT SELECT (id) ON `shop`.`t` TO `app`@`10.%`",
      "GRANT SELECT ON shop.* TO `app`@`10.%`",
      "GRANT SELECT ON *.`t` TO `app`@`10.%`",
      "GRANT SELECT ON `shop`.* TO `app`@`10.%` WITH GRANT OPTION; DROP USER x",
      "GRANT SELECT ON `shop`.* TO `app`@`10.%` AND MORE",
      "GRANT SELECT ON `shop`.`unterminated TO `app`@`10.%`",
      "GRANT PROXY ON ''@'' TO `app`@`10.%` WITH GRANT OPTION",
      "GRANT SELECT ON `shop`.* TO 'a\\'@'%'",
    ]) {
      expect(parseShowGrant(line, acct)).toBeNull();
    }
    const g = mysqlAccess.parseGrants(app, { grants: ok(["Grants for app@10.%"], [["GRANT USAGE ON *.* TO `app`@`10.%`"], ["GRANT `readers`@`%` TO `app`@`10.%`"]]) });
    expect(g.grants).toHaveLength(1);
  });
  it("creates users and roles, and keeps granted roles active", () => {
    const s = mysqlAccess.create(spec({ name: "svc", host: "10.%", password: "s3cret", attrs: { locked: true, defaultRoles: true }, connLimit: 5, memberOf: [readers.id] }), o.principals);
    expect(sqls(s)).toEqual(["CREATE USER 'svc'@'10.%' IDENTIFIED BY 's3cret' WITH MAX_USER_CONNECTIONS 5 ACCOUNT LOCK", "GRANT 'readers'@'%' TO 'svc'@'10.%'", "ALTER USER 'svc'@'10.%' DEFAULT ROLE ALL"]);
    expect(displayOf(s)).not.toContain("s3cret");
    expect(() => mysqlAccess.create(spec({ name: "svc", password: "" }), [])).toThrow(/Password is required/);
    expect(sqls(mysqlAccess.create(spec({ kind: "role", name: "writers" }), []))).toEqual(["CREATE ROLE 'writers'@'%'"]);
    expect(sqls(mysqlAccess.grantMembership(readers, app, false))).toEqual(["GRANT 'readers'@'%' TO 'app'@'10.%'", "ALTER USER 'app'@'10.%' DEFAULT ROLE ALL"]);
  });
  it("alters, renames, drops and grants", () => {
    expect(sqls(mysqlAccess.alter(app, { attrs: { locked: true, defaultRoles: true }, connLimit: null, validUntil: "" }))).toEqual(["ALTER USER 'app'@'10.%' ACCOUNT LOCK", "ALTER USER 'app'@'10.%' WITH MAX_USER_CONNECTIONS 0"]);
    expect(sqls(mysqlAccess.rename(app, "app2"))).toEqual(["RENAME USER 'app'@'10.%' TO 'app2'@'10.%'"]);
    expect(sqls(mysqlAccess.drop(readers))).toEqual(["DROP ROLE 'readers'@'%'"]);
    expect(sqls(mysqlAccess.drop(app))).toEqual(["DROP USER 'app'@'10.%'"]);
    expect(sqls(mysqlAccess.grantPrivileges(readers, { type: "database", database: "sh`op", schema: "", table: "" }, ["SELECT", "SHOW VIEW"], false))).toEqual(["GRANT SELECT, SHOW VIEW ON `sh``op`.* TO 'readers'@'%'"]);
    expect(sqls(mysqlAccess.grantPrivileges(app, { type: "global", database: "", schema: "", table: "" }, ["ALL PRIVILEGES", "SELECT"], true))).toEqual(["GRANT ALL PRIVILEGES ON *.* TO 'app'@'10.%' WITH GRANT OPTION"]);
    expect(mysqlAccess.canJoin(readers, app)).toBe(true);
    expect(mysqlAccess.canJoin(app, readers)).toBe(false);
  });
});

describe("Redshift users, groups and roles", () => {
  const res: ReadResults = {
    users: ok(["usename", "usecreatedb", "usesuper", "valuntil"], [["admin", true, true, null], ["AzureAD:ana@example.com", false, false, null], ["rdsdb", true, true, "infinity"]]),
    groups: ok(["groname"], [["analysts"]]),
    groupMembers: ok(["groname", "usename"], [["analysts", "AzureAD:ana@example.com"]]),
    roles: ok(["role_name"], [["reporting"], ["sys:dba"]]),
    userRoles: ok(["user_name", "role_name", "admin_option"], [["admin", "reporting", "t"]]),
    roleRoles: ok(["role_name", "granted_role_name"], [["reporting", "sys:dba"]]),
    me: ok(["me", "can_manage"], [["admin", true]]),
  };
  const o = redshiftAccess.parseOverview(res);
  const by = (id: string) => o.principals.find((p) => p.id === id)!;
  const fed = by("user:AzureAD:ana@example.com");
  const analysts = by("group:analysts");
  const reporting = by("role:reporting");

  it("reads the three kinds and how they connect", () => {
    expect(o.principals.map((p) => [p.id, p.system])).toEqual([
      ["user:admin", false],
      ["user:AzureAD:ana@example.com", false],
      ["user:rdsdb", true],
      ["role:reporting", false],
      ["role:sys:dba", true],
      ["group:analysts", false],
    ]);
    expect(fed.notes).toEqual(["from an identity provider"]);
    expect(o.memberships).toEqual([
      { role: "group:analysts", member: "user:AzureAD:ana@example.com", admin: false },
      { role: "role:reporting", member: "user:admin", admin: true },
      { role: "role:sys:dba", member: "role:reporting", admin: false },
    ]);
  });
  it("still lists users and groups when role-based access control cannot be read", () => {
    const partial = redshiftAccess.parseOverview({ ...res, roles: fail('relation "svv_roles" does not exist'), userRoles: fail("x"), roleRoles: fail("x") });
    expect(partial.principals.map((p) => p.kind)).toEqual(["user", "user", "user", "group"]);
    expect(partial.warnings).toHaveLength(1);
  });
  it("knows who can join what", () => {
    expect(redshiftAccess.canJoin(analysts, fed)).toBe(true);
    expect(redshiftAccess.canJoin(analysts, reporting)).toBe(false);
    expect(redshiftAccess.canJoin(reporting, fed)).toBe(true);
    expect(redshiftAccess.canJoin(reporting, analysts)).toBe(false);
    expect(redshiftAccess.canJoin(reporting, reporting)).toBe(false);
  });
  it("writes membership the way each kind needs", () => {
    expect(sqls(redshiftAccess.grantMembership(analysts, fed, false))).toEqual(['ALTER GROUP "analysts" ADD USER "AzureAD:ana@example.com"']);
    expect(sqls(redshiftAccess.revokeMembership(analysts, fed))).toEqual(['ALTER GROUP "analysts" DROP USER "AzureAD:ana@example.com"']);
    expect(sqls(redshiftAccess.grantMembership(reporting, fed, true))).toEqual(['GRANT ROLE "reporting" TO "AzureAD:ana@example.com" WITH ADMIN OPTION']);
    expect(sqls(redshiftAccess.grantMembership(by("role:sys:dba"), reporting, false))).toEqual(['GRANT ROLE "sys:dba" TO ROLE "reporting"']);
    expect(sqls(redshiftAccess.revokeMembership(reporting, fed))).toEqual(['REVOKE ROLE "reporting" FROM "AzureAD:ana@example.com"']);
  });
  it("creates users with or without a password, groups and roles", () => {
    const s = redshiftAccess.create(spec({ name: "etl", password: "Pass'1", attrs: { createdb: true }, connLimit: 10, memberOf: ["group:analysts", "role:reporting"] }), o.principals);
    expect(sqls(s)).toEqual([`CREATE USER "etl" PASSWORD 'Pass''1' CREATEDB CONNECTION LIMIT 10`, 'ALTER GROUP "analysts" ADD USER "etl"', 'GRANT ROLE "reporting" TO "etl"']);
    expect(displayOf(s)).not.toContain("Pass");
    expect(() => redshiftAccess.setPassword(fed, "a\\b")).toThrow(/backslash/);
    expect(sqls(redshiftAccess.create(spec({ name: "sso_only" }), []))).toEqual(['CREATE USER "sso_only" PASSWORD DISABLE']);
    expect(sqls(redshiftAccess.create(spec({ kind: "group", name: "g" }), []))).toEqual(['CREATE GROUP "g"']);
    expect(sqls(redshiftAccess.create(spec({ kind: "role", name: "r", memberOf: ["group:analysts"] }), o.principals))).toEqual(['CREATE ROLE "r"']);
  });
  it("alters, renames, drops and grants to each kind", () => {
    expect(sqls(redshiftAccess.alter(fed, { attrs: { createdb: true, superuser: false }, connLimit: null, validUntil: "2027-01-01" }))).toEqual([`ALTER USER "AzureAD:ana@example.com" CREATEDB VALID UNTIL '2027-01-01'`]);
    expect(sqls(redshiftAccess.rename(analysts, "bi"))).toEqual(['ALTER GROUP "analysts" RENAME TO "bi"']);
    expect(sqls(redshiftAccess.drop(reporting))).toEqual(['DROP ROLE "reporting"']);
    const t = { type: "table" as const, database: "", schema: "sales", table: "orders" };
    expect(sqls(redshiftAccess.grantPrivileges(fed, t, ["SELECT"], true))).toEqual(['GRANT SELECT ON TABLE "sales"."orders" TO "AzureAD:ana@example.com"']);
    expect(sqls(redshiftAccess.grantPrivileges(analysts, t, ["SELECT"], false))).toEqual(['GRANT SELECT ON TABLE "sales"."orders" TO GROUP "analysts"']);
    expect(sqls(redshiftAccess.grantPrivileges(reporting, t, ["SELECT"], false))).toEqual(['GRANT SELECT ON TABLE "sales"."orders" TO ROLE "reporting"']);
  });
  it("reads privileges by identity name and type, quoted as literals", () => {
    const odd = { ...fed, name: "o'brien" };
    expect(redshiftAccess.grantQueries(odd)[0].sql).toContain("identity_name = 'o''brien' AND identity_type = 'user'");
    expect(() => redshiftAccess.grantQueries({ ...fed, name: "a\\b" })).toThrow(/backslash/);
    const g = redshiftAccess.parseGrants(analysts, {
      databases: ok(["parent", "name", "privilege_type", "admin_option"], []),
      schemas: ok(["parent", "name", "privilege_type", "admin_option"], [["sales", "", "USAGE", false]]),
      relations: ok(["parent", "name", "privilege_type", "admin_option"], [["sales", "orders", "SELECT", false], ["sales", "orders", "INSERT", false]]),
    });
    expect(g.grants.map((x) => [x.scope, x.object, x.privileges])).toEqual([["schema", "sales", ["USAGE"]], ["table", "sales.orders", ["SELECT", "INSERT"]]]);
    expect(sqls(g.grants[1].revoke!)).toEqual(['REVOKE ALL ON TABLE "sales"."orders" FROM GROUP "analysts"']);
  });
});

describe("hardening", () => {
  it("refuses a backslash in a PostgreSQL literal", () => {
    expect(pgLiteral("o'brien")).toBe("'o''brien'");
    expect(() => pgLiteral("a\\b")).toThrow(AccessSqlError);
    const app = principal({ id: "app", name: "app", ref: "16384" });
    expect(() => pgAccess.setPassword(app, "p\\w")).toThrow(/backslash/);
    expect(() => pgAccess.create(spec({ name: "u", password: "p\\w" }), [])).toThrow(/backslash/);
  });

  it("records a change as a one-line summary that history never runs", () => {
    for (const brk of ["\n", "\r", "\u0000", "\u001f", "\u007f", "\u0085", "\u2028", "\u2029"]) {
      const sql = accessHistorySql(`Revoke privileges on shop.x${brk}DROP TABLE t; from ana@example.com`);
      expect(sql).toBe("-- Roles & access: Revoke privileges on shop.x DROP TABLE t; from ana@example.com");
      expect(isSummary(sql)).toBe(true);
    }
  });

  it("keeps no server error in history for a change that held a password", () => {
    const masked = pgAccess.setPassword(principal({ id: "app", name: "app", ref: "16384" }), "hunter2");
    expect(accessHistoryError(masked, "syntax error near 'hunter2'")).not.toContain("hunter2");
    expect(accessHistoryError(pgAccess.drop(principal({ id: "app", name: "app", ref: "16384" })), "role is in use")).toBe("role is in use");
  });

  it("spells out control and bidirectional characters for display only", () => {
    expect(visibleText("a‮b\nc\u0000d⁦e")).toBe("a\\u{202E}b\\u{A}c\\u{0}d\\u{2066}e");
    expect(visibleText("plain ana@example.com")).toBe("plain ana@example.com");
    const s = pgAccess.drop(principal({ id: "x", name: "evil‮eman" }));
    // What runs keeps the name exactly.
    expect(s[0].sql).toBe('DROP ROLE "evil‮eman"');
  });
});
