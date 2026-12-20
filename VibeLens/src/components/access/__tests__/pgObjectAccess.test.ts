import { describe, expect, it } from "vitest";
import type { Cell } from "../../../ipc/types";
import { AccessSqlError, type ReadResults } from "../accessModel";
import {
  MAX_CONTAINED,
  PUBLIC_OID,
  aclQuery,
  bulkStatements,
  checkArgs,
  classOf,
  containedQuery,
  diffGrantee,
  dollarQuote,
  nextCell,
  objectLabel,
  objectSql,
  parseAcl,
  parseContained,
  privilegesFor,
  sameHeld,
  type Held,
  type PgObject,
} from "../pgObjectAccess";
import { openPermissionsTab, permissionsObject } from "../runAccess";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { sanitizePersisted } from "../../../store/workspacePersist";

const ok = (columns: string[], rows: Cell[][]) => ({ ok: true as const, columns, rows });
const sqls = (stmts: { sql: string }[]) => stmts.map((s) => s.sql);
const held = (o: Record<string, boolean>): Held => new Map(Object.entries(o));
const table: PgObject = { kind: "table", schema: "sales", name: "orders", args: null };
const schema: PgObject = { kind: "schema", schema: "", name: "sales", args: null };
const fn: PgObject = { kind: "function", schema: "sales", name: "total", args: "a integer, VARIADIC b text[]" };
const role = { oid: "16385", name: "readers" };
const pub = { oid: PUBLIC_OID, name: "PUBLIC" };
const ACL_COLS = ["owner_oid", "acl_default", "grantee_oid", "grantor_oid", "privilege", "grantable", "version_num", "column_acls"];

describe("naming an object in a statement", () => {
  it("uses the keyword PostgreSQL wants for each kind", () => {
    expect(objectSql(table)).toBe('TABLE "sales"."orders"');
    expect(objectSql({ ...table, kind: "view" })).toBe('TABLE "sales"."orders"');
    expect(objectSql({ ...table, kind: "materializedView" })).toBe('TABLE "sales"."orders"');
    expect(objectSql({ ...table, kind: "sequence" })).toBe('SEQUENCE "sales"."orders"');
    expect(objectSql(schema)).toBe('SCHEMA "sales"');
    expect(objectSql({ kind: "database", schema: "", name: "shop", args: null })).toBe('DATABASE "shop"');
    expect(objectSql(fn)).toBe('FUNCTION "sales"."total"(a integer, VARIADIC b text[])');
    expect(objectSql({ ...fn, kind: "procedure", args: "" })).toBe('PROCEDURE "sales"."total"()');
  });
  it("doubles quotes in names", () => {
    expect(objectSql({ ...table, schema: 'a"b', name: 'c"; DROP' })).toBe('TABLE "a""b"."c""; DROP"');
    expect(objectLabel(fn)).toBe("sales.total(a integer, VARIADIC b text[])");
  });
  it("accepts the argument lists the server writes and refuses anything else", () => {
    for (const a of ["", "integer", 'INOUT "we ird; --" integer', "numeric(10,2), text[]", 'x "my ""type"""', "VARIADIC \"any\""]) expect(checkArgs(a)).toBe(a);
    for (const a of ["int); DROP ROLE x; --", "int -- x", "a /* b */", "'x'", 'unterminated "quote', "(int", "int)", "$1", "a;b"]) expect(() => checkArgs(a)).toThrow(AccessSqlError);
  });
  it("dollar-quotes text so that neither quotes nor backslashes matter", () => {
    expect(dollarQuote("o'dd\\")).toBe("$q$o'dd\\$q$");
    expect(dollarQuote("a$q$b")).toBe("$qq$a$q$b$qq$");
    expect(dollarQuote("a$q$b$qq$")).toBe("$qqq$a$q$b$qq$$qqq$");
  });
});

