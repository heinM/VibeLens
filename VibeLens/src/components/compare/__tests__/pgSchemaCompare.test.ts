import { describe, expect, it } from "vitest";
import type { ReadQuery, ReadResults } from "../../access/accessModel";
import type { Target } from "../../access/runAccess";
import { MAX_PAGES, PAGE, READ_KEYS, allChanges, buildScript, compareSchemas, databasesQuery, defaultSelection, isWidening, parseList, parseSnapshot, pathsAgree, schemaQuery, schemasQuery, scriptText, splitScript, type Comparison } from "../pgSchemaCompare";
import { fragmentProblem, replaceQualifier, tokenize } from "../pgSqlText";
import { readSchema, runComparison } from "../runCompare";
import { MASKED, ODD, col, con, en, fn, idx, read, results, seq, snap, tbl, view, type Rows } from "./fixtures";

const compare = (a: Rows, b: Rows, sa = "app", sb = "app"): Comparison => compareSchemas(snap(sa, a), snap(sb, b));
const find = (c: Comparison, id: string) => allChanges(c).find((x) => x.id === id);
const sqlOf = (c: Comparison, id: string) => find(c, id)?.stmts.map((s) => s.sql) ?? [];
const all = (c: Comparison) => buildScript(c, new Set(allChanges(c).map((x) => x.id)));
/** Whether a statement, read the way PostgreSQL reads it, is one statement with nothing after it. */
const single = (sql: string) => !tokenize(sql).some((t) => t.t === "bad" || t.t === "comment" || (t.t === "sym" && t.v === ";"));

describe("reading server-printed SQL", () => {
  it("rewrites a schema qualifier only where it is an identifier", () => {
    const r = replaceQualifier(`SELECT a.x, 'app.t' AS s, app.f(1) FROM app.t a JOIN "app".u ON true WHERE y = nextval('app.seq'::regclass)`, "app", `"other".`);
    expect(r.sql).toBe(`SELECT a.x, 'app.t' AS s, "other".f(1) FROM "other".t a JOIN "other".u ON true WHERE y = nextval('"other".seq'::regclass)`);
    expect(r.count).toBe(4);
    expect(r.opaque).toBe(false);
  });

  it("leaves a dollar-quoted body alone and says that it mentions the schema", () => {
    const def = "CREATE OR REPLACE FUNCTION app.f()\n RETURNS bigint\n LANGUAGE sql\nAS $function$ select count(*) from app.t; $function$";
    const r = replaceQualifier(def, "app", `"other".`);
    expect(r.sql).toContain(`FUNCTION "other".f()`);
    expect(r.sql).toContain("from app.t;");
    expect(r).toMatchObject({ count: 1, opaque: true });
  });

  it("does not take a column of a table called like the schema, or a longer name, for the schema", () => {
    expect(replaceQualifier("SELECT x.app.y, apple.z, app_1.q FROM t", "app", "").count).toBe(0);
    expect(replaceQualifier(`SELECT "we""ird".a FROM "we""ird".t`, `we"ird`, "").sql).toBe("SELECT a FROM t");
  });

  it("refuses a definition that is not plainly one statement", () => {
    expect(fragmentProblem("CHECK ((note <> 'a;b'::text))")).toBeNull();
    expect(fragmentProblem("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $f$ select 1; $f$")).toBeNull();
    expect(fragmentProblem("CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END")).toMatch(/more than one statement/);
    expect(fragmentProblem("CHECK (true); DROP TABLE x")).toMatch(/more than one statement/);
    expect(fragmentProblem("CHECK (true) -- x")).toMatch(/comment/);
    expect(fragmentProblem("CHECK (true) /* x */")).toMatch(/comment/);
    expect(fragmentProblem("CHECK ((a = 'x))")).toMatch(/unterminated/);
    expect(fragmentProblem('CHECK ("a = 1)')).toMatch(/unterminated/);
    expect(fragmentProblem("CHECK ((a = 1)")).toMatch(/parentheses/);
    expect(fragmentProblem("  ")).toMatch(/empty/);
  });
});

