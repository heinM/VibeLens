// Masked personal data (`$masked` markers from Rust): how it is shown, copied and exported.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Cell, ColumnMeta, MaskedCell, ValkeyValue } from "../../../ipc/types";
import {
  cellKind,
  containsMasked,
  copyText,
  countMasked,
  displayText,
  findMasked,
  formatDelimited,
  formatTextTable,
  isMaskedCell,
  jsonPreview,
  MASKED_PLACEHOLDER,
  notingTruncated,
  rowsToObjects,
  withMaskedNote,
} from "../cellFormat";
import { toCsv, toJson, toSqlInserts } from "../exportFormats";
import { MaskedChip } from "../MaskedChip";
import { formatLastResult } from "../../agent/lastResult";
import { recreateArgv } from "../../valkey/keyCommands";
import { isMasking } from "../../connections/piiMasking";
import { cleanProfile, switchEngine } from "../../connections/draft";
import { newProfile } from "../../../lib/defaults";

const email: MaskedCell = { $masked: { kind: "email", hint: "…@example.com" } };
const card: MaskedCell = { $masked: { kind: "card number", hint: "•••• 1111" } };
const name: MaskedCell = { $masked: { kind: "name", hint: null } };

const cols: ColumnMeta[] = [
  { name: "id", typeName: "int4", typeOid: 23 },
  { name: "email", typeName: "text", typeOid: 25 },
  { name: "profile", typeName: "jsonb", typeOid: 3802 },
];
const rows: Cell[][] = [
  [1, email, { plan: "gold", contact: { phone: { $masked: { kind: "phone", hint: null } } } }],
  [2, "plain", null],
];

describe("masked cells", () => {
  it("are recognised only in their exact shape, also inside JSON", () => {
    expect(isMaskedCell(email)).toBe(true);
    expect(cellKind(email)).toBe("masked");
    for (const v of [null, "x", { $masked: true }, { $masked: { kind: "email" }, other: 1 }, [email]]) expect(isMaskedCell(v)).toBe(false);
    expect(findMasked(rows[0][2])).toEqual({ $masked: { kind: "phone", hint: null } });
    expect(containsMasked(rows[1])).toBe(false);
  });

  it("render as a chip with the kind and hint, never as data", () => {
    expect(displayText(email)).toBe("‹masked · email …@example.com›");
    expect(displayText(name)).toBe("‹masked · name›");
    const html = renderToStaticMarkup(<MaskedChip cell={card} />);
    expect(html).toContain("masked · card number");
    expect(html).toContain("•••• 1111");
    expect(html).toContain("Masked personal data");
    // A JSON preview shows nested markers as chip text, not as `$masked` objects.
    const preview = jsonPreview(rows[0][2] as object);
    expect(preview).toContain("‹masked · phone›");
    expect(preview).not.toContain("$masked");
  });

  it("copy and export as a fixed placeholder", () => {
    expect(copyText(email)).toBe(MASKED_PLACEHOLDER);
    expect(copyText(card)).toBe(MASKED_PLACEHOLDER);
    expect(copyText(rows[0][2])).toBe(`{"plan":"gold","contact":{"phone":"${MASKED_PLACEHOLDER}"}}`);
    expect(notingTruncated([email, "x"])).toEqual([MASKED_PLACEHOLDER, "x"]);

    const tsv = formatDelimited(cols, rows, { r0: 0, r1: 1, c0: 0, c1: 2 }, "\t", true);
    const csv = toCsv(cols, rows);
    const json = toJson(cols, rows);
    const text = formatTextTable(cols, rows, 10);
    for (const out of [tsv, csv, json, text]) {
      expect(out).toContain(MASKED_PLACEHOLDER);
      expect(out).not.toContain("$masked");
      expect(out).not.toContain("example.com");
    }
    expect(JSON.parse(json)[0].email).toBe(MASKED_PLACEHOLDER);
  });

  it("stop an SQL INSERT export, which cannot hold a placeholder", () => {
    expect(() => toSqlInserts(cols, rows, { name: "users" })).toThrow(/masked personal data/);
    expect(toSqlInserts(cols, [rows[1]], { name: "users" })).toContain("INSERT INTO");
  });

  it("are counted for the copy and export confirmations", () => {
    expect(countMasked(rows)).toBe(2);
    expect(countMasked(rows, { r0: 0, r1: 0, c0: 0, c1: 1 })).toBe(1);
    expect(withMaskedNote("Copied 2 rows", 0)).toBe("Copied 2 rows");
    expect(withMaskedNote("Copied 2 rows", 2)).toBe(`Copied 2 rows. 2 masked values are a placeholder (${MASKED_PLACEHOLDER}), not data`);
  });

  it("stay markers in the JSON view, which shows them as chips", () => {
    const objs = rowsToObjects(cols, rows, 10);
    expect(objs[0].email).toEqual(email);
  });

  it("reach the agent's last-result chip as words", () => {
    const md = formatLastResult({ columns: cols, rows, rowCount: 2, sql: "SELECT 1", profileId: "p", database: null, at: 0 });
    expect(md).toContain("[masked email]");
    expect(md).toContain(MASKED_PLACEHOLDER);
    expect(md).not.toContain("$masked");
  });

  it("are never recreated as Valkey commands", () => {
    const base: ValkeyValue = { key: "user:1", keyType: "hash", ttlMs: -1, size: 2, value: { plan: "gold", email }, truncated: false };
    expect(recreateArgv(base)).toEqual([]);
    expect(recreateArgv({ ...base, value: { plan: "gold" } })).toEqual([["HSET", "user:1", "plan", "gold"]]);
    expect(recreateArgv({ ...base, keyType: "string", value: email })).toEqual([]);
  });
});

describe("the masking setting", () => {
  it("is on for new profiles and for profiles saved before it existed", () => {
    expect(newProfile("postgres").piiMasking).toBe("mask");
    expect(isMasking(newProfile("valkey"))).toBe(true);
    const old = { ...newProfile("mysql") } as Partial<ReturnType<typeof newProfile>>;
    delete old.piiMasking;
    expect(isMasking(old as ReturnType<typeof newProfile>)).toBe(true);
    expect(isMasking({ piiMasking: "off" })).toBe(false);
    expect(isMasking(null)).toBe(false);
  });

  it("survives the form's clean-up and an engine switch", () => {
    const p = { ...newProfile("postgres"), name: " orders ", piiMasking: "off" as const };
    expect(cleanProfile(p).piiMasking).toBe("off");
    expect(switchEngine(p, "mysql").piiMasking).toBe("off");
    expect(cleanProfile(newProfile("redshift")).piiMasking).toBe("mask");
  });
});