describe("reading the privileges of an object", () => {
  it("never puts a name into the query unquoted, and asks for defaults when no grant exists", () => {
    const q = aclQuery({ ...table, schema: "o'dd", name: "x$q$y" }).sql;
    expect(q).toContain("n.nspname = $q$o'dd$q$");
    expect(q).toContain("c.relname = $qq$x$q$y$qq$");
    expect(q).toContain("coalesce(c.relacl, acldefault('r', c.relowner))");
    expect(aclQuery({ ...table, kind: "sequence" }).sql).toContain("acldefault('s', c.relowner)");
    expect(aclQuery(fn).sql).toContain("pg_get_function_identity_arguments(p.oid) = $q$a integer, VARIADIC b text[]$q$");
    expect(aclQuery(schema).sql).toContain("acldefault('n', n.nspowner)");
  });
  it("groups rows by grantee and keeps who granted when it was not the owner", () => {
    const res: ReadResults = {
      acl: ok(ACL_COLS, [
        ["10", false, "0", "10", "SELECT", false, "170011", "2"],
        ["10", false, "16385", "10", "SELECT", false, "170011", "2"],
        ["10", false, "16385", "16390", "SELECT", true, "170011", "2"],
        ["10", false, "16385", "16390", "INSERT", false, "170011", "2"],
      ]),
    };
    const acl = parseAcl(res);
    expect([acl.found, acl.ownerOid, acl.isDefault, acl.versionNum, acl.columnAcls]).toEqual([true, "10", false, 170011, 2]);
    expect([...acl.held.get("16385")!]).toEqual([
      ["SELECT", true],
      ["INSERT", false],
    ]);
    expect([...acl.held.get(PUBLIC_OID)!]).toEqual([["SELECT", false]]);
    expect(acl.grantors.get("16385")).toEqual(["16390"]);
    expect(acl.grantors.has(PUBLIC_OID)).toBe(false);
  });
  it("tells an object with an empty list from one that is not there", () => {
    const empty = parseAcl({ acl: ok(ACL_COLS, [["10", false, null, null, null, null, "160004", 0]]) });
    expect([empty.found, empty.held.size]).toEqual([true, 0]);
    expect(parseAcl({ acl: ok(ACL_COLS, []) }).found).toBe(false);
    expect(parseAcl({ acl: { ok: false, error: "permission denied" } }).warnings[0]).toMatch(/permission denied/);
  });
  it("offers MAINTAIN only from PostgreSQL 17", () => {
    expect(privilegesFor("relation", 160004)).not.toContain("MAINTAIN");
    expect(privilegesFor("relation", 170000)).toContain("MAINTAIN");
    expect(privilegesFor("relation", null)).not.toContain("MAINTAIN");
    expect(privilegesFor("routine", 170000)).toEqual(["EXECUTE"]);
    expect(classOf("materializedView")).toBe("relation");
  });
});

describe("the objects an object contains", () => {
  it("lists schemas for a database, objects for a schema, partitions for a partitioned table, nothing otherwise", () => {
    expect(containedQuery({ kind: "database", schema: "", name: "shop", args: null })!.sql).toContain("pg_catalog.pg_namespace");
    expect(containedQuery(schema)!.sql).toContain("n.nspname = $q$sales$q$");
    expect(containedQuery({ ...table, kind: "partitionedTable" })!.sql).toContain("pg_catalog.pg_inherits");
    expect(containedQuery(table)).toBeNull();
    expect(containedQuery(fn)).toBeNull();
    expect(containedQuery(schema)!.sql).toContain(`LIMIT ${MAX_CONTAINED + 1}`);
  });
  it("reads them, flags a cut list and leaves out names that are not text", () => {
    const cols = ["obj_kind", "obj_schema", "obj_name", "obj_args", "owner_oid"];
    const r = parseContained({
      contained: ok(cols, [
        ["table", "sales", "orders", "", "10"],
        ["function", "sales", "total", "a integer", "10"],
        ["table", "sales", { $masked: "email" } as unknown as Cell, "", "10"],
        ["nonsense", "sales", "x", "", "10"],
      ]),
    });
    expect(r.objects.map((c) => [c.object.kind, c.object.name, c.object.args])).toEqual([
      ["table", "orders", null],
      ["function", "total", "a integer"],
    ]);
    expect(r.truncated).toBe(false);
    expect(r.warnings[0]).toMatch(/2 names were left out/);
    const many = parseContained({ contained: ok(cols, Array.from({ length: MAX_CONTAINED + 1 }, (_, i) => ["table", "s", `t${i}`, "", "10"])) });
    expect([many.objects.length, many.truncated]).toEqual([MAX_CONTAINED, true]);
    expect(many.warnings[0]).toMatch(/Only the first 5,000/);
  });
});