describe("catalog reads", () => {
  it("are single SELECTs with the schema as a constant and a bounded page", () => {
    for (const k of READ_KEYS) {
      const q = schemaQuery(k, ODD, 2);
      expect(q.key).toBe(k);
      expect(q.sql.startsWith("SELECT ")).toBe(true);
      expect(q.sql).toContain(`$q$${ODD}$q$`);
      expect(q.sql.endsWith(`LIMIT ${PAGE + 1} OFFSET ${2 * PAGE}`)).toBe(true);
      expect(single(q.sql)).toBe(true);
    }
    expect(schemaQuery("tables", "a$q$b").sql).toContain("$qq$a$q$b$qq$");
    expect(() => schemaQuery("tables", "a\nb")).toThrow(/control/);
    expect(() => schemaQuery("tables", " ")).toThrow(/required/);
  });

  it("name no result column in a way the engine would mask", () => {
    for (const k of READ_KEYS) for (const alias of schemaQuery(k, "s").sql.match(/ AS ([a-z_]+)/g) ?? []) expect(alias).not.toMatch(/ AS (name|owner|email|user|label_name|address|phone)$/);
  });

  it("list databases and schemas for the pickers, leaving out what did not arrive as text", () => {
    expect(single(databasesQuery().sql) && single(schemasQuery().sql)).toBe(true);
    expect(parseList({ schemas: read([{ sch: "public" }, { sch: MASKED }, { sch: "sales" }]) }, "schemas")).toEqual(["public", "sales"]);
  });

  it("are read page after page, and given up with a warning past the cap", async () => {
    const asked: ReadQuery[] = [];
    const many = Array.from({ length: PAGE + 1 }, (_, i) => tbl(`t${i}`));
    const reads = async (_t: Target, queries: ReadQuery[]): Promise<ReadResults> => {
      asked.push(...queries);
      return Object.fromEntries(queries.map((q) => [q.key, read(q.key === "tables" && q.sql.endsWith("OFFSET 0") ? many : q.key === "tables" ? [tbl("last")] : [])]));
    };
    const s = await readSchema({ profileId: "p", database: null, schema: "app" }, reads);
    expect(asked.filter((q) => q.key === "tables").map((q) => q.sql.slice(q.sql.lastIndexOf("OFFSET")))).toEqual(["OFFSET 0", `OFFSET ${PAGE}`]);
    expect(asked.filter((q) => q.key === "views")).toHaveLength(1);
    expect(s.tables.size).toBe(PAGE + 1);
    expect(s.tables.has(`t${PAGE}`)).toBe(false);
    expect(s.skipped.size).toBe(0);

    const endless = async (_t: Target, queries: ReadQuery[]): Promise<ReadResults> => Object.fromEntries(queries.map((q) => [q.key, read(q.key === "indexes" ? many.map((t) => idx("t", String(t.rel), "x")) : [])]));
    const cut = await readSchema({ profileId: "p", database: null, schema: "app" }, endless);
    expect(cut.skipped.has("table")).toBe(true);
    expect(cut.skipped.has("view")).toBe(false);
    expect(cut.warnings.join(" ")).toContain(`more than ${(PAGE * MAX_PAGES).toLocaleString("en")} indexes`);
  });

  it("read the source and the target each on its own connection, with SELECTs only", async () => {
    const seen: { profileId: string; sql: string }[] = [];
    const reads = async (t: Target, queries: ReadQuery[]): Promise<ReadResults> => {
      for (const q of queries) seen.push({ profileId: t.profileId, sql: q.sql });
      return results({});
    };
    const c = await runComparison({ profileId: "dev", database: "a", schema: "s1" }, { profileId: "prod", database: null, schema: "s2" }, reads);
    expect(c.objects).toEqual([]);
    expect(seen.every((x) => x.sql.startsWith("SELECT "))).toBe(true);
    expect(seen.filter((x) => x.profileId === "dev").every((x) => x.sql.includes("$q$s1$q$"))).toBe(true);
    expect(seen.filter((x) => x.profileId === "prod").every((x) => x.sql.includes("$q$s2$q$"))).toBe(true);
  });
});

describe("what could not be read", () => {
  const base: Rows = { tables: [tbl("orders")], columns: [col("orders", "id", "integer")] };

  it("is never taken for empty, identical or something to create or drop", () => {
    const c = compare({ tables: [tbl("orders")], columns: [col("orders", "id", "integer", { default_expr: MASKED })] }, base);
    expect(c.objects).toMatchObject([{ id: "table:orders", status: "unreadable", changes: [] }]);
    expect(c.identical.table).toEqual([]);
    expect(all(c)).toEqual([]);
    // The same when the object is missing on the other side: no CREATE from half a definition, and no DROP.
    for (const [a, b] of [[{ views: [view("v", "SELECT 1", "x integer"), { ...view("w", "SELECT 1", "x integer"), def: MASKED }] }, {}], [{}, { routines: [fn("f", "", "integer", MASKED as unknown as string)] }]] as [Rows, Rows][]) {
      const one = compare(a, b);
      expect(one.objects.filter((o) => o.status === "unreadable")).toHaveLength(1);
      expect(one.objects.find((o) => o.status === "unreadable")!.changes).toEqual([]);
    }
  });

  it("stops the comparison of a kind when a row does not say which object it belongs to", () => {
    const c = compare({ ...base, tables: [tbl("orders"), tbl(MASKED as unknown as string)] }, { tables: [tbl("orders"), tbl("people")], columns: [col("orders", "id", "integer"), col("people", "id", "integer")] });
    expect(c.skipped).toEqual(["table"]);
    expect(c.objects).toEqual([]);
    expect(c.warnings.join(" ")).toMatch(/1 catalog row of schema app could not be read/);
    expect(c.warnings.join(" ")).toMatch(/Tables were not compared/);
  });

  it("stops the comparison of a kind whose read failed or was cut off, and keeps the others", () => {
    const failed = parseSnapshot("app", { ...results({ views: [view("v", "SELECT 1", "x integer")] }), constraints: { ok: false, error: "permission denied" } });
    const c = compareSchemas(failed, snap("app", { tables: [tbl("t")], columns: [col("t", "id", "integer")] }));
    expect(c.skipped).toEqual(["table"]);
    expect(c.objects.map((o) => o.id)).toEqual(["view:v"]);
    expect(c.warnings[0]).toBe("Source: The constraints of schema app could not be read: permission denied");
    expect(parseSnapshot("app", results({}), ["routines"]).skipped.has("routine")).toBe(true);
  });
});

