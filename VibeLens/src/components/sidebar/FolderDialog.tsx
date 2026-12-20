import { useEffect, useRef, useState } from "react";
import { asError } from "../../ipc/commands";
import type { ErrorPayload } from "../../ipc/types";
import { Button, Dialog, ErrorBox, Field, Input } from "../ui";
import { checkFolderName, MAX_FOLDER_CHARS } from "./folders";

export interface FolderRequest {
  title: string;
  /** One line saying what will happen, e.g. which connection is moved. */
  description: string;
  confirmText: string;
  /** The name to start from (the current folder when renaming). */
  initial: string;
  /** Applies the checked name; a rejection is shown in the dialog. */
  apply: (name: string) => Promise<unknown>;
}

/** Asks for a folder name: pick one already in use or type a new one. Used to move a connection
 *  into a folder and to rename a folder. */
export function FolderDialog({ request, existing, onClose }: { request: FolderRequest | null; existing: string[]; onClose: () => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorPayload | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!request) return;
    setValue(request.initial);
    setError(null);
    // After the dialog has mounted its content.
    const t = setTimeout(() => inputRef.current?.select(), 0);
    return () => clearTimeout(t);
  }, [request]);

  const { name, error: nameError } = checkFolderName(value);
  const unchanged = request !== null && name === request.initial;
  const others = existing.filter((f) => f !== request?.initial);

  const submit = async () => {
    if (!request || nameError || unchanged || busy) return;
    setBusy(true);
    setError(null);
    try {
      await request.apply(name);
      onClose();
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={request !== null}
      onClose={onClose}
      title={request?.title ?? ""}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={busy} disabled={!!nameError || unchanged}>
            {request?.confirmText}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-[12px] leading-snug text-muted">{request?.description}</p>
        <Field label="Folder" hint={value.trim() && nameError ? nameError : "A new name makes a new folder. A folder disappears when its last connection leaves it."}>
          <Input
            ref={inputRef}
            aria-label="Folder name"
            value={value}
            maxLength={MAX_FOLDER_CHARS * 2}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </Field>
        {others.length > 0 && (
          <div className="flex flex-wrap gap-1.5" aria-label="Existing folders">
            {others.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setValue(f)}
                className="max-w-full truncate rounded border border-border px-2 py-0.5 text-[11.5px] text-muted hover:border-accent/60 hover:text-fg"
              >
                {f}
              </button>
            ))}
          </div>
        )}
        <ErrorBox error={error} />
      </div>
    </Dialog>
  );
}
