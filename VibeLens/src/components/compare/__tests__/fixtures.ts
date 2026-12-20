// Catalog rows as the reads of pgSchemaCompare return them, for the tests.
import type { Cell } from "../../../ipc/types";
import type { ReadResult, ReadResults } from "../../access/accessModel";
import { READ_KEYS, parseSnapshot, type ReadKey, type Snapshot } from "../pgSchemaCompare";

export type Row = Record<string, Cell>;
export type Rows = Partial<Record<ReadKey, Row[]>>;

export const read = (rows: Row[]): ReadResult => ({ ok: true, columns: rows.length > 0 ? Object.keys(rows[0]) : [], rows: rows.map((r) => Object.values(r)) });
/** Every read of a schema; unless given, the search_path is `public` (the compared schema is not on it). */
export const results = (rows: Rows): ReadResults => Object.fromEntries(READ_KEYS.map((k) => [k, read(rows[k] ?? (k === "path" ? [{ path_list: "public" }] : []))]));
export const snap = (schema: string, rows: Rows): Snapshot => parseSnapshot(schema, results(rows));

export const tbl = (rel: string, over: Row = {}): Row => ({ rel, part_key: null, trigger_count: "0", policy_count: "0", rls: "false", ...over });
export const col = (rel: string, name: string, type: string, over: Row = {}): Row => ({ rel, col: name, col_type: type, not_null: "false", default_expr: null, ident: "", gen: "", ...over });
export const con = (rel: string, name: string, type: string, def: string): Row => ({ rel, con: name, con_type: type, def });
export const idx = (rel: string, name: string, def: string): Row => ({ rel, idx: name, def });
export const view = (rel: string, def: string, cols: string, kind = "v"): Row => ({ rel, rel_kind: kind, def: `${def};`, cols });
export const seq = (rel: string, over: Row = {}): Row => ({ rel, seq_type: "bigint", start_v: "1", step_v: "1", min_v: null, max_v: null, cache_v: "1", cycles: "false", owned_rel: null, owned_col: null, ...over });
export const fn = (name: string, args: string, result: string | null, def: string, kind = "f"): Row => ({ fn: name, fn_kind: kind, args, result, def });
export const en = (type: string, ...labels: string[]): Row[] => labels.map((label) => ({ enum_type: type, label }));

/** A cell as the engine sends it when the value was masked. */
export const MASKED = { $masked: { kind: "email", hint: null } } as unknown as Cell;

/** A name that would break a careless quoter or splitter. */
export const ODD = `o'dd; "na--me" /*x*/`;