describe("tables", () => {
  const src: Rows = {
    tables: [tbl("orders", { trigger_count: "2", policy_count: "1", rls: "true" }), tbl("same")],
    columns: [
      col("orders", "id", "bigint", { not_null: "true", ident: "a" }),
      col("orders", "email", "text", { not_null: "true" }),
      col("orders", "amount", "numeric(12,2)"),
      col("orders", "note", "character varying(50)", { default_expr: "'x'::character varying" }),
      col("orders", "total", "integer", { default_expr: "(1 + 1)", gen: "s" }),
      col("orders", "added", "integer", { not_null: "true" }),
      col("same", "id", "integer"),
    ],
    constraints: [con("orders", "orders_pkey", "p", "PRIMARY KEY (id)"), con("orders", "amount_ok", "c", "CHECK ((amount >= (0)::numeric))"), con("orders", "orders_same_fkey", "f", "FOREIGN KEY (id) REFERENCES same(id)")],
    indexes: [idx("orders", "orders_email_idx", "CREATE INDEX orders_email_idx ON app.orders USING btree (lower(email))"), idx("orders", "orders_new_idx", "CREATE UNIQUE INDEX orders_new_idx ON app.orders USING btree (amount)")],
  };
  const tgt: Rows = {
    tables: [tbl("orders"), tbl("same"), tbl("old")],
    columns: [
      col("orders", "id", "bigint", { not_null: "true" }),
      col("orders", "email", "character varying(10)"),
      col("orders", "amount", "numeric(10,2)", { not_null: "true" }),
      col("orders", "note", "text"),
      col("orders", "total", "integer", { default_expr: "(1 + 2)", gen: "s" }),
      col("orders", "legacy", "text"),
      col("same", "id", "integer"),
      col("old", "id", "integer"),
    ],
    constraints: [con("orders", "amount_ok", "c", "CHECK ((amount > (0)::numeric))"), con("orders", "legacy_ok", "c", "CHECK ((legacy <> ''::text))"), con("old", "old_fk", "f", "FOREIGN KEY (id) REFERENCES orders(id)")],
    indexes: [idx("orders", "orders_email_idx", "CREATE INDEX orders_email_idx ON app.orders USING btree (email)"), idx("orders", "orders_old_idx", "CREATE INDEX orders_old_idx ON app.orders USING btree (legacy)")],
  };
  const c = compare(src, tgt);
  const A = `ALTER TABLE "app"."orders"`;

  it("counts identical tables and reports each difference of the others", () => {
    expect(c.identical.table).toEqual(["same"]);
    expect(c.objects.map((o) => [o.id, o.status])).toEqual([
      ["table:old", "onlyTarget"],
      ["table:orders", "different"],
    ]);
    expect(sqlOf(c, "table:orders:column:id:identity")).toEqual([`${A} ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY`]);
    expect(sqlOf(c, "table:orders:column:email:type")).toEqual([`${A} ALTER COLUMN "email" TYPE text`]);
    expect(sqlOf(c, "table:orders:column:email:null")).toEqual([`${A} ALTER COLUMN "email" SET NOT NULL`]);
    expect(sqlOf(c, "table:orders:column:amount:type")).toEqual([`${A} ALTER COLUMN "amount" TYPE numeric(12,2)`]);
    expect(sqlOf(c, "table:orders:column:amount:null")).toEqual([`${A} ALTER COLUMN "amount" DROP NOT NULL`]);
    expect(sqlOf(c, "table:orders:column:note:type")).toEqual([`${A} ALTER COLUMN "note" TYPE character varying(50)`]);
    expect(sqlOf(c, "table:orders:column:note:default")).toEqual([`${A} ALTER COLUMN "note" SET DEFAULT 'x'::character varying`]);
    expect(sqlOf(c, "table:orders:column:added")).toEqual([`${A} ADD COLUMN "added" integer NOT NULL`]);
    expect(find(c, "table:orders:column:added")!.notes.join(" ")).toMatch(/fails if the target table has rows/);
    expect(sqlOf(c, "table:orders:column:legacy")).toEqual([`${A} DROP COLUMN "legacy"`]);
    expect(sqlOf(c, "table:orders:constraint:orders_pkey")).toEqual([`${A} ADD CONSTRAINT "orders_pkey" PRIMARY KEY (id)`]);
    expect(sqlOf(c, "table:orders:constraint:amount_ok")).toEqual([`${A} DROP CONSTRAINT "amount_ok"`, `${A} ADD CONSTRAINT "amount_ok" CHECK ((amount >= (0)::numeric))`]);
    expect(sqlOf(c, "table:orders:constraint:legacy_ok")).toEqual([`${A} DROP CONSTRAINT "legacy_ok"`]);
    expect(sqlOf(c, "table:orders:index:orders_email_idx")).toEqual([`DROP INDEX "app"."orders_email_idx"`, "CREATE INDEX orders_email_idx ON app.orders USING btree (lower(email))"]);
    expect(sqlOf(c, "table:orders:index:orders_old_idx")).toEqual([`DROP INDEX "app"."orders_old_idx"`]);
    expect(sqlOf(c, "table:old")).toEqual([`DROP TABLE "app"."old"`]);
  });

  it("writes no statement for what cannot be changed in place", () => {
    const g = find(c, "table:orders:column:total:generated")!;
    expect(g.stmts).toEqual([]);
    expect(g.notes.join(" ")).toMatch(/no statement is written/);
    const p = compare({ tables: [tbl("t", { part_key: "RANGE (d)" })], columns: [col("t", "d", "date")] }, { tables: [tbl("t")], columns: [col("t", "d", "date")] });
    expect(find(p, "table:t:partition")!.stmts).toEqual([]);
  });

  it("flags triggers, policies and partitioning of a source table, which are not compared", () => {
    const flags = c.objects.find((o) => o.id === "table:orders")!.flags.join(" ");
    expect(flags).toMatch(/2 triggers/);
    expect(flags).toMatch(/row-level security turned on and 1 policy/);
    const p = compare({ tables: [tbl("t", { part_key: "RANGE (d)" })], columns: [col("t", "d", "date")] }, {});
    expect(p.objects[0].flags.join(" ")).toMatch(/partitions are not compared/);
    expect(sqlOf(p, "table:t")[0]).toBe(`CREATE TABLE "app"."t" (\n  "d" date\n) PARTITION BY RANGE (d)`);
  });

  it("marks what can lose data as destructive and leaves it unticked", () => {
    const destructive = allChanges(c).filter((x) => x.destructive).map((x) => x.id).sort();
    expect(destructive).toEqual(["table:old", "table:orders:column:legacy", "table:orders:column:note:type", "table:orders:constraint:amount_ok", "table:orders:constraint:legacy_ok", "table:orders:index:orders_email_idx", "table:orders:index:orders_old_idx"]);
    const ticked = defaultSelection(c);
    for (const id of destructive) expect(ticked.has(id)).toBe(false);
    expect(ticked.has("table:orders:column:total:generated")).toBe(false);
    expect(ticked.has("table:orders:column:email:type")).toBe(true);
    expect(buildScript(c, ticked).some((s) => s.destructive || /\bDROP (TABLE|COLUMN|CONSTRAINT|INDEX)\b/.test(s.sql))).toBe(false);
    // Dropping an identity loses its sequence.
    const d = compare({ tables: [tbl("t")], columns: [col("t", "id", "integer", { not_null: "true" })] }, { tables: [tbl("t")], columns: [col("t", "id", "integer", { not_null: "true", ident: "d" })] });
    expect(find(d, "table:t:column:id:identity")).toMatchObject({ destructive: true, stmts: [{ sql: `ALTER TABLE "app"."t" ALTER COLUMN "id" DROP IDENTITY` }] });
  });

  it("treats only known widenings as safe type changes", () => {
    for (const [a, b] of [["smallint", "bigint"], ["integer", "integer"], ["character varying(10)", "character varying(20)"], ["character varying(10)", "text"], ["character varying(10)", "character varying"], ["numeric(10,2)", "numeric(12,2)"], ["numeric(10,2)", "numeric"], ["real", "double precision"]]) expect(isWidening(a, b)).toBe(true);
    for (const [a, b] of [["bigint", "integer"], ["text", "character varying(10)"], ["character varying", "character varying(10)"], ["numeric(10,2)", "numeric(12,3)"], ["numeric", "numeric(10,2)"], ["text", "integer"], ["timestamp with time zone", "date"], ["integer", "text"]]) expect(isWidening(a, b)).toBe(false);
  });

  it("orders the script: drops first in reverse, then types, sequences, tables, constraints, indexes, foreign keys", () => {
    const script = all(c).map((s) => s.sql);
    const at = (needle: string) => {
      const i = script.findIndex((s) => s.includes(needle));
      expect(i, needle).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at("DROP INDEX")).toBeLessThan(at("DROP CONSTRAINT"));
    expect(at("DROP CONSTRAINT")).toBeLessThan(at("DROP COLUMN"));
    expect(at("DROP COLUMN")).toBeLessThan(at("DROP TABLE"));
    expect(at("DROP TABLE")).toBeLessThan(at("ADD COLUMN"));
    expect(at("ADD COLUMN")).toBeLessThan(at("ADD CONSTRAINT \"orders_pkey\""));
    expect(at("ADD CONSTRAINT \"orders_pkey\"")).toBeLessThan(at("CREATE UNIQUE INDEX"));
    expect(at("CREATE UNIQUE INDEX")).toBeLessThan(at("FOREIGN KEY"));
  });

  it("creates a missing table with its sequence and type first, and its keys and indexes after", () => {
    const n = compare(
      {
        ...src,
        enums: en("mood", "ok", "it's"),
        sequences: [seq("orders_id_seq", { seq_type: "integer", owned_rel: "orders", owned_col: "id" })],
        views: [view("v", " SELECT id FROM orders", "id bigint")],
        routines: [fn("f", "x integer", "integer", "CREATE OR REPLACE FUNCTION app.f(x integer)\n RETURNS integer\n LANGUAGE sql\nAS $function$ select 1; $function$")],
      },
      { tables: [tbl("same")], columns: [col("same", "id", "integer")] },
    );
    expect(all(n).map((s) => s.sql.split(/[ (\n]/).slice(0, 3).join(" "))).toEqual([
      "CREATE TYPE \"app\".\"mood\"",
      "CREATE SEQUENCE \"app\".\"orders_id_seq\"",
      "CREATE TABLE \"app\".\"orders\"",
      "CREATE OR REPLACE",
      "ALTER TABLE \"app\".\"orders\"",
      "ALTER TABLE \"app\".\"orders\"",
      "CREATE INDEX orders_email_idx",
      "CREATE UNIQUE INDEX",
      "ALTER TABLE \"app\".\"orders\"",
      "CREATE VIEW \"app\".\"v\"",
      "ALTER SEQUENCE \"app\".\"orders_id_seq\"",
    ]);
    const script = all(n).map((s) => s.sql);
    expect(script[0]).toBe(`CREATE TYPE "app"."mood" AS ENUM ('ok', 'it''s')`);
    expect(script[2]).toBe(
      `CREATE TABLE "app"."orders" (\n  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,\n  "email" text NOT NULL,\n  "amount" numeric(12,2),\n  "note" character varying(50) DEFAULT 'x'::character varying,\n  "total" integer GENERATED ALWAYS AS ((1 + 1)) STORED,\n  "added" integer NOT NULL\n)`,
    );
    expect(script[8]).toContain("FOREIGN KEY");
    expect(script[10]).toBe(`ALTER SEQUENCE "app"."orders_id_seq" OWNED BY "app"."orders"."id"`);
    expect(defaultSelection(n).size).toBe(allChanges(n).length);
  });

  it("quotes every name it writes, whatever is in it", () => {
    const rows = (schemaWord: string): Rows => ({
      tables: [tbl(ODD)],
      columns: [col(ODD, ODD, "integer"), col(ODD, "extra", "integer")],
      constraints: [con(ODD, ODD, "u", `UNIQUE ("o'dd; ""na--me"" /*x*/")`)],
      sequences: [seq(ODD, { owned_rel: ODD, owned_col: ODD })],
      enums: en(ODD, ODD, "back\\slash"),
      views: [view(ODD, ` SELECT 1 AS "${schemaWord}"`, "x integer")],
    });
    const q = `"o'dd; ""na--me"" /*x*/"`;
    const created = compare(rows("a"), {}, ODD, ODD);
    const dropped = compare({}, rows("a"), ODD, ODD);
    const changed = compare({ ...rows("a"), columns: [col(ODD, ODD, "bigint")], constraints: [] }, rows("a"), ODD, ODD);
    for (const c2 of [created, dropped, changed]) {
      const script = all(c2);
      expect(script.length).toBeGreaterThan(2);
      for (const s of script) {
        expect(single(s.sql), s.sql).toBe(true);
        expect(s.sql).toContain(`${q}.`);
      }
    }
    expect(all(created).map((s) => s.sql)).toContain(`CREATE TYPE ${q}.${q} AS ENUM ('o''dd; "na--me" /*x*/', $q$back\\slash$q$)`);
    expect(all(dropped).map((s) => s.sql)).toContain(`DROP TABLE ${q}.${q}`);
    expect(all(changed).map((s) => s.sql)).toEqual([`ALTER TABLE ${q}.${q} DROP CONSTRAINT ${q}`, `ALTER TABLE ${q}.${q} DROP COLUMN "extra"`, `ALTER TABLE ${q}.${q} ALTER COLUMN ${q} TYPE bigint`]);
    // A name that cannot be written at all leaves the change without SQL, with the reason.
    const long = compare({}, { tables: [tbl("x".repeat(64))], columns: [col("x".repeat(64), "id", "integer")] });
    expect(allChanges(long)[0]).toMatchObject({ stmts: [], notes: expect.arrayContaining([expect.stringMatching(/longer than 63/)]) });
  });

  it("refuses a definition from the server that is more than one statement", () => {
    const evil = compare({ tables: [tbl("t")], columns: [col("t", "id", "integer", { default_expr: "0; DROP TABLE users" })], constraints: [con("t", "c", "c", "CHECK (true)); DROP TABLE users; --")] }, { tables: [tbl("t")], columns: [col("t", "id", "integer")] });
    for (const x of allChanges(evil)) {
      expect(x.stmts).toEqual([]);
      expect(x.notes.join(" ")).toMatch(/cannot be written into a script here/);
    }
    expect(all(evil)).toEqual([]);
  });
});

describe("schemas with different names", () => {
  const side = (s: string): Rows => ({
    tables: [tbl("orders"), tbl("items")],
    columns: [col("orders", "id", "integer", { default_expr: `nextval('${s}.orders_id_seq'::regclass)` }), col("orders", "state", `${s}.mood`), col("items", "order_id", "integer")],
    constraints: [con("items", "items_fk", "f", `FOREIGN KEY (order_id) REFERENCES ${s}.orders(id)`)],
    indexes: [idx("items", "items_idx", `CREATE INDEX items_idx ON ${s}.items USING btree (order_id)`)],
    views: [view("v", ` SELECT id FROM ${s}.orders`, "id integer")],
    routines: [fn("f", `m ${s}.mood`, "text", `CREATE OR REPLACE FUNCTION ${s}.f(m ${s}.mood)\n RETURNS text\n LANGUAGE sql\nAS $function$ select m::text $function$`)],
    enums: en("mood", "ok"),
    sequences: [seq("orders_id_seq", { owned_rel: "orders", owned_col: "id" })],
  });

  it("are identical when only the schema name in the definitions differs", () => {
    const c = compare(side("dev"), side("prod"), "dev", "prod");
    expect(c.objects).toEqual([]);
    expect(c.identical).toEqual({ table: ["items", "orders"], view: ["v"], sequence: ["orders_id_seq"], routine: ["f(m mood)"], enum: ["mood"] });
    // A name printed without its schema is found through the search_path, and may be another object: not identical.
    expect(compare(side("dev"), { ...side("prod"), views: [view("v", " SELECT id FROM orders", "id integer")] }, "dev", "prod").objects.map((o) => o.id)).toEqual(["view:v"]);
  });

  it("rewrites the source schema in what it creates on the target, and says so", () => {
    const c = compare(side("dev"), {}, "dev", "prod");
    const script = all(c).map((s) => s.sql);
    expect(script.join("\n")).not.toMatch(/\bdev\./);
    expect(script).toContain(`CREATE TABLE "prod"."orders" (\n  "id" integer DEFAULT nextval('"prod".orders_id_seq'::regclass),\n  "state" "prod".mood\n)`);
    expect(script).toContain(`ALTER TABLE "prod"."items" ADD CONSTRAINT "items_fk" FOREIGN KEY (order_id) REFERENCES "prod".orders(id)`);
    expect(script).toContain(`CREATE INDEX items_idx ON "prod".items USING btree (order_id)`);
    expect(script).toContain(`CREATE VIEW "prod"."v" AS\nSELECT id FROM "prod".orders`);
    expect(script.find((s) => s.includes("FUNCTION"))).toContain(`FUNCTION "prod".f(m "prod".mood)`);
    expect(find(c, "view:v")!.notes.join(" ")).toMatch(/names schema dev; that was rewritten to prod in 1 place/);
    expect(find(c, "enum:mood")!.notes).toEqual([]);
  });

  it("does not rewrite inside a function body, and says that the body names the source schema", () => {
    const def = (s: string) => `CREATE OR REPLACE FUNCTION ${s}.n()\n RETURNS bigint\n LANGUAGE sql\nAS $function$ select count(*) from dev.orders $function$`;
    const c = compare({ routines: [fn("n", "", "bigint", def("dev"))] }, {}, "dev", "prod");
    expect(sqlOf(c, "routine:n()")[0]).toBe(def(`"prod"`));
    expect(find(c, "routine:n()")!.notes.join(" ")).toMatch(/body mentions schema dev and was left as it is/);
  });
});

describe("the search_path of the two connections", () => {
  const path = (list: string) => [{ path_list: list }];
  const t: Rows = { tables: [tbl("t")], columns: [col("t", "id", "integer")], views: [view("v", " SELECT id FROM t", "id integer")] };

  it("lines up when the compared schema is off both paths, or alone on both", () => {
    const agree = (a: string, b: string, sa = "dev", sb = "prod") => pathsAgree(snap(sa, { path: path(a) }), snap(sb, { path: path(b) }));
    expect(agree("public", "public")).toBe(true);
    expect(agree("", "")).toBe(true);
    expect(agree("dev", "prod")).toBe(true);
    expect(agree("public", "public", "public", "public")).toBe(true);
    expect(agree("dev\npublic", "prod\npublic")).toBe(false);
    expect(agree("dev", "public")).toBe(false);
    expect(agree("public", "public\nextra")).toBe(false);
    expect(agree("public", "public", "public", "prod")).toBe(false);
    expect(pathsAgree(snap("dev", {}), parseSnapshot("prod", { ...results({}), path: { ok: false, error: "x" } }))).toBe(false);
  });

  it("is warned about, and noted on every statement, when it does not line up", () => {
    const c = compare({ ...t, path: path("dev\npublic") }, { path: path("public") }, "dev", "prod");
    expect(c.warnings[0]).toMatch(/search_path of the two connections does not line up \(source: dev, public; target: public\)/);
    expect(allChanges(c).length).toBe(2);
    for (const x of allChanges(c)) expect(x.notes.join(" ")).toMatch(/resolve names without a schema differently/);
    const ok = compare(t, {}, "dev", "prod");
    expect(ok.warnings).toEqual([]);
    for (const x of allChanges(ok)) expect(x.notes.join(" ")).not.toMatch(/search_path/);
  });

  it("says when a schema does not exist", () => {
    const c = compare(t, { path: [] });
    expect(c.warnings.join(" ")).toMatch(/Target: There is no schema called app in this database\./);
  });
});

describe("what the comparison leaves out", () => {
  it("names the source tables with triggers, policies or partitions even when they are identical", () => {
    const rows = (over = {}): Rows => ({ tables: [tbl("a", over), tbl("b")], columns: [col("a", "id", "integer"), col("b", "id", "integer")] });
    const c = compare(rows({ trigger_count: "3", policy_count: "1", part_key: "LIST (id)" }), rows({ part_key: "LIST (id)" }));
    expect(c.objects).toEqual([]);
    expect(c.uncovered).toEqual(["Source tables with triggers, which are not compared and not created: a.", "Source tables with row-level security or policies, which are not compared and not created: a.", "Source tables with partitions, which are not compared and not created: a."]);
    expect(compare(rows(), rows({ trigger_count: "3" })).uncovered).toEqual([]);
  });

  it("refuses a name that starts or ends with a space, which trimming would turn into another name", () => {
    const c = compare({}, { tables: [tbl(" orders")], columns: [col(" orders", "id", "integer")] });
    expect(allChanges(c)[0]).toMatchObject({ stmts: [], notes: expect.arrayContaining([expect.stringMatching(/starts or ends with a space/)]) });
  });
});

describe("views, sequences, routines and enum types", () => {
  it("creates the indexes of a materialized view with it, and compares them", () => {
    const mv = (def: string) => view("mv", def, "n integer", "m");
    const index = (s: string, on = "n") => idx("mv", "mv_idx", `CREATE UNIQUE INDEX mv_idx ON ${s}.mv USING btree (${on})`);
    const fresh = compare({ views: [mv(" SELECT 1 AS n")], indexes: [index("dev")] }, {}, "dev", "prod");
    expect(all(fresh).map((s) => s.sql)).toEqual([`CREATE MATERIALIZED VIEW "prod"."mv" AS\nSELECT 1 AS n`, `CREATE UNIQUE INDEX mv_idx ON "prod".mv USING btree (n)`]);
    const again = compare({ views: [mv(" SELECT 2 AS n")], indexes: [index("dev")] }, { views: [mv(" SELECT 1 AS n")], indexes: [index("prod")] }, "dev", "prod");
    expect(all(again).map((s) => s.sql)).toEqual([`DROP MATERIALIZED VIEW "prod"."mv"`, `CREATE MATERIALIZED VIEW "prod"."mv" AS\nSELECT 2 AS n`, `CREATE UNIQUE INDEX mv_idx ON "prod".mv USING btree (n)`]);
    const same = compare({ views: [mv(" SELECT 1 AS n")], indexes: [index("dev")] }, { views: [mv(" SELECT 1 AS n")], indexes: [index("prod")] }, "dev", "prod");
    expect(same.identical.view).toEqual(["mv"]);
    const idxOnly = compare({ views: [mv(" SELECT 1 AS n")], indexes: [index("dev")] }, { views: [mv(" SELECT 1 AS n")] }, "dev", "prod");
    expect(idxOnly.objects).toMatchObject([{ id: "view:mv", status: "different" }]);
    expect(sqlOf(idxOnly, "view:mv:index:mv_idx")).toEqual([`CREATE UNIQUE INDEX mv_idx ON "prod".mv USING btree (n)`]);
    // An index or routine definition that does not name the source schema cannot be pointed at the target.
    const unnamed = compare({ views: [mv(" SELECT 1 AS n")], indexes: [idx("mv", "mv_idx", "CREATE INDEX mv_idx ON mv USING btree (n)")] }, { views: [mv(" SELECT 1 AS n")] }, "dev", "prod");
    expect(find(unnamed, "view:mv:index:mv_idx")).toMatchObject({ stmts: [], notes: expect.arrayContaining([expect.stringMatching(/does not name schema dev/)]) });
  });

  it("replaces a view in place only when its columns allow it", () => {
    const c = compare(
      { views: [view("grown", " SELECT 1 AS a, 2 AS b", "a integer\nb integer"), view("moved", " SELECT 2 AS b, 1 AS a", "b integer\na integer"), view("mat", " SELECT 2 AS n", "n integer", "m"), view("fresh", " SELECT 1 AS a", "a integer"), view("kept", " SELECT 1 AS a", "a integer")] },
      { views: [view("grown", " SELECT 1 AS a", "a integer"), view("moved", " SELECT 1 AS a, 2 AS b", "a integer\nb integer"), view("mat", " SELECT 1 AS n", "n integer", "m"), view("gone", " SELECT 1 AS a", "a integer"), view("kept", " SELECT 1 AS a", "a integer")] },
    );
    expect(c.identical.view).toEqual(["kept"]);
    expect(sqlOf(c, "view:grown")).toEqual([`CREATE OR REPLACE VIEW "app"."grown" AS\nSELECT 1 AS a, 2 AS b`]);
    expect(find(c, "view:grown")!.destructive).toBe(false);
    expect(sqlOf(c, "view:moved")).toEqual([`DROP VIEW "app"."moved"`, `CREATE VIEW "app"."moved" AS\nSELECT 2 AS b, 1 AS a`]);
    expect(sqlOf(c, "view:mat")).toEqual([`DROP MATERIALIZED VIEW "app"."mat"`, `CREATE MATERIALIZED VIEW "app"."mat" AS\nSELECT 2 AS n`]);
    expect(find(c, "view:mat")!.notes.join(" ")).toMatch(/dropped with its indexes/);
    expect(sqlOf(c, "view:fresh")).toEqual([`CREATE VIEW "app"."fresh" AS\nSELECT 1 AS a`]);
    expect(sqlOf(c, "view:gone")).toEqual([`DROP VIEW "app"."gone"`]);
    expect(allChanges(c).filter((x) => x.destructive).map((x) => x.id)).toEqual(["view:gone", "view:mat", "view:moved"]);
  });

  it("creates a view after the views it reads, and drops it before them", () => {
    const chain = [view("a_top", " SELECT x FROM m_mid", "x integer"), view("m_mid", " SELECT x FROM z_base", "x integer"), view("z_base", " SELECT 1 AS x", "x integer")];
    expect(all(compare({ views: chain }, {})).map((s) => s.sql.split(" ")[2])).toEqual([`"app"."z_base"`, `"app"."m_mid"`, `"app"."a_top"`]);
    expect(all(compare({}, { views: chain })).map((s) => s.sql.split(" ")[2])).toEqual([`"app"."a_top"`, `"app"."m_mid"`, `"app"."z_base"`]);
  });

  it("creates, changes and drops sequences", () => {
    const c = compare({ sequences: [seq("fresh", { seq_type: "integer", start_v: "100", step_v: "5", max_v: "5000", cycles: "true" }), seq("diff", { step_v: "2" }), seq("kept")] }, { sequences: [seq("diff", { owned_rel: "t", owned_col: "id" }), seq("gone"), seq("kept")] });
    expect(c.identical.sequence).toEqual(["kept"]);
    expect(sqlOf(c, "sequence:fresh")).toEqual([`CREATE SEQUENCE "app"."fresh" AS integer INCREMENT BY 5 NO MINVALUE MAXVALUE 5000 START WITH 100 CACHE 1 CYCLE`]);
    expect(sqlOf(c, "sequence:diff")).toEqual([`ALTER SEQUENCE "app"."diff" AS bigint INCREMENT BY 2 NO MINVALUE NO MAXVALUE START WITH 1 CACHE 1 NO CYCLE`, `ALTER SEQUENCE "app"."diff" OWNED BY NONE`]);
    expect(find(c, "sequence:gone")).toMatchObject({ destructive: true, stmts: [{ sql: `DROP SEQUENCE "app"."gone"` }] });
    const bad = compare({ sequences: [seq("s", { step_v: "1; DROP TABLE x" })] }, {});
    expect(allChanges(bad)[0].stmts).toEqual([]);
  });

  it("replaces a routine in place unless what it returns changed", () => {
    const def = (body: string, ret = "integer", kind = "FUNCTION") => `CREATE OR REPLACE ${kind} app.f(x integer)\n${kind === "FUNCTION" ? ` RETURNS ${ret}\n` : ""} LANGUAGE sql\nAS $function$ ${body} $function$`;
    const body = compare({ routines: [fn("f", "x integer", "integer", def("select 1; select 2"))] }, { routines: [fn("f", "x integer", "integer", def("select 3"))] });
    expect(body.objects[0]).toMatchObject({ status: "different", kind: "function", name: "f(x integer)" });
    expect(sqlOf(body, "routine:f(x integer)")).toEqual([def("select 1; select 2")]);
    expect(find(body, "routine:f(x integer)")!.destructive).toBe(false);
    const ret = compare({ routines: [fn("f", "x integer", "bigint", def("select 1", "bigint"))] }, { routines: [fn("f", "x integer", "integer", def("select 1"))] });
    expect(sqlOf(ret, "routine:f(x integer)")).toEqual([`DROP FUNCTION "app"."f"(x integer)`, def("select 1", "bigint")]);
    expect(find(ret, "routine:f(x integer)")!.destructive).toBe(true);
    const gone = compare({}, { routines: [fn("p", `INOUT "we ird" integer`, null, def("select 1", "", "PROCEDURE"), "p")] });
    expect(find(gone, `routine:p(INOUT "we ird" integer)`)).toMatchObject({ destructive: true, stmts: [{ sql: `DROP PROCEDURE "app"."p"(INOUT "we ird" integer)` }] });
    // Overloads are separate objects.
    expect(compare({ routines: [fn("f", "x integer", "integer", def("select 1")), fn("f", "x text", "integer", def("select 1").replace("x integer", "x text"))] }, { routines: [fn("f", "x integer", "integer", def("select 1"))] }).objects.map((o) => o.name)).toEqual(["f(x text)"]);
    // A BEGIN ATOMIC body has statement separators of its own: the app would split it, so it is refused.
    const atomic = compare({ routines: [fn("a", "", "integer", "CREATE OR REPLACE FUNCTION app.a()\n RETURNS integer\n LANGUAGE sql\nBEGIN ATOMIC\n SELECT 1;\nEND")] }, {});
    expect(allChanges(atomic)[0]).toMatchObject({ stmts: [], notes: [expect.stringMatching(/more than one statement/)] });
    // An argument list that is not one is refused too.
    const args = compare({}, { routines: [fn("f", "x integer); DROP TABLE t; --", "integer", def("select 1"))] });
    expect(allChanges(args)[0].stmts).toEqual([]);
  });

  it("adds enum values where PostgreSQL can, in an order that works, and commits them first", () => {
    const c = compare({ enums: [...en("mood", "awful", "sad", "ok", "fine", "happy"), ...en("fixed", "a", "b"), ...en("kept", "x")] }, { enums: [...en("mood", "sad", "happy"), ...en("fixed", "b", "a"), ...en("kept", "x"), ...en("gone", "y")] });
    expect(c.identical.enum).toEqual(["kept"]);
    expect(sqlOf(c, "enum:mood")).toEqual([`ALTER TYPE "app"."mood" ADD VALUE 'awful' BEFORE 'sad'`, `ALTER TYPE "app"."mood" ADD VALUE 'ok' AFTER 'sad'`, `ALTER TYPE "app"."mood" ADD VALUE 'fine' AFTER 'ok'`]);
    expect(find(c, "enum:fixed")).toMatchObject({ stmts: [], notes: [expect.stringMatching(/cannot remove or reorder/)] });
    expect(find(c, "enum:gone")).toMatchObject({ destructive: true, stmts: [{ sql: `DROP TYPE "app"."gone"` }] });
    const { first, rest } = splitScript(all(c));
    expect(first.map((s) => s.sql)).toEqual(sqlOf(c, "enum:mood"));
    expect(rest.map((s) => s.sql)).toEqual([`DROP TYPE "app"."gone"`]);
    const text = scriptText(all(c), "Bring prod\nin line");
    expect(text.indexOf("ADD VALUE 'fine'")).toBeLessThan(text.indexOf("BEGIN;"));
    expect(text.indexOf("BEGIN;")).toBeLessThan(text.indexOf(`DROP TYPE "app"."gone";`));
    expect(text).toContain("-- DESTRUCTIVE. enum type gone: Drop the type");
    expect(text.startsWith("-- Bring prod in line\n")).toBe(true);
    expect(text.trimEnd().endsWith("COMMIT;")).toBe(true);
  });
});
