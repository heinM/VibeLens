// The quick filter box in a result's toolbar. Props only: the filtering itself lives in resultFilter.
import type { KeyboardEvent, Ref } from "react";
import { Loader2, Search, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { Input } from "../ui";
import { MOD } from "../ui/platform";

export const FILTER_TITLE = `Filter the rows already loaded (${MOD}F). Type text to keep rows where any cell contains it, or column:text to look in one column. The query is not run again. Masked values are never matched.`;

export function ResultFilterBox({
  value,
  onChange,
  onClear,
  onKeyDown,
  pending,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  /** A pass over the rows is still running. */
  pending: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div role="search" className="relative flex shrink-0 items-center" title={FILTER_TITLE}>
      <span className="pointer-events-none absolute left-2 text-muted">{pending ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}</span>
      <Input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Filter rows"
        aria-label="Filter loaded rows"
        spellCheck={false}
        autoComplete="off"
        className={cn("h-7 w-32 pl-7 pr-7 text-xs @[900px]:w-48", value && "border-accent/60")}
      />
      {value && (
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear filter"
          title="Clear filter (Esc)"
          className="absolute right-1 inline-flex size-5 items-center justify-center rounded text-muted hover:bg-border hover:text-fg"
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}