describe("changing the privileges of one object", () => {
  it("revokes first, then grants, and handles the grant option both ways", () => {
    const stmts = diffGrantee(table, role, held({ SELECT: true, DELETE: false, TRIGGER: false }), held({ SELECT: false, INSERT: false, UPDATE: true, TRIGGER: true }));
    expect(sqls(stmts)).toEqual([
      'REVOKE DELETE ON TABLE "sales"."orders" FROM "readers"',
      'REVOKE GRANT OPTION FOR SELECT ON TABLE "sales"."orders" FROM "readers"',
      'GRANT INSERT ON TABLE "sales"."orders" TO "readers"',
      'GRANT UPDATE, TRIGGER ON TABLE "sales"."orders" TO "readers" WITH GRANT OPTION',
    ]);
  });
  it("writes PUBLIC bare and never gives it the grant option", () => {
    expect(sqls(diffGrantee(fn, pub, held({ EXECUTE: false }), held({})))).toEqual(['REVOKE EXECUTE ON FUNCTION "sales"."total"(a integer, VARIADIC b text[]) FROM PUBLIC']);
    expect(() => diffGrantee(table, pub, held({}), held({ SELECT: true }))).toThrow(/PUBLIC/);
    expect(sqls(diffGrantee(table, { oid: "1", name: "PUBLIC" }, held({}), held({ SELECT: false })))).toEqual(['GRANT SELECT ON TABLE "sales"."orders" TO "PUBLIC"']);
  });
  it("writes nothing when nothing changed, and refuses a privilege of another kind of object", () => {
    expect(diffGrantee(table, role, held({ SELECT: false }), held({ SELECT: false }))).toEqual([]);
    expect(() => diffGrantee(table, role, held({}), held({ EXECUTE: false }))).toThrow(AccessSqlError);
    expect(() => diffGrantee(table, role, held({ "SELECT; DROP": false }), held({}))).toThrow(AccessSqlError);
    // A privilege this app does not offer, but the server reported, can still be revoked.
    expect(sqls(diffGrantee(table, role, held({ FUTURE: false }), held({})))).toEqual(['REVOKE FUTURE ON TABLE "sales"."orders" FROM "readers"']);
  });
  it("cycles a cell: not granted, granted, may grant on, not granted (PUBLIC skips the third)", () => {
    const a = nextCell(held({}), "SELECT", false);
    const b = nextCell(a, "SELECT", false);
    const c = nextCell(b, "SELECT", false);
    expect([a.get("SELECT"), b.get("SELECT"), c.has("SELECT")]).toEqual([false, true, false]);
    expect(nextCell(a, "SELECT", true).has("SELECT")).toBe(false);
    expect(sameHeld(held({ A: true }), held({ A: true }))).toBe(true);
    expect(sameHeld(held({ A: true }), held({ A: false }))).toBe(false);
  });
});

