// Pure logic of the CSV / Parquet import dialog: names for a new table, the mapping of file columns
// to an existing table, and the plan sent to Rust. No React, no IPC. Rust validates the plan again
// and builds the SQL (`pg_import_sql`); nothing here writes SQL.
import type { ColumnInfo, ImportInspection, ImportPlan, ImportSourceColumn } from "../../ipc/types";

/** PostgreSQL cuts longer identifiers silently; the dialog refuses them instead. */
export const MAX_IDENT_BYTES = 63;
export const DEFAULT_BATCH_ROWS = 5000;

/** Types a new table's column can be given (Rust accepts exactly these, plus sized numeric / varchar). */
export const NEW_COLUMN_TYPES = ["text", "boolean", "smallint", "integer", "bigint", "numeric", "real", "double precision", "date", "timestamp", "timestamptz", "bytea", "uuid", "jsonb"] as const;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** `Order Items (2024).csv` → `order_items_2024`: a name that needs no quoting. */
export function cleanIdent(raw: string, fallback: string): string {
  let s = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!s) s = fallback;
  if (/^[0-9]/.test(s)) s = `_${s}`;
  return s.slice(0, MAX_IDENT_BYTES);
}

export function suggestTableName(fileName: string): string {
  return cleanIdent(fileName.replace(/\.[^.]+$/, ""), "imported");
}

export interface NewColumn {
  /** Index of the column in the file. */
  source: number;
  name: string;
  pgType: string;
  /** Left out of the new table. */
  skip: boolean;
}

/** One column per file column, with cleaned, unique names and the inferred types. */
export function newTableColumns(columns: readonly ImportSourceColumn[]): NewColumn[] {
  const seen = new Set<string>();
  return columns.map((c, source) => {
    const base = cleanIdent(c.name, `column_${source + 1}`);
    let name = base;
    for (let n = 2; seen.has(name); n++) name = `${base.slice(0, MAX_IDENT_BYTES - 1 - String(n).length)}_${n}`;
    seen.add(name);
    return { source, name, pgType: c.pgType, skip: false };
  });
}

/** Why a name cannot be used, or null. */
export function identProblem(name: string, what: string): string | null {
  if (name.trim() === "") return `The ${what} needs a name.`;
  if (name !== name.trim()) return `The ${what} name starts or ends with a space.`;
  if (name.includes("\0")) return `The ${what} name holds a NUL character.`;
  if (byteLength(name) > MAX_IDENT_BYTES) return `The ${what} name ${name} is longer than ${MAX_IDENT_BYTES} bytes, PostgreSQL's limit.`;
  return null;
}

/** Why the new table cannot be created as edited, or null. */
export function newTableProblem(schema: string, table: string, columns: readonly NewColumn[]): string | null {
  const kept = columns.filter((c) => !c.skip);
  const problem = identProblem(schema, "schema") ?? identProblem(table, "table");
  if (problem) return problem;
  if (kept.length === 0) return "Keep at least one column.";
  const seen = new Set<string>();
  for (const c of kept) {
    const p = identProblem(c.name, "column");
    if (p) return p;
    if (seen.has(c.name)) return `Two columns are named ${c.name}.`;
    seen.add(c.name);
  }
  return null;
}

export interface ColumnMatch {
  source: number;
  fileName: string;
  fileType: string;
  target: string;
  targetType: string;
  /** Matched only after ignoring upper and lower case. */
  byCase: boolean;
}

export interface TableMapping {
  matched: ColumnMatch[];
  /** File columns no table column is named like: not loaded. */
  unmatchedFile: string[];
  /** Table columns the file has nothing for: they get their default, or NULL. */
  unfilled: { name: string; dataType: string; required: boolean }[];
}

/**
 * Maps file columns to table columns by name: an exact match first, then one that differs only in
 * case when exactly one table column fits. Each table column is used once.
 */
export function mapToTable(file: readonly ImportSourceColumn[], table: readonly ColumnInfo[]): TableMapping {
  const exact = new Map(table.map((c) => [c.name, c]));
  const folded = new Map<string, ColumnInfo[]>();
  for (const c of table) folded.set(c.name.toLowerCase(), [...(folded.get(c.name.toLowerCase()) ?? []), c]);
  const used = new Set<string>();
  const matched: ColumnMatch[] = [];
  const unmatchedFile: string[] = [];
  // Exact names claim their column before any case-insensitive match can.
  const picks = file.map((f) => exact.get(f.name) ?? null);
  for (const p of picks) if (p) used.add(p.name);
  file.forEach((f, source) => {
    let target = picks[source];
    let byCase = false;
    if (!target) {
      const candidates = (folded.get(f.name.toLowerCase()) ?? []).filter((c) => !used.has(c.name));
      if (candidates.length === 1) {
        target = candidates[0];
        used.add(target.name);
        byCase = true;
      }
    } else if (matched.some((m) => m.target === target!.name)) {
      // The file names the same column twice: only the first is loaded.
      target = null;
    }
    if (target) matched.push({ source, fileName: f.name, fileType: f.pgType, target: target.name, targetType: target.dataType, byCase });
    else unmatchedFile.push(f.name);
  });
  const unfilled = table
    .filter((c) => !used.has(c.name))
    .map((c) => ({ name: c.name, dataType: c.dataType, required: !c.nullable && c.default === null }));
  return { matched, unmatchedFile, unfilled };
}

/** Why the mapping cannot be loaded, or null. */
export function mappingProblem(m: TableMapping): string | null {
  if (m.matched.length === 0) return "No column of the file has the name of a table column, so there is nothing to load.";
  const required = m.unfilled.filter((c) => c.required).map((c) => c.name);
  if (required.length > 0)
    return `The table needs a value for ${required.join(", ")} (NOT NULL, no default), and the file has no column with ${required.length === 1 ? "that name" : "those names"}.`;
  return null;
}

export function clampBatch(raw: string): number {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.max(100, Math.min(50_000, n)) : DEFAULT_BATCH_ROWS;
}

export function planForNewTable(schema: string, table: string, columns: readonly NewColumn[], batchRows: number): ImportPlan {
  const kept = columns.filter((c) => !c.skip);
  return {
    schema,
    table,
    create: kept.map((c) => ({ name: c.name, pgType: c.pgType })),
    columns: kept.map((c) => ({ source: c.source, target: c.name })),
    batchRows,
  };
}

export function planForExistingTable(schema: string, table: string, mapping: TableMapping, batchRows: number): ImportPlan {
  return { schema, table, create: null, columns: mapping.matched.map((m) => ({ source: m.source, target: m.target })), batchRows };
}

/** "12,480 rows into public.orders (new table), 5,000 rows per batch, in one transaction". */
export function loadSummary(inspection: Pick<ImportInspection, "rows">, plan: ImportPlan, formatCount: (n: number) => string): string {
  const rows = `${formatCount(inspection.rows)} ${inspection.rows === 1 ? "row" : "rows"}`;
  const cols = `${plan.columns.length} ${plan.columns.length === 1 ? "column" : "columns"}`;
  return `${rows}, ${cols}, into ${plan.schema}.${plan.table}${plan.create ? " (new table)" : ""}; ${formatCount(plan.batchRows ?? DEFAULT_BATCH_ROWS)} rows per batch, all in one transaction.`;
}
