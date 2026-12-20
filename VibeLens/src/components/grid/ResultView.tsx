// One statement's result: toolbar (counts, truncation, quick filter, view toggle, copy) + grid / text / JSON body.
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AlertTriangle, Check, ChevronDown, Copy, Filter, Grid3x3, Braces, AlignLeft, Loader2, Zap } from "lucide-react";
import type { Cell } from "../../ipc/types";
import { DIALECT_ENGINE, type SqlDialect } from "../../lib/sqlIntel/dialect";
import { ErrorBox } from "../ui";
import { Chip, Segmented } from "../ui/wsKit";
import { useMenu } from "../ui/Menu";
import { JsonTree } from "../json/JsonTree";
import { isExplainJson, PlanView } from "../explain";
import { textPlanSections } from "../explain/textPlan";
import { TextPlanView } from "../explain/TextPlanView";
import type { ResultSetMeta } from "../../hooks/useQueryRunner";
import { DataGrid, selectionRange, type GridSelection } from "./DataGrid";
import { CellViewerDialog } from "./CellViewerDialog";
import { formatCount, formatElapsed, formatTextTable, rowsToObjects } from "./cellFormat";
import { useCopyExport } from "./copyExport";
import { StatsChip } from "./StatsChip";
import { parseFilter } from "./resultFilter";
import { useRowFilter } from "./useRowFilter";
import { ResultFilterBox } from "./ResultFilterBox";
import { summariseSelection } from "./selectionSummary";
import { SelectionSummaryBar } from "./SelectionSummaryBar";
import { useProfile } from "../../hooks/useProfiles";
import { isMasking, MaskingChip } from "../connections/piiMasking";

type View = "plan" | "grid" | "text" | "json";

/** What produced a result set. SqlTabPane passes this so plan views know their statement and connection. */
export interface ResultContext {
  sql?: string | null;
  /** False while this worksheet is not the visible workspace tab (it then must not publish its result to the agent). */
  active?: boolean;
  profileId?: string | null;
  database?: string | null;
  /** The run was an Iceberg EXPLAIN: its rows are a text plan (shown verbatim), not Postgres plan JSON. */
  textPlan?: boolean;
  /** SQL dialect of the connection (Iceberg: DataFusion or Athena). Names the engine of a text plan. */
  dialect?: SqlDialect | null;
  /** File name stem for exports. */
  name?: string;
}
const TEXT_LIMIT = 2000;
const JSON_LIMIT = 1000;
/** Pause after the last key press before the rows are filtered. */
const FILTER_DEBOUNCE_MS = 150;

