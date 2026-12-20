// Running the access tab's statements: catalog reads (read-only runs, a few at a time, each
// allowed to fail on its own) and the reviewed change script. Both go through the same engine
// commands as SQL tabs, so the production write guard and the connection's own rules apply.
import { asError } from "../../ipc/commands";
import type { Cell, EngineKind, ErrorPayload } from "../../ipc/types";
import { executeOnEngine } from "../../hooks/queryDispatch";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { AccessDialect, ReadQuery, ReadResult, ReadResults } from "./accessModel";
import { mysqlAccess } from "./mysqlAccess";
import { pgAccess } from "./pgAccess";
import { isPgObjectKind, objectLabel, type PgObject } from "./pgObjectAccess";
import { redshiftAccess } from "./redshiftAccess";

export const ACCESS_ENGINES: readonly EngineKind[] = ["postgres", "mysql", "redshift"];

export const hasAccessTab = (engine: EngineKind | null | undefined): boolean => !!engine && ACCESS_ENGINES.includes(engine);

export function dialectFor(engine: EngineKind | null | undefined): AccessDialect | null {
  return engine === "postgres" ? pgAccess : engine === "mysql" ? mysqlAccess : engine === "redshift" ? redshiftAccess : null;
}

const MAX_ROWS = 5000;
const READS_AT_ONCE = 3;

export interface Target {
  engine: EngineKind;
  profileId: string;
  database: string | null;
}

function readOne(t: Target, sql: string): Promise<ReadResult> {
  return new Promise((resolve) => {
    let columns: string[] = [];
    const rows: Cell[][] = [];
    let done = false;
    const settle = (r: ReadResult) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    executeOnEngine(t.engine, {
      profileId: t.profileId,
      database: t.database,
      sql,
      options: { readOnly: true, maxRows: MAX_ROWS },
      onEvent: (ev) => {
        if (ev.type === "columns") columns = ev.columns.map((c) => c.name);
        else if (ev.type === "rows") rows.push(...ev.rows);
        else if (ev.type === "finished") settle({ ok: true, columns, rows });
        else if (ev.type === "failed") settle({ ok: false, error: ev.error.message });
      },
    }).catch((e) => settle({ ok: false, error: asError(e).message }));
  });
}

/** Runs every query and returns each one's rows or its error; one failing does not stop the rest. */
export async function runReads(t: Target, queries: ReadQuery[]): Promise<ReadResults> {
  const out: ReadResults = {};
  let next = 0;
  const worker = async () => {
    while (next < queries.length) {
      const q = queries[next++];
      out[q.key] = await readOne(t, q.sql);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, queries.length) }, worker));
  return out;
}

export type ApplyOutcome = { ok: true; elapsedMs: number } | { ok: false; error: ErrorPayload; statementIndex: number | null };

/** Runs a change script and waits for it to end. `confirmed` answers the production write guard. */
export function applyScript(t: Target, sql: string, confirmed: boolean): Promise<ApplyOutcome> {
  return new Promise((resolve) => {
    let done = false;
    const settle = (o: ApplyOutcome) => {
      if (!done) {
        done = true;
        resolve(o);
      }
    };
    executeOnEngine(t.engine, {
      profileId: t.profileId,
      database: t.database,
      sql,
      confirmed,
      options: { readOnly: false },
      onEvent: (ev) => {
        if (ev.type === "finished") settle({ ok: true, elapsedMs: ev.elapsedMs });
        else if (ev.type === "failed") settle({ ok: false, error: ev.error, statementIndex: ev.statementIndex });
      },
    }).catch((e) => settle({ ok: false, error: asError(e), statementIndex: null }));
  });
}

/** Opens (or focuses) the Roles & access tab of a connection. */
export function openAccessTab(profileId: string, database: string | null): string {
  const ws = useWorkspaceStore.getState();
  const existing = ws.tabs.find((t) => t.kind === "access" && t.profileId === profileId && t.database === database);
  if (existing) {
    ws.setActive(existing.id);
    return existing.id;
  }
  return ws.openTab({ kind: "access", title: "Roles & access", profileId, database });
}

/** Opens (or focuses) the Permissions tab of one PostgreSQL object. A database's tab runs in that database. */
export function openPermissionsTab(profileId: string, database: string | null, o: PgObject): string {
  const ws = useWorkspaceStore.getState();
  const db = o.kind === "database" ? o.name : database;
  const existing = ws.tabs.find((t) => {
    const r = t.objectRef;
    return t.kind === "permissions" && t.profileId === profileId && t.database === db && !!r && r.kind === o.kind && r.schema === o.schema && r.name === o.name && (r.signature ?? null) === o.args;
  });
  if (existing) {
    ws.setActive(existing.id);
    return existing.id;
  }
  return ws.openTab({ kind: "permissions", title: `Permissions: ${objectLabel(o)}`, profileId, database: db, objectRef: { schema: o.schema, name: o.name, kind: o.kind, signature: o.args } });
}

/** The object a Permissions tab is about, or null when the tab does not say (a damaged restore). */
export function permissionsObject(ref: { schema: string; name: string; kind?: string; signature?: string | null } | null): PgObject | null {
  if (!ref || !isPgObjectKind(ref.kind) || !ref.name) return null;
  return { kind: ref.kind, schema: ref.schema, name: ref.name, args: ref.kind === "function" || ref.kind === "procedure" ? (ref.signature ?? "") : null };
}
