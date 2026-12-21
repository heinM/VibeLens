// Quick filter over loaded rows: what matches, what never does (masked data), and that it is fast enough.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Cell, ColumnMeta, MaskedCell, TruncatedCell } from "../../../ipc/types";
import { MASKED_PLACEHOLDER } from "../cellFormat";
import { cellMatches, filterRowIndexes, parseFilter, scanRows, searchText } from "../resultFilter";
import { ResultFilterBox } from "../ResultFilterBox";

const col = (name: string, typeName = "text"): ColumnMeta => ({ name, typeName, typeOid: 0 });
const columns = [col("id", "int4"), col("Name"), col("email"), col("note")];
const email: MaskedCell = { $masked: { kind: "email", hint: "…@example.com" } };

const rows: Cell[][] = [
  [1, "Ada Lovelace", email, null],
  [2, "Grace Hopper", email, "met ADA at 12:30"],
  [3, "Alan Turing", "alan@example.com", { tags: ["x"], contact: email }],
  [10, "Linus", null, "http://example.org"],
];
const run = (text: string) => {
  const f = parseFilter(text, columns);
  return f ? filterRowIndexes(rows, f) : null;
};

describe("parseFilter", () => {
  it("is no filter when empty or blank", () => {
    expect(parseFilter("", columns)).toBeNull();
    expect(parseFilter("   ", columns)).toBeNull();
  });
  it("lower-cases and trims plain text", () => {
    expect(parseFilter("  AdA ", columns)).toEqual({ needle: "ada", cols: null });
  });
  it("reads column:text when the prefix is a column name, in any case", () => {
    expect(parseFilter("name: Ada", columns)).toEqual({ needle: "ada", cols: [1] });
    expect(parseFilter("NAME:ada", columns)).toEqual({ needle: "ada", cols: [1] });
  });
  it("keeps a colon that does not follow a column name as text", () => {
    expect(parseFilter("12:30", columns)).toEqual({ needle: "12:30", cols: null });
    expect(parseFilter("http://example.org", columns)).toEqual({ needle: "http://example.org", cols: null });
    expect(parseFilter(":x", columns)).toEqual({ needle: ":x", cols: null });
  });
  it("is no filter while only the column has been typed", () => {
    expect(parseFilter("name:", columns)).toBeNull();
    expect(parseFilter("name:  ", columns)).toBeNull();
  });
  it("looks in every column that shares the name", () => {
    expect(parseFilter("a:1", [col("a"), col("b"), col("A")])).toEqual({ needle: "1", cols: [0, 2] });
  });
});

describe("matching", () => {
  it("matches any cell, case-insensitively", () => {
    expect(run("ada")).toEqual([0, 1]);
    expect(run("HOPPER")).toEqual([1]);
  });
  it("matches numbers, booleans and NULL by the text the grid shows", () => {
    expect(run("10")).toEqual([3]);
    expect(run("null")).toEqual([0, 3]);
    expect(cellMatches(true, "tru")).toBe(true);
    expect(cellMatches("12345678901234567890", "5678")).toBe(true);
  });
  it("restricts to one column", () => {
    expect(run("name:ada")).toEqual([0]);
    expect(run("id:1")).toEqual([0, 3]);
    expect(run("note:null")).toEqual([0]);
  });
  it("searches text past what a cell shows", () => {
    expect(cellMatches("a".repeat(5000) + "needle", "needle")).toBe(true);
  });
  it("searches inside JSON", () => {
    expect(run('"tags"')).toEqual([2]);
  });
  it("matches a cut value by its label and loaded start only", () => {
    const cut: TruncatedCell = { $truncated: { kind: "text", bytes: 5_000_000, preview: "start of it" } };
    expect(cellMatches(cut, "start of")).toBe(true);
  });
  it("returns everything-matching and nothing-matching results", () => {
    expect(run("zzz")).toEqual([]);
    expect(run("")).toBeNull();
  });
  it("scans a slice and appends", () => {
    const out = [99];
    scanRows(rows, 1, 3, { needle: "a", cols: null }, out);
    expect(out).toEqual([99, 1, 2]);
  });
});

describe("masked personal data", () => {
  it("has no searchable text", () => {
    expect(searchText(email)).toBeNull();
  });
  it("is not matched by its hint, its kind, the word masked or the placeholder", () => {
    for (const needle of ["example.com", "@example", "email", "masked", MASKED_PLACEHOLDER, "‹", "…", ""]) {
      expect(cellMatches(email, needle)).toBe(false);
    }
  });
  it("does not let a filter pick out masked rows", () => {
    // Rows 0 and 1 hold masked e-mails with the hint …@example.com. Only the unmasked text in row 2 matches.
    expect(run("example.com")).toEqual([2]);
    expect(run("email:example.com")).toEqual([2]);
    expect(run("email:masked")).toEqual([]);
    expect(run("masked")).toEqual([]);
  });
  it("leaves masked leaves out of JSON text", () => {
    const cell = { tags: ["x"], contact: email };
    expect(searchText(cell)).toBe('{"tags":["x"],"contact":""}');
    expect(cellMatches(cell, "example.com")).toBe(false);
    expect(cellMatches(cell, "email")).toBe(false);
    expect(cellMatches(cell, "tags")).toBe(true);
  });
});

describe("performance", () => {
  it("filters 100,000 x 10 well inside a second", () => {
    const big: Cell[][] = [];
    for (let r = 0; r < 100_000; r++) big.push([r, `customer ${r}`, String(r * 1000), null, true, 1.5 * r, `Row ${r} text`, "x", "y", { a: r }]);
    const started = performance.now();
    const hits = filterRowIndexes(big, { needle: "customer 99999", cols: null });
    const ms = performance.now() - started;
    expect(hits).toEqual([99_999]);
    expect(ms).toBeLessThan(1000);
  });
});

describe("ResultFilterBox", () => {
  const noop = () => {};
  it("is a labelled search box with no clear button while empty", () => {
    const html = renderToStaticMarkup(<ResultFilterBox value="" onChange={noop} onClear={noop} pending={false} />);
    expect(html).toContain('role="search"');
    expect(html).toContain('aria-label="Filter loaded rows"');
    expect(html).toContain('placeholder="Filter rows"');
    expect(html).not.toContain("Clear filter");
  });
  it("offers a clear button once there is text", () => {
    const html = renderToStaticMarkup(<ResultFilterBox value="ada" onChange={noop} onClear={noop} pending={false} />);
    expect(html).toContain('value="ada"');
    expect(html).toContain('aria-label="Clear filter"');
  });
  it("says the query is not run again and masked values are not matched", () => {
    const html = renderToStaticMarkup(<ResultFilterBox value="" onChange={noop} onClear={noop} pending />);
    expect(html).toContain("The query is not run again");
    expect(html).toContain("Masked values are never matched");
  });
});