describe("the same change on many objects", () => {
  const objects: PgObject[] = [table, { ...table, kind: "view", name: "v" }, { ...table, kind: "sequence", name: "s" }, fn, { ...fn, kind: "procedure", name: "p", args: "" }];
  it("grants on the container first, names every object, and can cover objects created later", () => {
    const stmts = bulkStatements({ action: "grant", grantees: [role, pub], objects, privileges: { relation: ["SELECT"], sequence: ["USAGE", "SELECT"], routine: ["EXECUTE"] }, withGrantOption: false, parent: { object: schema, privileges: ["USAGE"] }, defaultsInSchema: "sales" });
    expect(sqls(stmts)).toEqual([
      'GRANT USAGE ON SCHEMA "sales" TO "readers", PUBLIC',
      'GRANT SELECT ON TABLE "sales"."orders", "sales"."v" TO "readers", PUBLIC',
      'GRANT USAGE, SELECT ON SEQUENCE "sales"."s" TO "readers", PUBLIC',
      'GRANT EXECUTE ON FUNCTION "sales"."total"(a integer, VARIADIC b text[]) TO "readers", PUBLIC',
      'GRANT EXECUTE ON PROCEDURE "sales"."p"() TO "readers", PUBLIC',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "sales" GRANT SELECT ON TABLES TO "readers", PUBLIC',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "sales" GRANT USAGE, SELECT ON SEQUENCES TO "readers", PUBLIC',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "sales" GRANT EXECUTE ON ROUTINES TO "readers", PUBLIC',
    ]);
  });
  it("revokes from the objects first and the container last, and skips classes with nothing chosen", () => {
    const stmts = bulkStatements({ action: "revoke", grantees: [role], objects, privileges: { relation: ["SELECT"] }, withGrantOption: true, parent: { object: schema, privileges: ["USAGE"] }, defaultsInSchema: null });
    expect(sqls(stmts)).toEqual(['REVOKE SELECT ON TABLE "sales"."orders", "sales"."v" FROM "readers"', 'REVOKE USAGE ON SCHEMA "sales" FROM "readers"']);
  });
  it("splits a long list into statements of fifty objects", () => {
    const many = Array.from({ length: 120 }, (_, i): PgObject => ({ kind: "table", schema: "s", name: `t${i}`, args: null }));
    const stmts = bulkStatements({ action: "grant", grantees: [role], objects: many, privileges: { relation: ["SELECT"] }, withGrantOption: true, parent: null, defaultsInSchema: null });
    expect(stmts.length).toBe(3);
    expect(stmts[2].sql.split(", ").length).toBe(20);
    expect(stmts[0].sql.endsWith('TO "readers" WITH GRANT OPTION')).toBe(true);
  });
  it("refuses a change with no role, no privilege, or the grant option for PUBLIC", () => {
    const base = { action: "grant" as const, objects, withGrantOption: false, parent: null, defaultsInSchema: null };
    expect(() => bulkStatements({ ...base, grantees: [], privileges: { relation: ["SELECT"] } })).toThrow(/at least one role/);
    expect(() => bulkStatements({ ...base, grantees: [role], privileges: {} })).toThrow(/at least one privilege/);
    expect(() => bulkStatements({ ...base, grantees: [pub], privileges: { relation: ["SELECT"] }, withGrantOption: true })).toThrow(/PUBLIC/);
    expect(() => bulkStatements({ ...base, grantees: [role], privileges: { relation: ["EXECUTE"] } })).toThrow(AccessSqlError);
  });
});

describe("the Permissions tab", () => {
  it("opens once per object, runs a database's tab in that database, and survives a restart", () => {
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
    const a = openPermissionsTab("p1", "shop", fn);
    expect(openPermissionsTab("p1", "shop", fn)).toBe(a);
    expect(openPermissionsTab("p1", "shop", { ...fn, args: "" })).not.toBe(a);
    const d = openPermissionsTab("p1", "postgres", { kind: "database", schema: "", name: "shop", args: null });
    const tabs = useWorkspaceStore.getState().tabs;
    expect(tabs.find((t) => t.id === d)?.database).toBe("shop");
    const tab = tabs.find((t) => t.id === a)!;
    expect(tab.title).toBe("Permissions: sales.total(a integer, VARIADIC b text[])");
    expect(permissionsObject(tab.objectRef)).toEqual(fn);
    const restored = sanitizePersisted(JSON.parse(JSON.stringify({ tabs: [{ ...tab, selectedText: undefined }], activeTabId: a })));
    expect(permissionsObject(restored.tabs[0].objectRef)).toEqual(fn);
    expect(permissionsObject({ schema: "s", name: "t" })).toBeNull();
    expect(permissionsObject({ schema: "s", name: "t", kind: "index" })).toBeNull();
  });
});
