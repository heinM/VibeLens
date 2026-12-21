// The statements the Roles & access tab sends, written to a fixture that a Rust test
// (crates/vibelens-core/src/access_statements_test.rs) runs through each engine's own checks:
// reads must pass read-only mode and the production write guard without a prompt, and changes
// must be split the way they were written and be seen as writes. Regenerate after changing a
// dialect with `UPDATE_ACCESS_FIXTURE=1 npx vitest run src/components/access`.
import { describe, expect, it } from "vitest";
import fixture from "../../../../crates/vibelens-core/tests/fixtures/access_statements.json?raw";
import { scriptOf, type AccessDialect, type CreateSpec, type Principal } from "../accessModel";
import { mysqlAccess } from "../mysqlAccess";
import { pgAccess } from "../pgAccess";
import { PUBLIC_OID, aclQuery, bulkStatements, containedQuery, diffGrantee, type PgObject } from "../pgObjectAccess";
import { redshiftAccess } from "../redshiftAccess";
import { READ_KEYS, allChanges, buildScript, compareSchemas, databasesQuery, schemaQuery, schemasQuery } from "../../compare/pgSchemaCompare";
import { col, con, en, fn, idx, seq, snap, tbl, view, type Rows } from "../../compare/__tests__/fixtures";

const FIXTURE = new URL("../../../../crates/vibelens-core/tests/fixtures/access_statements.json", import.meta.url).pathname;
// The app has no Node typings (it is a browser bundle); the test runner is Node.
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const principal = (over: Partial<Principal>): Principal => ({ id: "x", name: "x", host: null, kind: "user", canLogin: true, superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: null, ...over });
const spec = (over: Partial<CreateSpec>): CreateSpec => ({ kind: "user", name: "app", host: "%", password: "", attrs: {}, connLimit: null, validUntil: "", memberOf: [], ...over });
// Names and a password that would break a careless splitter or quoter.
const ODD = `o'dd; "na--me"`;
const PASSWORD = `p'w; DROP ROLE x; --"`;

function statements(d: AccessDialect, user: Principal, role: Principal, extra: Principal[] = []) {
  const all = [user, role, ...extra];
  const target = { database: "shop", schema: "sales", table: "orders" };
  const writes: { script: string; statements: number }[] = [];
  const add = (stmts: { sql: string }[]) => writes.push({ script: scriptOf(stmts.map((s) => ({ sql: s.sql, display: s.sql })), false), statements: stmts.length });
  for (const k of d.kinds) add(d.create(spec({ kind: k.kind, name: ODD, password: d.hasPassword(k.kind) ? PASSWORD : "", attrs: Object.fromEntries(d.attrs.map((a) => [a.id, true])), connLimit: d.hasConnLimit(k.kind) ? 3 : null, validUntil: d.hasValidUntil(k.kind) ? "2027-12-31" : "", memberOf: [role.id] }), all));
  add(d.alter(user, { attrs: Object.fromEntries(d.attrs.map((a) => [a.id, !user.attrs[a.id]])), connLimit: 7, validUntil: d.hasValidUntil("user") ? "2028-01-01" : "" }));
  add(d.setPassword(user, PASSWORD));
  add(d.rename(user, ODD));
  add(d.grantMembership(role, user, d.hasAdminOption(role, user)));
  add(d.revokeMembership(role, user));
  for (const t of d.targets) add(d.grantPrivileges(role, { type: t.type, ...target }, t.privileges, d.hasGrantOption));
  for (const p of all) add(d.drop(p));
  return { reads: [...d.overviewQueries().map((q) => q.sql), ...d.grantQueries(user).map((q) => q.sql)], writes: writes.filter((w) => w.statements > 0) };
}

