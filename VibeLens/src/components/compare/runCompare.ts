// Running a schema comparison: the catalog reads of one side (read-only, a page at a time, so a
// very large schema is cut off with a warning instead of hanging the tab) and opening the tab.
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { ReadResults } from "../access/accessModel";
import { runReads, type Target } from "../access/runAccess";
import { MAX_PAGES, PAGE, READ_KEYS, compareSchemas, parseSnapshot, schemaQuery, type Comparison, type ReadKey, type Snapshot } from "./pgSchemaCompare";

/** One side of a comparison: a schema of a database on a connection. */
export interface Side {
  profileId: string;
  /** null: the connection's own database. */
  database: string | null;
  schema: string;
}

export const targetOf = (s: Side): Target => ({ engine: "postgres", profileId: s.profileId, database: s.database });

/** Reads every catalog of a schema, page after page, up to MAX_PAGES pages of each. */
export async function readSchema(side: Side, reads: typeof runReads = runReads): Promise<Snapshot> {
  const res: ReadResults = {};
  const cut: ReadKey[] = [];
  let pending: ReadKey[] = [...READ_KEYS];
  for (let page = 0; pending.length > 0; page++) {
    const out = await reads(
      targetOf(side),
      pending.map((k) => schemaQuery(k, side.schema, page)),
    );
    const more: ReadKey[] = [];
    for (const k of pending) {
      const r = out[k];
      const before = res[k];
      if (!r || !r.ok) {
        res[k] = r ?? { ok: false, error: "The read returned nothing." };
        continue;
      }
      res[k] = { ok: true, columns: r.columns, rows: [...(before?.ok ? before.rows : []), ...r.rows.slice(0, PAGE)] };
      // One row more than a page was asked for: getting it means there is a further page.
      if (r.rows.length > PAGE) (page + 1 < MAX_PAGES ? more : cut).push(k);
    }
    pending = more;
  }
  return parseSnapshot(side.schema, res, cut);
}

/** Reads both sides (each with read-only catalog queries) and compares them. */
export async function runComparison(source: Side, target: Side, reads: typeof runReads = runReads): Promise<Comparison> {
  const [a, b] = await Promise.all([readSchema(source, reads), readSchema(target, reads)]);
  return compareSchemas(a, b);
}

/** Opens a Compare schemas tab; the source is filled in when it is known. */
export function openCompareTab(profileId: string | null, database: string | null, schema: string | null): string {
  return useWorkspaceStore.getState().openTab({ kind: "compare", title: schema ? `Compare: ${schema}` : "Compare schemas", profileId, database, objectRef: schema ? { schema, name: schema } : null });
}
