// The table editor never edits, filters on, writes or keys rows by masked personal data.
import { describe, expect, it } from "vitest";
import type { Cell, ColumnInfo, MaskedCell } from "../../../ipc/types";
import { editorModeFor } from "../CellEditors";
import { EMPTY_PENDING } from "../pendingChanges";
import { buildDelete, buildInsert, buildSelectPage, buildUpdate, cellToEditText, MASKED_REASON, sqlLiteral, uneditableReason, type TableTarget } from "../sqlGen";
import { composeRows, keyBlocked, keyBlockedBanner } from "../tableRows";

const masked: MaskedCell = { $masked: { kind: "email", hint: "…@example.com" } };
const target: TableTarget = {
  schema: "public",
  name: "users",
  columns: [
    { name: "email", dataType: "text" },
    { name: "id", dataType: "int4" },
    { name: "meta", dataType: "jsonb" },
  ],
};

const col = (name: string, dataType: string): ColumnInfo => ({ name, dataType, nullable: true, default: null, isPrimaryKey: false, ordinal: 1, comment: null });

describe("masked cells in the table editor", () => {
  it("cannot be edited or turned into editor text", () => {
    expect(uneditableReason(masked)).toBe(MASKED_REASON);
    expect(uneditableReason({ a: [masked] } as Cell)).toBe(MASKED_REASON);
    expect(uneditableReason("ana")).toBeNull();
    expect(editorModeFor(col("email", "text"), masked)).toEqual({ mode: "blocked", reason: MASKED_REASON });
    expect(editorModeFor(col("meta", "jsonb"), { contact: masked } as Cell)).toEqual({ mode: "blocked", reason: MASKED_REASON });
    expect(cellToEditText(masked)).toBe("");
    expect(cellToEditText({ contact: masked } as Cell)).toBe("");
  });

  it("are never written into SQL: no literal, UPDATE, INSERT, DELETE or WHERE", () => {
    expect(() => sqlLiteral(masked, "text")).toThrow(/masked personal data/);
    expect(() => buildUpdate(target, { id: 1 }, { email: masked })).toThrow(/Column email: This value is masked/);
    expect(() => buildUpdate(target, { email: masked }, { id: 2 })).toThrow(/masked personal data/);
    expect(() => buildInsert(target, { email: masked })).toThrow(/masked personal data/);
    expect(() => buildInsert(target, { meta: { contact: masked } as Cell })).toThrow(/masked personal data/);
    expect(() => buildDelete(target, { email: masked })).toThrow(/masked personal data/);
    // A paging position (keyset) built from a masked key is refused too.
    expect(() =>
      buildSelectPage({ schema: "public", table: "users", columns: ["email"], orderBy: [{ column: "email", dir: "asc" }], limit: 10, after: { keys: [{ column: "email", dataType: "text", dir: "asc" }], values: [masked] } }),
    ).toThrow(/masked personal data/);
  });

  it("make a row whose primary key is masked read-only", () => {
    const loaded: Cell[][] = [
      [masked, 1, null],
      ["plain@example.test", 2, null],
    ];
    const r = composeRows(["email", "id", "meta"], ["email"], loaded, EMPTY_PENDING);
    expect(r.meta[0]).toMatchObject({ kind: "row", key: null, pk: null });
    expect(r.meta[1]).toMatchObject({ kind: "row", pk: { email: "plain@example.test" } });
    expect((r.meta[1] as { key: string | null }).key).not.toBeNull();
    expect(keyBlocked(masked)).toBe(true);
    expect(keyBlocked("x")).toBe(false);
    expect(keyBlockedBanner(1)).toMatch(/^1 row on this page is read-only: the primary key is masked personal data/);
    // A masked value outside the key does not block the row.
    const other = composeRows(["email", "id", "meta"], ["id"], [[masked, 1, null]], EMPTY_PENDING);
    expect((other.meta[0] as { key: string | null }).key).not.toBeNull();
  });
});
