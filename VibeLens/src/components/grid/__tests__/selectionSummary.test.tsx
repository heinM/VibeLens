// Sum / average / min / max / distinct of selected cells: exact for big integers and decimals, honest about floats.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Cell, ColumnMeta, MaskedCell, TruncatedCell } from "../../../ipc/types";
import type { CellRange } from "../cellFormat";
import { formatDecimal, parseDecimal, summariseSelection, summaryParts, SUMMARY_CELL_LIMIT } from "../selectionSummary";
import { SelectionSummaryBar } from "../SelectionSummaryBar";

const col = (name: string, typeName: string): ColumnMeta => ({ name, typeName, typeOid: 0 });
const email: MaskedCell = { $masked: { kind: "email", hint: "…@example.com" } };
const card: MaskedCell = { $masked: { kind: "card number", hint: "•••• 1111" } };

/** One column of the given type, every row selected. */
function column(typeName: string, values: Cell[]) {
  return summariseSelection([col("v", typeName)], values.map((v) => [v]), { r0: 0, r1: values.length - 1, c0: 0, c1: 0 });
}

describe("parseDecimal / formatDecimal", () => {
  it("round-trips the shapes numeric strings take", () => {
    expect(formatDecimal(parseDecimal("12")!)).toBe("12");
    expect(formatDecimal(parseDecimal("-0.50")!)).toBe("-0.50");
    expect(formatDecimal(parseDecimal(".5")!)).toBe("0.5");
    expect(formatDecimal(parseDecimal("5.")!)).toBe("5");
    expect(formatDecimal(parseDecimal("+7")!)).toBe("7");
    expect(formatDecimal(parseDecimal("1e3")!)).toBe("1,000");
    expect(formatDecimal(parseDecimal("1.5e-3")!)).toBe("0.0015");
    expect(formatDecimal(parseDecimal("1234567.891")!)).toBe("1,234,567.891");
  });
  it("refuses what is not a plain number", () => {
    expect(parseDecimal("NaN")).toBeNull();
    expect(parseDecimal("$1,234.50")).toBeNull();
    expect(parseDecimal("")).toBeNull();
    expect(parseDecimal("1e99999")).toBeNull();
  });
});

describe("summariseSelection: exact arithmetic", () => {
  it("adds int8 strings past 2^53 exactly", () => {
    const s = column("int8", ["9007199254740993", "1"]);
    expect(s.sum).toBe("9,007,199,254,740,994");
    expect(s.approximate).toBe(false);
    expect(s.min).toBe("1");
    expect(s.max).toBe("9,007,199,254,740,993");
    expect(s.average).toBe("4,503,599,627,370,497");
    expect(s.averageRounded).toBe(false);
  });
  it("tells apart big integers a float cannot", () => {
    const s = column("int8", ["9007199254740993", "9007199254740992"]);
    expect(s.min).toBe("9,007,199,254,740,992");
    expect(s.max).toBe("9,007,199,254,740,993");
  });
  it("adds decimals without binary error", () => {
    const s = column("numeric", ["0.1", "0.2"]);
    expect(s.sum).toBe("0.3");
    expect(s.average).toBe("0.15");
    expect(s.approximate).toBe(false);
  });
  it("keeps the widest scale and handles negatives and mixed scales", () => {
    const s = column("numeric", ["12.50", "-2.5", "0.001", "1e2"]);
    expect(s.sum).toBe("110.001");
    expect(s.min).toBe("-2.5");
    expect(s.max).toBe("100");
    expect(s.numeric).toBe(4);
  });
  it("adds long decimals exactly", () => {
    const s = column("numeric", ["123456789012345678901234567890.123456789", "0.000000001"]);
    expect(s.sum).toBe("123,456,789,012,345,678,901,234,567,890.123456790");
  });
  it("stays exact when many small integers pass 2^53 together", () => {
    const values: Cell[] = Array.from({ length: 20 }, () => 2 ** 50);
    values.push(1);
    expect(column("int4", values).sum).toBe(formatDecimal({ v: 20n * 2n ** 50n + 1n, scale: 0 }));
  });
  it("rounds an average that does not divide evenly, and says so", () => {
    const s = column("int4", [1, 1, 2]);
    expect(s.sum).toBe("4");
    expect(s.average).toBe("1.333333");
    expect(s.averageRounded).toBe(true);
    expect(summaryParts(s).find((p) => p.label === "avg")?.value).toBe("≈ 1.333333");
    const neg = column("int4", [-1, -1, -3]);
    expect(neg.average).toBe("-1.666667");
  });
});

describe("summariseSelection: floats are approximate", () => {
  it("labels a sum that includes binary floats", () => {
    const s = column("float8", [0.1, 0.2]);
    expect(s.approximate).toBe(true);
    expect(s.sum).toBe("0.3");
    const parts = summaryParts(s);
    expect(parts.find((p) => p.label === "sum")?.value).toBe("≈ 0.3");
    expect(parts.find((p) => p.label === "avg")?.value).toBe("≈ 0.15");
    expect(parts.find((p) => p.label === "sum")?.title).toContain("Approximate");
  });
  it("treats an integer past 2^53 that arrived as a number as approximate", () => {
    expect(column("float8", [2 ** 60, 1]).approximate).toBe(true);
  });
  it("mixes exact strings and floats, approximately", () => {
    const s = summariseSelection(
      [col("a", "numeric"), col("b", "float8")],
      [["10.25", 0.5]],
      { r0: 0, r1: 0, c0: 0, c1: 1 },
    );
    expect(s.sum).toBe("10.75");
    expect(s.approximate).toBe(true);
  });
});

