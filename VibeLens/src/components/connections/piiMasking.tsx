// Wording and the indicator for per-connection personal-data masking (`piiMasking`). Masking itself
// happens in Rust (`masking` in vibelens-core); the webview only ever sees masked values.
import { EyeOff } from "lucide-react";
import type { ConnectionProfile } from "../../ipc/types";
import { Chip } from "../ui/wsKit";

/** Whether results on this connection are masked. A profile from an older build has no field: masked. */
export const isMasking = (p: Pick<ConnectionProfile, "piiMasking"> | null | undefined): boolean => !!p && p.piiMasking !== "off";

/** The wizard's hint: what masking does, and what it does not. */
export const PII_MASKING_HINT =
  "Values that look like personal data (e-mail addresses, phone and ID numbers, card numbers, names and addresses in columns named for them, secrets) are hidden before they reach the screen, copies and exports, and the AI assistant. This guards against accidental exposure; it is not access control. The database still sees the real values, so filters or expressions in your own SQL can reveal them, and detection can miss values it does not recognise.";

/** Why turning masking off asks for the connection name. */
export const PII_MASKING_OFF_WARNING =
  "Every value on this connection will be shown as stored: on screen, in copies and exports, and to the AI assistant. The change is recorded in VibeLens's local audit log.";

export const MASKING_TITLE =
  "Personal data in results from this connection is masked before it reaches the app: on screen, in copies and exports, and for the AI assistant. It is not access control: your own SQL can still filter on the real values. Change it in the connection's settings.";

/** A small, unobtrusive "masked" indicator for the status bar and result headers. */
export function MaskingChip({ short }: { short?: boolean }) {
  return (
    <Chip icon={<EyeOff className="size-3" />} title={MASKING_TITLE}>
      {short ? "Masked" : "Personal data masked"}
    </Chip>
  );
}