// The Permissions tab (PostgreSQL objects): every read it sends and every statement shape it writes.
function objectStatements() {
  const o = (kind: PgObject["kind"], over: Partial<PgObject> = {}): PgObject => ({ kind, schema: ODD, name: ODD, args: null, ...over });
  const fn = o("function", { args: `a integer, VARIADIC "b; --" text[]` });
  const proc = o("procedure", { args: `INOUT "we ird" integer` });
  const all = [o("database", { schema: "" }), o("schema", { schema: "" }), o("table"), o("partitionedTable"), o("view"), o("sequence"), fn, proc];
  const reads = [...all.map((x) => aclQuery(x).sql), ...all.flatMap((x) => containedQuery(x)?.sql ?? [])];
  const role = { oid: "16385", name: ODD };
  const pub = { oid: PUBLIC_OID, name: "PUBLIC" };
  const writes: { script: string; statements: number }[] = [];
  const add = (stmts: { sql: string }[]) => writes.push({ script: scriptOf(stmts.map((s) => ({ sql: s.sql, display: s.sql })), false), statements: stmts.length });
  add(diffGrantee(o("table"), role, new Map([["SELECT", true], ["DELETE", false]]), new Map([["SELECT", false], ["INSERT", false], ["UPDATE", true]])));
  add(diffGrantee(fn, pub, new Map([["EXECUTE", false]]), new Map()));
  add(diffGrantee(proc, role, new Map(), new Map([["EXECUTE", true]])));
  add(diffGrantee(o("database", { schema: "" }), pub, new Map([["TEMPORARY", false]]), new Map([["CONNECT", false]])));
  for (const action of ["grant", "revoke"] as const) {
    add(
      bulkStatements({
        action,
        grantees: [role, pub],
        objects: [o("table"), o("view"), o("sequence"), fn, proc],
        privileges: { relation: ["SELECT", "MAINTAIN"], sequence: ["USAGE"], routine: ["EXECUTE"] },
        withGrantOption: false,
        parent: { object: o("schema", { schema: "" }), privileges: ["USAGE"] },
        defaultsInSchema: ODD,
      }),
    );
  }
  add(bulkStatements({ action: "grant", grantees: [role], objects: [o("schema", { schema: "" })], privileges: { schema: ["USAGE", "CREATE"] }, withGrantOption: true, parent: null, defaultsInSchema: null }));
  return { reads, writes };
}

// The Compare schemas tab: every catalog read it sends, and every statement shape of a migration
// (each difference on its own, then the whole script the way it runs, in one transaction).
function compareStatements() {
  const routine = (schema: string, name: string, args: string, ret: string, body: string, kind = "FUNCTION") => `CREATE OR REPLACE ${kind} ${schema}.${name}(${args})\n${kind === "FUNCTION" ? ` RETURNS ${ret}\n` : ""} LANGUAGE plpgsql\nAS $${kind.toLowerCase()}$ BEGIN PERFORM 1; PERFORM 'a;b'; END; -- ${body}\n$${kind.toLowerCase()}$`;
  const src: Rows = {
    tables: [tbl(ODD), tbl("orders"), tbl("parted", { part_key: "RANGE (d)" })],
    columns: [
      col(ODD, ODD, "bigint", { not_null: "true", ident: "a" }),
      col(ODD, "gen", "integer", { default_expr: "(1 + 1)", gen: "s" }),
      col(ODD, "state", "dev.mood", { default_expr: "'it''s; --'::dev.mood" }),
      col("orders", "id", "integer", { not_null: "true", default_expr: "nextval('dev.s'::regclass)" }),
      col("orders", "a", "bigint", { not_null: "true", ident: "a" }),
      col("orders", "b", "bigint", { not_null: "true", ident: "d" }),
      col("orders", "c", "bigint", { not_null: "true" }),
      col("orders", "note", "character varying(50)", { not_null: "true" }),
      col("orders", "wide", "text"),
      col("orders", "added", "text", { default_expr: "'a;b'::text" }),
      col("parted", "d", "date"),
    ],
    constraints: [con(ODD, "pk", "p", `PRIMARY KEY ("o'dd; ""na--me""")`), con("orders", "fk", "f", `FOREIGN KEY (id) REFERENCES dev."o'dd; ""na--me"""("o'dd; ""na--me""") ON DELETE CASCADE`), con("orders", "chk", "c", "CHECK ((note <> ';'::text))"), con("orders", "uq", "u", "UNIQUE (note)")],
    indexes: [idx("orders", "i_new", "CREATE UNIQUE INDEX i_new ON dev.orders USING btree (lower((note)::text)) WHERE (id > 0)"), idx("orders", "i_diff", "CREATE INDEX i_diff ON dev.orders USING btree (id)")],
    views: [view("v_new", " SELECT id FROM dev.orders", "id integer"), view("v_grown", " SELECT id, note FROM dev.orders", "id integer\nnote text"), view("v_moved", " SELECT note, id FROM dev.orders", "note text\nid integer"), view("mv", " SELECT count(*) AS n FROM dev.orders", "n bigint", "m")],
    sequences: [seq("s", { owned_rel: "orders", owned_col: "id" }), seq("s_diff", { step_v: "-2", min_v: "-500", cycles: "true" })],
    routines: [fn("f_new", `a integer, VARIADIC "b; --" text[]`, "integer", routine("dev", "f_new", `a integer, VARIADIC "b; --" text[]`, "integer", "new")), fn("f_diff", "", "integer", routine("dev", "f_diff", "", "integer", "two")), fn("f_ret", "", "bigint", routine("dev", "f_ret", "", "bigint", "x")), fn("p_new", "INOUT n integer", null, routine("dev", "p_new", "INOUT n integer", "", "p", "PROCEDURE"), "p")],
    enums: [...en("mood", "sad", "ok", "it's; --"), ...en(ODD, ODD, "back\\slash")],
  };
  const tgt: Rows = {
    tables: [tbl("orders"), tbl("old")],
    columns: [
      col("orders", "id", "integer", { not_null: "true" }),
      col("orders", "a", "bigint", { not_null: "true", ident: "d" }),
      col("orders", "b", "bigint", { not_null: "true" }),
      col("orders", "c", "bigint", { not_null: "true", ident: "a" }),
      col("orders", "note", "text", { default_expr: "'x'::text" }),
      col("orders", "wide", "character varying(10)", { not_null: "true" }),
      col("orders", "legacy", "text"),
      col("old", "id", "integer"),
    ],
    constraints: [con("orders", "chk", "c", "CHECK ((note <> ''::text))"), con("orders", "old_fk", "f", "FOREIGN KEY (id) REFERENCES prod.old(id)"), con("orders", "old_uq", "u", "UNIQUE (legacy)")],
    indexes: [idx("orders", "i_old", "CREATE INDEX i_old ON prod.orders USING btree (legacy)"), idx("orders", "i_diff", "CREATE INDEX i_diff ON prod.orders USING btree (note)")],
    views: [view("v_old", " SELECT id FROM prod.orders", "id integer"), view("v_grown", " SELECT id FROM prod.orders", "id integer"), view("v_moved", " SELECT id, note FROM prod.orders", "id integer\nnote text"), view("mv", " SELECT 1 AS n", "n integer", "m"), view("mv_old", " SELECT 1 AS n", "n integer", "m")],
    sequences: [seq("s_diff", { owned_rel: "orders", owned_col: "id" }), seq("s_old")],
    routines: [fn("f_old", `INOUT "we ird" integer`, "integer", routine("prod", "f_old", `INOUT "we ird" integer`, "integer", "old")), fn("f_diff", "", "integer", routine("prod", "f_diff", "", "integer", "one")), fn("f_ret", "", "integer", routine("prod", "f_ret", "", "integer", "x")), fn("p_old", "", null, routine("prod", "p_old", "", "", "p", "PROCEDURE"), "p")],
    enums: [...en("mood", "sad", "it's; --"), ...en("old_type", "x")],
  };
  const c = compareSchemas(snap("dev", src), snap(ODD, tgt));
  const writes: { script: string; statements: number }[] = [];
  for (const x of allChanges(c)) {
    if (x.stmts.length === 0) throw new Error(`The fixture has a change without SQL: ${x.id}: ${x.notes.join(" ")}`);
    writes.push({ script: scriptOf(x.stmts.map((s) => ({ sql: s.sql, display: s.sql })), false), statements: x.stmts.length });
  }
  const whole = buildScript(c, new Set(allChanges(c).map((x) => x.id)));
  writes.push({ script: scriptOf(whole.map((s) => ({ sql: s.sql, display: s.sql })), true), statements: whole.length + 2 });
  return { reads: [...READ_KEYS.map((k) => schemaQuery(k, ODD, 1).sql), databasesQuery().sql, schemasQuery().sql], writes };
}

