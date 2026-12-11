// How masked personal data looks wherever a result cell is shown: a muted chip, never the value.
import { EyeOff } from "lucide-react";
import type { MaskedCell } from "../../ipc/types";
import { cn } from "../../lib/cn";
import { maskedLabel } from "./cellFormat";

export const MASKED_TITLE =
  "Masked personal data: VibeLens hid this value before it reached the app. Copies and exports carry a placeholder. Masking can be turned off in the connection's settings.";

export function MaskedChip({ cell, className }: { cell: MaskedCell; className?: string }) {
  const hint = cell.$masked.hint;
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1 rounded border border-border bg-panel-2/60 px-1 text-[11px] leading-4 text-muted", className)}
      title={MASKED_TITLE}
    >
      <EyeOff className="size-3 shrink-0" aria-hidden />
      <span className="truncate">
        {maskedLabel(cell)}
        {hint && <span className="ml-1 text-muted/80">{hint}</span>}
      </span>
    </span>
  );
}