export const ResultView = memo(function ResultView({
  meta,
  rows,
  version,
  totalElapsedMs,
  context,
}: {
  meta: ResultSetMeta;
  rows: Cell[][];
  version: number;
  totalElapsedMs: number | null;
  context?: ResultContext;
}) {
  const isJsonPlan = meta.status === "done" && isExplainJson(meta.columns, rows);
  // An Iceberg EXPLAIN is plain text. Never fed to the Postgres plan visualiser.
  const textSections = useMemo(
    () => (meta.status === "done" && context?.textPlan && !isJsonPlan ? textPlanSections(meta.columns, rows) : null),
    // rows is a mutable buffer: it is complete once the statement is done
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [meta.status, meta.columns, context?.textPlan, isJsonPlan],
  );
  const isPlan = isJsonPlan || textSections !== null;
  const [view, setViewState] = useState<View>(isPlan ? "plan" : "grid");
  const pickedView = useRef(false);
  const setView = useCallback((v: View) => {
    pickedView.current = true;
    setViewState(v);
  }, []);
  // A plan arrives after the (still empty) result mounted: show it by default unless the user chose a view.
  useEffect(() => {
    if (isPlan && !pickedView.current) setViewState("plan");
  }, [isPlan]);
  const [selection, setSelection] = useState<GridSelection | null>(null);
  const [viewer, setViewer] = useState<{ r: number; c: number } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);
  const { menuNode, openFrom } = useMenu();

  useEffect(() => () => window.clearTimeout(flashTimer.current), []);

  const columns = meta.columns;
  const rowCount = meta.rowCount;
  const masked = isMasking(useProfile(context?.profileId));
  const isRunning = meta.status === "running";

  const notify = useCallback((msg: string) => {
    setFlash(msg);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 1400);
  }, []);

  // ---- quick filter ---------------------------------------------------------------------------
  // Narrows the rows shown to those already loaded that contain the typed text. Nothing is asked
  // of Rust and the query is not run again. Everything below this point (grid, text and JSON
  // views, selection, copy, export) works on `shownRows`, which is the row buffer itself when no
  // filter is set.
  const [filterText, setFilterText] = useState("");
  const [appliedText, setAppliedText] = useState("");
  const filterInput = useRef<HTMLInputElement>(null);
  const [gridFocus, setGridFocus] = useState(0);
  useEffect(() => {
    if (!filterText.trim()) {
      setAppliedText(""); // clearing is immediate
      return;
    }
    const t = window.setTimeout(() => setAppliedText(filterText), FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [filterText]);
  const filter = useMemo(() => parseFilter(appliedText, columns), [appliedText, columns]);
  const { result: filtered, pending: filterPending } = useRowFilter(rows, rowCount, filter);
  const shownRows = useMemo(() => (filtered ? filtered.indexes.map((i) => rows[i]) : rows), [filtered, rows]);
  const shownCount = filtered ? filtered.indexes.length : rowCount;
  // The selection and the open cell are positions in the rows shown: they mean other cells once
  // those rows change. Rows streaming in under the same filter only append, so they keep both.
  const shownFilter = filtered?.filter ?? null;
  useEffect(() => {
    setSelection(null);
    setViewer(null);
  }, [shownFilter]);
  const clearFilter = useCallback(() => {
    setFilterText("");
    setAppliedText("");
  }, []);
  // The gutter keeps each row's number in the full result, so a filtered row can be found again.
  const rowLabel = useMemo(() => (filtered ? (i: number) => (filtered.indexes[i] ?? i) + 1 : undefined), [filtered]);

  // ---- selection summary ----------------------------------------------------------------------
  // Deferred: extending a selection with shift+arrow re-renders the grid first and the figures after.
  const summarySelection = useDeferredValue(selection);
  const summary = useMemo(() => {
    if (!summarySelection || view !== "grid") return null;
    const range = selectionRange(summarySelection);
    if (range.r0 === range.r1 && range.c0 === range.c1) return null;
    return summariseSelection(columns, shownRows, range);
  }, [summarySelection, view, columns, shownRows]);

  const selectionRef = useRef<GridSelection | null>(null);
  selectionRef.current = selection;
  const { buildEntries, dialog: exportDialog } = useCopyExport({
    columns,
    rows: shownRows,
    filtered: filtered !== null,
    getRange: () => (selectionRef.current ? selectionRange(selectionRef.current) : null),
    baseName: context?.name ?? "results",
    notify,
  });

  const copySelection = useCallback(() => {
    const entry = buildEntries()[0];
    if (entry !== "separator" && entry && !entry.disabled) entry.onSelect();
  }, [buildEntries]);

  const textView = useMemo(
    () => (view === "text" ? formatTextTable(columns, shownRows, TEXT_LIMIT) : ""),
    // rows is a mutable buffer: `version` and rowCount signal growth
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, columns, rowCount, version, shownRows],
  );
  const jsonView = useMemo(
    () => (view === "json" ? rowsToObjects(columns, shownRows, JSON_LIMIT) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, columns, rowCount, version, shownRows],
  );

  if (meta.status === "error") {
    return (
      <div className="h-full overflow-auto p-3">
        <ErrorBox error={meta.error} />
      </div>
    );
  }

  // Command-only statement: "UPDATE 3 · 12 ms"
  if (columns.length === 0) {
    return (
      <div className="flex h-full items-start p-4">
        {isRunning ? (
          <div className="flex items-center gap-2 text-muted">
            <Loader2 className="size-4 animate-spin" /> Running…
          </div>
        ) : (
          <div className="flex items-center gap-2.5 rounded-md border border-ok/30 bg-ok/10 px-3 py-2 text-[13px]">
            <Check className="size-4 text-ok" />
            <span className="font-mono font-medium text-fg">{meta.commandTag ?? (meta.rowsAffected !== null ? `${meta.rowsAffected} rows affected` : "OK")}</span>
            <span className="text-muted">·</span>
            <span className="tabular-nums text-muted">{formatElapsed(meta.elapsedMs ?? totalElapsedMs ?? 0)}</span>
            {meta.stats && <span className="text-muted">·</span>}
            <StatsChip stats={meta.stats} />
          </div>
        )}
      </div>
    );
  }

  const selCells = selection ? (() => {
    const r = selectionRange(selection);
    return (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1);
  })() : 0;

  const copyMenu = (anchor: HTMLElement) => openFrom(anchor, buildEntries(), "right");

  const viewerCell = viewer ? (shownRows[viewer.r]?.[viewer.c] ?? null) : null;
  const canFilter = view !== "plan";
  const noMatches = canFilter && filtered !== null && shownCount === 0;

  // Find shortcut, from anywhere in this result.
  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Dialogs and menus are portals: their key presses bubble here through React but are not in this result.
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (!canFilter || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") return;
    e.preventDefault();
    filterInput.current?.focus();
    filterInput.current?.select();
  };
  const onFilterKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      // First Escape clears the filter, the next one goes back to the grid.
      if (filterText) clearFilter();
      else setGridFocus((n) => n + 1);
    } else if (e.key === "Enter" || e.key === "ArrowDown") {
      e.preventDefault();
      setGridFocus((n) => n + 1);
    }
  };

  return (
    <div className="@container flex h-full min-h-0 flex-col" onKeyDown={onRootKeyDown}>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-panel px-2">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs">
          {isRunning && <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" />}
          <span className="shrink-0 whitespace-nowrap font-medium tabular-nums text-fg">
            {filtered && <>{formatCount(shownCount)} of </>}
            {formatCount(rowCount)} {rowCount === 1 ? "row" : "rows"}
            {isRunning && <span className="font-normal text-muted"> so far</span>}
          </span>
          {meta.elapsedMs !== null && <span className="shrink-0 tabular-nums text-muted">{formatElapsed(meta.elapsedMs)}</span>}
          <StatsChip stats={meta.stats} />
          {masked && (
            <span className="shrink-0">
              <MaskingChip short />
            </span>
          )}
          {meta.truncated && (
            <span className="shrink-0 whitespace-nowrap">
              <Chip tone="warn" icon={<AlertTriangle className="size-3" />} title="The result was cut at the row limit; the remaining rows were discarded by the server-side cap.">
                <span className="@[900px]:hidden">first {formatCount(rowCount)}</span>
                <span className="hidden @[900px]:inline">showing first {formatCount(rowCount)} rows</span>
              </Chip>
            </span>
          )}
          {filtered && (
            <span className="shrink-0 whitespace-nowrap">
              <Chip
                tone="accent"
                icon={<Filter className="size-3" />}
                title={`A filter is set: ${formatCount(shownCount)} of ${formatCount(rowCount)} loaded rows are shown. Copy and export use only the rows shown. Clear the filter to copy or export every row.`}
              >
                <span className="@[900px]:hidden">filtered</span>
                <span className="hidden @[900px]:inline">filtered: copy and export use the {formatCount(shownCount)} shown</span>
              </Chip>
            </span>
          )}
          {selCells > 1 && <span className="truncate text-muted">{formatCount(selCells)} cells selected</span>}
          {flash && (
            <span role="status" className="flex items-center gap-1 text-ok">
              <Check className="size-3.5" /> {flash}
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {canFilter && <ResultFilterBox value={filterText} onChange={setFilterText} onClear={clearFilter} onKeyDown={onFilterKeyDown} pending={filterPending} inputRef={filterInput} />}
          <Segmented<View>
            label="Result view"
            value={view}
            onChange={setView}
            options={[
              ...(isPlan ? [{ value: "plan" as const, label: "Plan", icon: <Zap className="size-3" /> }] : []),
              { value: "grid", label: "Grid", icon: <Grid3x3 className="size-3" /> },
              { value: "text", label: "Text", icon: <AlignLeft className="size-3" /> },
              { value: "json", label: "JSON", icon: <Braces className="size-3" /> },
            ]}
          />
          <button
            type="button"
            onClick={(e) => copyMenu(e.currentTarget)}
            aria-haspopup="menu"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-panel-2 px-2 text-xs font-medium text-fg hover:border-muted/60"
          >
            <Copy className="size-3.5" /> {filtered ? "Copy filtered" : "Copy"} <ChevronDown className="size-3 text-muted" />
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        {/* Drawn over the grid, which stays mounted: it keeps its column widths, and typing on in the filter box is not interrupted. */}
        {noMatches && (
          <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 bg-bg text-[13px] text-muted">
            <span>
              None of the {formatCount(rowCount)} loaded rows {filtered.filter.cols ? `has “${filtered.filter.needle}” in ${columns[filtered.filter.cols[0]]?.name ?? "that column"}` : `contains “${filtered.filter.needle}”`}.
            </span>
            <span className="text-xs">Masked values are never matched. The query was not run again.</span>
            <button type="button" onClick={clearFilter} className="inline-flex h-7 items-center rounded-md border border-border bg-panel-2 px-2 text-xs font-medium text-fg hover:border-muted/60">
              Clear filter
            </button>
          </div>
        )}
        {view === "grid" && (
          <DataGrid
            columns={columns}
            rows={shownRows}
            rowCount={shownCount}
            selection={selection}
            onSelectionChange={setSelection}
            onOpenCell={(r, c) => setViewer({ r, c })}
            onCopy={copySelection}
            rowLabel={rowLabel}
            gutterChars={filtered ? String(Math.max(rowCount, 1)).length : undefined}
            focusToken={gridFocus}
          />
        )}
        {view === "plan" && isJsonPlan && (
          <div className="h-full overflow-auto bg-bg">
            <PlanView plan={rows[0][0]} sql={context?.sql ?? undefined} profileId={context?.profileId} database={context?.database} />
          </div>
        )}
        {view === "plan" && textSections && (
          <div className="h-full overflow-auto bg-bg">
            <TextPlanView sections={textSections} engine={meta.stats?.engine ?? (context?.dialect ? DIALECT_ENGINE[context.dialect] : "datafusion")} sql={context?.sql ?? undefined} profileId={context?.profileId} />
          </div>
        )}
        {view === "text" && <pre className="selectable h-full overflow-auto bg-bg p-3 font-mono text-[12px] leading-5 text-fg">{textView}</pre>}
        {view === "json" && (
          <div className="flex h-full flex-col">
            {shownCount > JSON_LIMIT && (
              <div className="border-b border-border bg-panel px-3 py-1 text-[11px] text-muted">
                Showing the first {formatCount(JSON_LIMIT)} of {formatCount(shownCount)} {filtered ? "filtered rows" : "rows"}. Use Copy all rows as JSON for everything.
              </div>
            )}
            <div className="min-h-0 flex-1 bg-bg">{jsonView && <JsonTree value={jsonView} defaultExpandDepth={1} />}</div>
          </div>
        )}
      </div>
      {summary && view === "grid" && !noMatches && <SelectionSummaryBar summary={summary} />}

      <CellViewerDialog
        open={viewer !== null}
        onClose={() => setViewer(null)}
        column={viewer ? (columns[viewer.c] ?? null) : null}
        rowIndex={viewer ? (filtered?.indexes[viewer.r] ?? viewer.r) : 0}
        cell={viewerCell}
      />
      {menuNode}
      {exportDialog}
    </div>
  );
});
