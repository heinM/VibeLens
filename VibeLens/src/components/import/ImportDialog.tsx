// "Import CSV or Parquet…": pick a file, preview it, choose a new or an existing table, review the
// SQL, then load. Rust reads the file, builds the SQL and runs the load in one transaction; this
// dialog only shows what will happen. An import is a write: a production connection asks for the
// same typed confirmation as any other write (error code "confirm_required").
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { FileUp } from "lucide-react";
import { api, asError } from "../../ipc/commands";
import type { ColumnInfo, ConnectionProfile, ImportCsvOptions, ImportInspection, ImportPlan, ImportSql, PickedImportFile } from "../../ipc/types";
import { Button, ConfirmDialog, Dialog, Field, Input } from "../ui";
import { formatBytes, formatCount } from "../grid/cellFormat";
import { showToast } from "../grid/toast";
import {
  DEFAULT_BATCH_ROWS,
  NEW_COLUMN_TYPES,
  clampBatch,
  loadSummary,
  mapToTable,
  mappingProblem,
  newTableColumns,
  newTableProblem,
  planForExistingTable,
  planForNewTable,
  suggestTableName,
  type NewColumn,
} from "./importModel";

export interface ImportTarget {
  profileId: string;
  database: string | null;
  schema: string;
  /** Set when opened from a table: load into it. Unset from a schema: create a new table. */
  table?: string;
  /** Called after rows were loaded (the tree refreshes). */
  onDone?: () => void;
}

type Step = "file" | "target" | "review";
const SELECT = "h-8 rounded-md border border-border bg-bg px-2 text-[13px] text-fg outline-none focus:border-accent/70";
const NOTE = "rounded-md border border-border bg-panel-2/60 px-3 py-2 text-[12px] leading-5 text-fg";
const ERROR = "selectable rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger";