// The reads of the Permissions tab and of the Compare schemas tab are kept apart from the Roles
// tab's (`objectReads`, `compareReads`): Rust exempts `reads` from personal-data value masking and
// deliberately does not exempt these.
function withObjects(e: ReturnType<typeof statements>) {
  const objects = objectStatements();
  const compare = compareStatements();
  return { reads: e.reads, objectReads: objects.reads, compareReads: compare.reads, writes: [...e.writes, ...objects.writes, ...compare.writes] };
}

const current = () => ({
  postgres: withObjects(statements(pgAccess, principal({ id: "app", name: ODD, ref: "16384", attrs: { login: true } }), principal({ id: "readers", name: "readers", kind: "role", canLogin: false, ref: "16385" }))),
  mysql: statements(mysqlAccess, principal({ id: "app@10.%", name: "o'dd; \"na--me\"".slice(0, 16), host: "10.%", attrs: { locked: false, defaultRoles: false } }), principal({ id: "readers@%", name: "readers", host: "%", kind: "role", canLogin: false })),
  redshift: statements(
    redshiftAccess,
    principal({ id: "user:AzureAD:a@b.c", name: "AzureAD:a@b.c", attrs: { createdb: false, superuser: false } }),
    principal({ id: "role:reporting", name: "reporting", kind: "role", canLogin: false }),
    [principal({ id: "group:analysts", name: ODD, kind: "group", canLogin: false })],
  ),
});

describe("statements fixture for the Rust checks", () => {
  it("matches what the dialects write today", async () => {
    const now = `${JSON.stringify(current(), null, 2)}\n`;
    if (env.UPDATE_ACCESS_FIXTURE) {
      const nodeFs = "node:fs";
      const fs = (await import(/* @vite-ignore */ nodeFs)) as { writeFileSync(path: string, text: string): void };
      fs.writeFileSync(decodeURIComponent(FIXTURE), now);
      return;
    }
    expect(fixture).toBe(now);
  });
});
