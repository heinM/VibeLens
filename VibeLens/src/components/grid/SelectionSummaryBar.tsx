// A thin line under the grid with the figures for the selected cells. Shown only for 2+ cells.
import { summaryParts, type SelectionSummary } from "./selectionSummary";

export function SelectionSummaryBar({ summary }: { summary: SelectionSummary }) {
  if (summary.cells < 2) return null;
  return (
    <div role="status" aria-label="Summary of the selected cells" className="flex h-6 shrink-0 items-center gap-3 overflow-hidden border-t border-border bg-panel px-2 text-[11px] text-muted">
      {summaryParts(summary).map((p) => (
        <span key={p.label} title={p.title} className="shrink-0 whitespace-nowrap">
          {p.label} <span className="selectable font-mono tabular-nums text-fg">{p.value}</span>
        </span>
      ))}
    </div>
  );
}