function Preview({ inspection }: { inspection: ImportInspection }) {
  return (
    <div className="max-h-56 overflow-auto rounded-md border border-border">
      <table className="w-full border-collapse text-[12px]">
        <thead className="sticky top-0 bg-panel-2 text-left">
          <tr>
            {inspection.columns.map((c, i) => (
              <th key={i} className="whitespace-nowrap border-b border-border px-2 py-1 font-medium text-fg">
                {c.name} <span className="font-mono font-normal text-muted">{c.pgType}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {inspection.preview.map((row, r) => (
            <tr key={r}>
              {row.map((v, c) => (
                <td key={c} className="max-w-64 truncate whitespace-nowrap border-b border-border/50 px-2 py-0.5 font-mono text-fg">
                  {v === null ? <span className="text-muted">NULL</span> : v === "" ? <span className="text-muted">""</span> : v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ImportDialog({ target, onClose }: { target: ImportTarget; onClose: () => void }) {
  const [step, setStep] = useState<Step>("file");
  const [file, setFile] = useState<PickedImportFile | null>(null);
  const [csv, setCsv] = useState<ImportCsvOptions>({ delimiter: null, header: true });
  const [inspection, setInspection] = useState<ImportInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<"existing" | "new">(target.table ? "existing" : "new");
  const [schema, setSchema] = useState(target.schema);
  const [table, setTable] = useState(target.table ?? "");
  const [newName, setNewName] = useState("");
  const [newCols, setNewCols] = useState<NewColumn[]>([]);
  const [tables, setTables] = useState<string[]>([]);
  const [tableCols, setTableCols] = useState<ColumnInfo[] | null>(null);
  const [batch, setBatch] = useState(String(DEFAULT_BATCH_ROWS));

  const [sql, setSql] = useState<ImportSql | null>(null);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [profile, setProfile] = useState<ConnectionProfile | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [running, setRunning] = useState<{ id: string | null; rows: number } | null>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    void api
      .listProfiles()
      .then((all) => setProfile(all.find((p) => p.id === target.profileId) ?? null))
      .catch(() => setProfile(null));
  }, [target.profileId]);

  const inspect = async (picked: PickedImportFile, options: ImportCsvOptions) => {
    setBusy(true);
    setError(null);
    try {
      const seen = await api.dataImportInspect(picked.token, options);
      setInspection(seen);
      setNewCols(newTableColumns(seen.columns));
    } catch (e) {
      setInspection(null);
      setError(asError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const pick = async () => {
    setError(null);
    try {
      const picked = await api.dataImportPick();
      if (!picked) return;
      setFile(picked);
      setNewName(suggestTableName(picked.name));
      await inspect(picked, csv);
    } catch (e) {
      setError(asError(e).message);
    }
  };

  const changeCsv = (next: ImportCsvOptions) => {
    setCsv(next);
    if (file) void inspect(file, next);
  };

  // The tables of the schema, for the existing-table choice.
  useEffect(() => {
    if (step !== "target" || mode !== "existing") return;
    let live = true;
    api
      .pgListObjects(target.profileId, target.database, schema)
      .then((objects) => live && setTables(objects.filter((o) => o.kind === "table" || o.kind === "partitionedTable").map((o) => o.name)))
      .catch(() => live && setTables([]));
    return () => {
      live = false;
    };
  }, [step, mode, schema, target.profileId, target.database]);

  // The columns of the chosen table, for the mapping.
  useEffect(() => {
    setTableCols(null);
    if (step !== "target" || mode !== "existing" || !table) return;
    let live = true;
    api
      .pgDescribeTable(target.profileId, target.database, schema, table)
      .then((d) => live && setTableCols(d.columns))
      .catch((e) => live && setError(asError(e).message));
    return () => {
      live = false;
    };
  }, [step, mode, schema, table, target.profileId, target.database]);

  const mapping = useMemo(() => (inspection && tableCols ? mapToTable(inspection.columns, tableCols) : null), [inspection, tableCols]);
  const targetProblem =
    mode === "new" ? newTableProblem(schema, newName, newCols) : !table ? "Choose the table to load into." : !mapping ? "Reading the table's columns…" : mappingProblem(mapping);

  const review = async () => {
    if (!inspection || targetProblem) return;
    const next = mode === "new" ? planForNewTable(schema, newName, newCols, clampBatch(batch)) : planForExistingTable(schema, table, mapping!, clampBatch(batch));
    setBusy(true);
    setError(null);
    try {
      // Rust validates the plan and writes the SQL; what is shown is what will run.
      setSql(await api.pgImportSql(next));
      setPlan(next);
      setStep("review");
    } catch (e) {
      setError(asError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const run = async (confirmed: boolean) => {
    if (!file || !plan || !inspection) return;
    setConfirm(null);
    setError(null);
    cancelled.current = false;
    setRunning({ id: null, rows: 0 });
    try {
      const id = await api.pgImportRun({
        profileId: target.profileId,
        database: target.database,
        token: file.token,
        csv: inspection.format === "csv" ? csv : null,
        plan,
        confirmed,
        onEvent: (ev) => {
          if (ev.type === "progress") setRunning((r) => (r ? { ...r, rows: ev.rows } : r));
          else if (ev.type === "finished") {
            setRunning(null);
            showToast({ title: `Imported ${formatCount(ev.rows)} ${ev.rows === 1 ? "row" : "rows"} into ${plan.schema}.${plan.table}`, detail: file.name });
            target.onDone?.();
            onClose();
          } else {
            setRunning(null);
            setError(ev.error.code === "cancelled" ? "The import was cancelled. Nothing was loaded." : `${ev.error.message}. Nothing was loaded: the import runs in one transaction.`);
          }
        },
      });
      setRunning((r) => (r ? { ...r, id } : r));
      // Cancel was pressed before the run id was known.
      if (cancelled.current) void api.pgCancel(id).catch(() => undefined);
    } catch (e) {
      setRunning(null);
      const err = asError(e);
      if (err.code === "confirm_required") setConfirm(err.message);
      else setError(err.message);
    }
  };

  const cancelRun = () => {
    cancelled.current = true;
    if (running?.id) void api.pgCancel(running.id).catch(() => undefined);
  };

  const isProd = profile?.environment === "prod";
  const total = inspection?.rows ?? 0;
  const footer = running ? (
    <Button variant="ghost" onClick={cancelRun}>
      Cancel import
    </Button>
  ) : (
    <>
      <Button variant="ghost" onClick={onClose}>
        Close
      </Button>
      {step !== "file" && (
        <Button variant="ghost" onClick={() => setStep(step === "review" ? "target" : "file")}>
          Back
        </Button>
      )}
      {step === "file" && (
        <Button variant="primary" disabled={!inspection || busy || total === 0} onClick={() => setStep("target")}>
          Next: choose the table
        </Button>
      )}
      {step === "target" && (
        <Button variant="primary" loading={busy} disabled={targetProblem !== null} onClick={() => void review()}>
          Next: review
        </Button>
      )}
      {step === "review" && (
        <Button variant="primary" onClick={() => void run(false)}>
          <FileUp className="size-3.5" /> Import {formatCount(total)} {total === 1 ? "row" : "rows"}
        </Button>
      )}
    </>
  );

  return (
    <Dialog open onClose={running ? () => undefined : onClose} title="Import CSV or Parquet into a table" width="max-w-3xl" footer={footer}>
      <div className="space-y-4">
        {step === "file" && (
          <>
            <div className="flex items-center gap-3">
              <Button variant="secondary" loading={busy} onClick={() => void pick()}>
                {file ? "Choose another file…" : "Choose file…"}
              </Button>
              {file && inspection && (
                <span className="text-[13px] text-muted">
                  <span className="font-mono text-fg">{file.name}</span>: {formatCount(inspection.rows)} {inspection.rows === 1 ? "row" : "rows"}, {inspection.columns.length}{" "}
                  {inspection.columns.length === 1 ? "column" : "columns"}, {formatBytes(inspection.bytes)}
                </span>
              )}
            </div>
            {file && inspection?.format !== "parquet" && (
              <div className="flex flex-wrap items-center gap-4 text-[13px]">
                <label className="flex cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={csv.header} onChange={(e) => changeCsv({ ...csv, header: e.target.checked })} className="size-3.5 accent-[var(--vg-accent)]" />
                  <span className="text-fg">The first row holds the column names</span>
                </label>
                <label className="flex items-center gap-2">
                  <span className="text-muted">Delimiter</span>
                  <select value={csv.delimiter ?? ""} onChange={(e) => changeCsv({ ...csv, delimiter: e.target.value || null })} className={SELECT}>
                    <option value="">Detect{inspection?.delimiter ? ` (${inspection.delimiter === "\t" ? "tab" : inspection.delimiter})` : ""}</option>
                    <option value=",">Comma (,)</option>
                    <option value=";">Semicolon (;)</option>
                    <option value={"\t"}>Tab</option>
                    <option value="|">Pipe (|)</option>
                  </select>
                </label>
              </div>
            )}
            {inspection && (
              <>
                <Preview inspection={inspection} />
                <p className="text-[11px] leading-5 text-muted">
                  The first {formatCount(inspection.preview.length)} of {formatCount(inspection.rows)} rows.{" "}
                  {inspection.format === "csv"
                    ? 'An empty field is loaded as NULL; a quoted empty field ("") is loaded as an empty string. Types are read from every row of the file: a column is a number, boolean, date or timestamp only when all of its values are; otherwise it is text.'
                    : "Types come from the Parquet file. Lists, structs and other types PostgreSQL has no match for are loaded as text."}
                </p>
                {total === 0 && <p className={NOTE}>The file has no rows, so there is nothing to import.</p>}
              </>
            )}
          </>
        )}

        {step === "target" && inspection && (
          <>
            <div className="flex items-center gap-4 text-[13px]">
              {(["new", "existing"] as const).map((m) => (
                <label key={m} className="flex cursor-pointer items-center gap-2">
                  <input type="radio" checked={mode === m} onChange={() => setMode(m)} className="accent-[var(--vg-accent)]" />
                  <span className="text-fg">{m === "new" ? "Create a new table" : "Load into an existing table"}</span>
                </label>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Schema">
                <Input value={schema} onChange={(e) => setSchema(e.target.value)} className="font-mono" />
              </Field>
              {mode === "new" ? (
                <Field label="New table name">
                  <Input value={newName} onChange={(e) => setNewName(e.target.value)} className="font-mono" />
                </Field>
              ) : (
                <Field label="Table">
                  <select value={table} onChange={(e) => setTable(e.target.value)} className={SELECT}>
                    <option value="">Choose…</option>
                    {(table && !tables.includes(table) ? [table, ...tables] : tables).map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Rows per batch" hint="How many rows are sent at a time. All batches are one transaction.">
                <Input value={batch} onChange={(e) => setBatch(e.target.value.replace(/\D/g, ""))} inputMode="numeric" className="w-28 tabular-nums" />
              </Field>
            </div>

            {mode === "new" && (
              <div className="max-h-64 space-y-1 overflow-auto rounded-md border border-border p-2">
                {newCols.map((c, i) => {
                  const set = (patch: Partial<NewColumn>) => setNewCols((all) => all.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                  // A sized type from a Parquet file (numeric(12,2)) is offered as it is.
                  const types = (NEW_COLUMN_TYPES as readonly string[]).includes(c.pgType) ? NEW_COLUMN_TYPES : [c.pgType, ...NEW_COLUMN_TYPES];
                  return (
                    <div key={c.source} className="flex items-center gap-2 text-[12px]">
                      <input type="checkbox" checked={!c.skip} onChange={(e) => set({ skip: !e.target.checked })} aria-label={`Import column ${inspection.columns[c.source].name}`} className="size-3.5 accent-[var(--vg-accent)]" />
                      <span className="w-40 truncate text-muted" title={inspection.columns[c.source].name}>
                        {inspection.columns[c.source].name}
                      </span>
                      <Input value={c.name} disabled={c.skip} onChange={(e) => set({ name: e.target.value })} className="h-7 flex-1 font-mono" />
                      <select value={c.pgType} disabled={c.skip} onChange={(e) => set({ pgType: e.target.value })} className={`${SELECT} h-7 w-44`}>
                        {types.map((t) => (
                          <option key={t} value={t}>
                            {t}
                            {t === inspection.columns[c.source].pgType ? " (from the file)" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            )}

            {mode === "existing" && mapping && (
              <div className="space-y-2 text-[12px] leading-5">
                <div className="max-h-48 overflow-auto rounded-md border border-border p-2 font-mono">
                  {mapping.matched.map((m) => (
                    <div key={m.source} className="flex gap-2">
                      <span className="text-fg">{m.fileName}</span>
                      <span className="text-muted">{m.fileType}</span>
                      <span className="text-muted">→</span>
                      <span className="text-fg">{m.target}</span>
                      <span className="text-muted">{m.targetType}</span>
                      {m.byCase && <span className="font-sans text-muted">(matched ignoring case)</span>}
                    </div>
                  ))}
                </div>
                <p className="text-muted">Columns are matched by name. PostgreSQL checks every value against the type of its column; a value that does not fit stops the import and nothing is loaded.</p>
                {mapping.unmatchedFile.length > 0 && (
                  <p className={NOTE}>
                    Not loaded, because the table has no column with that name: <span className="font-mono">{mapping.unmatchedFile.join(", ")}</span>
                  </p>
                )}
                {mapping.unfilled.length > 0 && (
                  <p className={NOTE}>
                    Not in the file, so these get their default or NULL: <span className="font-mono">{mapping.unfilled.map((c) => c.name).join(", ")}</span>
                  </p>
                )}
              </div>
            )}
            {targetProblem && <p className={NOTE}>{targetProblem}</p>}
          </>
        )}

        {step === "review" && inspection && plan && sql && (
          <>
            <p className="text-[13px] text-fg">
              {loadSummary(inspection, plan, formatCount)} If any row fails, nothing is kept{plan.create ? ", not even the new table" : ""}.
            </p>
            <pre className="selectable max-h-64 overflow-auto rounded-md border border-border bg-bg p-3 font-mono text-[12px] leading-5 text-fg">
              {sql.create ? `${sql.create};\n\n` : ""}
              {sql.copy};
            </pre>
            <p className="text-[11px] text-muted">
              The rows are sent as COPY data from <span className="font-mono text-fg">{file?.name}</span>, never as SQL text.
              {profile ? ` Connection: ${profile.name}${isProd ? " (production: you will be asked to confirm)" : ""}.` : ""}
            </p>
            {running && (
              <div className="space-y-1" role="status">
                <div className="h-1.5 overflow-hidden rounded bg-panel-2">
                  <div className="h-full bg-accent transition-[width]" style={{ width: `${total > 0 ? Math.min(100, (running.rows / total) * 100) : 0}%` }} />
                </div>
                <div className="text-[12px] text-muted tabular-nums">
                  {formatCount(running.rows)} of {formatCount(total)} rows sent
                </div>
              </div>
            )}
          </>
        )}

        {error && <div className={ERROR}>{error}</div>}
      </div>

      <ConfirmDialog
        open={confirm !== null}
        title={isProd ? "Confirm import into a production database" : "Confirm import"}
        danger
        confirmText="Import"
        requireTyping={isProd ? profile?.name : undefined}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void run(true)}
        body={
          <>
            <p>{confirm}</p>
            {inspection && plan && <p className="text-muted">{loadSummary(inspection, plan, formatCount)}</p>}
          </>
        }
      />
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Opening it from anywhere (the sidebar tree's context menu), like the toast host: one lazily
// created root, so callers need no state of their own.
// ---------------------------------------------------------------------------------------------

let render: ((target: ImportTarget | null) => void) | null = null;

export function openImportDialog(target: ImportTarget): void {
  if (!render) {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    let key = 0;
    render = (t) => root.render(t ? <ImportDialog key={++key} target={t} onClose={() => render?.(null)} /> : null);
  }
  render(target);
}