describe("summariseSelection: what is and is not a number", () => {
  it("does not add numeric-looking text in a text column", () => {
    const s = column("text", ["90210", "10001"]);
    expect(s.numeric).toBe(0);
    expect(s.sum).toBeNull();
    expect(s.distinct).toBe(2);
    expect(summaryParts(s).map((p) => p.label)).toEqual(["cells", "distinct"]);
  });
  it("leaves out strings that are not plain numbers (money, NaN)", () => {
    const s = column("money", ["$1,234.50", "$2.00"]);
    expect(s.numeric).toBe(0);
    expect(column("numeric", ["NaN", "1"]).sum).toBe("1");
  });
  it("counts NULLs separately and keeps them out of every figure", () => {
    const s = column("int4", [5, null, 7, null]);
    expect(s).toMatchObject({ cells: 4, nulls: 2, numeric: 2, sum: "12", average: "6", min: "5", max: "7", distinct: 2 });
  });
  it("counts distinct values among non-NULL cells", () => {
    expect(column("text", ["a", "b", "a", null, "A"]).distinct).toBe(3);
  });
  it("tells apart binary values of the same length", () => {
    expect(column("bytea", [{ $bytes: "AAEC", len: 3 }, { $bytes: "AAED", len: 3 }, { $bytes: "AAEC", len: 3 }]).distinct).toBe(2);
  });
  it("skips cut values", () => {
    const cut: TruncatedCell = { $truncated: { kind: "text", bytes: 5_000_000, preview: "123" } };
    const s = column("numeric", [cut, "1"]);
    expect(s).toMatchObject({ cells: 2, numeric: 1, sum: "1", distinct: 1 });
  });
  it("clamps a range that runs past the loaded rows", () => {
    const s = summariseSelection([col("v", "int4")], [[1], [2]], { r0: 0, r1: 10, c0: 0, c1: 5 });
    expect(s).toMatchObject({ cells: 2, sum: "3" });
  });
});

describe("summariseSelection: masked personal data", () => {
  it("is counted on its own and is in no sum, min, max or distinct count", () => {
    const s = column("numeric", ["10", card, card, "5"]);
    expect(s).toMatchObject({ cells: 4, masked: 2, numeric: 2, sum: "15", min: "5", max: "10", distinct: 2 });
  });
  it("does not count two masked cells as the same or as different values", () => {
    expect(column("text", [email, email, card]).distinct).toBe(0);
  });
  it("treats JSON holding a masked leaf as masked", () => {
    const s = column("jsonb", [{ contact: email }, { a: 1 }]);
    expect(s).toMatchObject({ masked: 1, distinct: 1 });
  });
  it("never puts the hint or kind in the figures shown", () => {
    const text = JSON.stringify(summaryParts(column("text", [email, card, "x"])));
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("1111");
    expect(text).not.toContain("email");
  });
});

describe("large selections", () => {
  it("gives only the count above the limit", () => {
    const rows: Cell[][] = Array.from({ length: SUMMARY_CELL_LIMIT / 10 + 1 }, (_, r) => Array.from({ length: 10 }, () => r));
    const range: CellRange = { r0: 0, r1: rows.length - 1, c0: 0, c1: 9 };
    const s = summariseSelection(Array.from({ length: 10 }, (_, i) => col(`c${i}`, "int4")), rows, range);
    expect(s.tooLarge).toBe(true);
    expect(s.sum).toBeNull();
    expect(summaryParts(s).map((p) => p.label)).toEqual(["cells", "summary"]);
  });
  it("summarises a selection at the limit quickly", () => {
    const rows: Cell[][] = Array.from({ length: SUMMARY_CELL_LIMIT / 5 }, (_, r) => [r, String(r), `${r}.25`, null, "t"]);
    const cols = [col("a", "int4"), col("b", "int8"), col("c", "numeric"), col("d", "text"), col("e", "text")];
    const started = performance.now();
    const s = summariseSelection(cols, rows, { r0: 0, r1: rows.length - 1, c0: 0, c1: 4 });
    const ms = performance.now() - started;
    expect(ms).toBeLessThan(2000);
    expect(s.tooLarge).toBe(false);
    expect(s.numeric).toBe(rows.length * 3);
  });
});

describe("SelectionSummaryBar", () => {
  it("shows the figures with their labels", () => {
    const html = renderToStaticMarkup(<SelectionSummaryBar summary={column("int4", [1, 2, null, 3])} />);
    expect(html).toContain('role="status"');
    for (const label of ["cells", "numbers", "sum", "avg", "min", "max", "distinct", "NULL"]) expect(html).toContain(`${label} <span`);
    expect(html).not.toContain("masked <span");
  });
  it("is not shown for a single cell", () => {
    expect(renderToStaticMarkup(<SelectionSummaryBar summary={column("int4", [1])} />)).toBe("");
  });
  it("says how many masked cells were left out", () => {
    const html = renderToStaticMarkup(<SelectionSummaryBar summary={column("text", [email, "a"])} />);
    expect(html).toContain("masked <span");
    expect(html).not.toContain("example.com");
  });
});
