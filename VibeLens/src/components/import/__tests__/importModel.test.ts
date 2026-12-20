import { describe, expect, it } from "vitest";
import type { ColumnInfo, ImportSourceColumn } from "../../../ipc/types";
import { clampBatch, cleanIdent, identProblem, loadSummary, mapToTable, mappingProblem, newTableColumns, newTableProblem, planForExistingTable, planForNewTable, suggestTableName } from "../importModel";

const src = (name: string, pgType = "text"): ImportSourceColumn => ({ name, pgType, nulls: 0 });
const col = (name: string, over: Partial<ColumnInfo> = {}): ColumnInfo => ({ name, dataType: "text", nullable: true, default: null, isPrimaryKey: false, ordinal: 0, comment: null, ...over });

describe("names for a new table", () => {
  it("turns a file name into a plain identifier", () => {
    expect(suggestTableName("Order Items (2024).csv")).toBe("order_items_2024");
    expect(suggestTableName("2024-export.parquet")).toBe("_2024_export");
    expect(suggestTableName("Zoë.csv")).toBe("zoe");
    expect(suggestTableName("日本.csv")).toBe("imported");
    expect(cleanIdent("x".repeat(100), "c").length).toBe(63);
  });

  it("gives every column a unique name and keeps the inferred type", () => {
    const cols = newTableColumns([src("Id", "bigint"), src("id"), src(""), src("First Name")]);
    expect(cols.map((c) => c.name)).toEqual(["id", "id_2", "column_3", "first_name"]);
    expect(cols[0]).toEqual({ source: 0, name: "id", pgType: "bigint", skip: false });
  });

  it("says what is wrong with an edited table", () => {
    const cols = newTableColumns([src("a"), src("b")]);
    expect(newTableProblem("public", "t", cols)).toBeNull();
    expect(newTableProblem("public", "", cols)).toMatch(/table needs a name/);
    expect(newTableProblem("", "t", cols)).toMatch(/schema needs a name/);
    expect(newTableProblem("public", "t", [{ ...cols[0] }, { ...cols[1], name: "a" }])).toMatch(/Two columns are named a/);
    expect(newTableProblem("public", "t", cols.map((c) => ({ ...c, skip: true })))).toMatch(/at least one/);
    // A skipped column may keep any name.
    expect(newTableProblem("public", "t", [{ ...cols[0] }, { ...cols[1], name: "", skip: true }])).toBeNull();
    expect(identProblem("é".repeat(32), "column")).toMatch(/longer than 63 bytes/);
    expect(identProblem(" a", "column")).toMatch(/space/);
  });
});

describe("mapping a file to an existing table", () => {
  const table = [col("id", { nullable: false }), col("Name"), col("name"), col("created_at", { nullable: false, default: "now()" }), col("code", { nullable: false })];

  it("matches exactly first, then by case when only one column fits", () => {
    const m = mapToTable([src("ID", "bigint"), src("name"), src("NAME"), src("extra"), src("id")], table);
    expect(m.matched.map((x) => [x.fileName, x.target, x.byCase])).toEqual([
      ["name", "name", false],
      ["NAME", "Name", true],
      ["id", "id", false],
    ]);
    // "ID" lost to the exact "id"; "extra" has no column.
    expect(m.unmatchedFile).toEqual(["ID", "extra"]);
    expect(m.unfilled).toEqual([
      { name: "created_at", dataType: "text", required: false },
      { name: "code", dataType: "text", required: true },
    ]);
    expect(mappingProblem(m)).toMatch(/needs a value for code/);
  });

  it("loads a repeated file column once", () => {
    const m = mapToTable([src("id"), src("id")], [col("id")]);
    expect(m.matched.map((x) => x.source)).toEqual([0]);
    expect(m.unmatchedFile).toEqual(["id"]);
    expect(mappingProblem(m)).toBeNull();
  });

  it("refuses a file with no column in common", () => {
    expect(mappingProblem(mapToTable([src("x")], [col("y")]))).toMatch(/nothing to load/);
  });
});

describe("the plan", () => {
  it("creates only the kept columns and loads them by file position", () => {
    const cols = newTableColumns([src("a", "bigint"), src("b"), src("c", "date")]);
    cols[1].skip = true;
    expect(planForNewTable("public", "t", cols, 5000)).toEqual({
      schema: "public",
      table: "t",
      create: [
        { name: "a", pgType: "bigint" },
        { name: "c", pgType: "date" },
      ],
      columns: [
        { source: 0, target: "a" },
        { source: 2, target: "c" },
      ],
      batchRows: 5000,
    });
  });

  it("loads into an existing table without creating anything", () => {
    const plan = planForExistingTable("s", "t", mapToTable([src("x"), src("id")], [col("id")]), 100);
    expect(plan).toEqual({ schema: "s", table: "t", create: null, columns: [{ source: 1, target: "id" }], batchRows: 100 });
    expect(loadSummary({ rows: 1 }, plan, String)).toBe("1 row, 1 column, into s.t; 100 rows per batch, all in one transaction.");
    expect(loadSummary({ rows: 20 }, { ...plan, create: [] }, String)).toContain("20 rows, 1 column, into s.t (new table)");
  });

  it("keeps the batch size within bounds", () => {
    expect(clampBatch("")).toBe(5000);
    expect(clampBatch("1")).toBe(100);
    expect(clampBatch("999999")).toBe(50000);
    expect(clampBatch("2500")).toBe(2500);
  });
});
