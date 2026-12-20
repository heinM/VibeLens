import { useEffect, useMemo, useState } from "react";
import { FileKey2 } from "lucide-react";
import { api, asError } from "../../ipc/commands";
import type { ErrorPayload, ExportConnectionsResult } from "../../ipc/types";
import { useProfiles } from "../../hooks/useProfiles";
import { ENGINE_SHORT } from "../../lib/engines";
import { useUIStore } from "../../store/useUIStore";
import { Badge, Button, Dialog, EnvBadge, ErrorBox } from "../ui";
import { Notice } from "../ui/formKit";
import { exportIds, machinePaths, profileTarget } from "./shareConnections";

/** Choose connections and write them to a file for a teammate or another machine. The file is
 *  built in Rust from the stored profiles; this dialog only sends which ones. */
export function ExportConnectionsDialog() {
  const open = useUIStore((s) => s.exportOpen);
  const setOpen = useUIStore((s) => s.setExportOpen);
  const { data: profiles = [] } = useProfiles();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ErrorPayload | null>(null);
  const [result, setResult] = useState<ExportConnectionsResult | null>(null);

  // Everything starts ticked each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setSelected(new Set(profiles.map((p) => p.id)));
    setResult(null);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const chosen = useMemo(() => profiles.filter((p) => selected.has(p.id)), [profiles, selected]);
  const withPaths = chosen.filter((p) => machinePaths(p).length > 0).length;
  const allOn = profiles.length > 0 && chosen.length === profiles.length;

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.exportConnections(exportIds(profiles, selected));
      if (res) setResult(res);
    } catch (e) {
      setError(asError(e));
    } finally {
      setSaving(false);
    }
  };

  const close = () => setOpen(false);

  const footer = result ? (
    <Button variant="primary" onClick={close}>
      Done
    </Button>
  ) : (
    <>
      <Button variant="ghost" onClick={close} disabled={saving}>
        Cancel
      </Button>
      <Button variant="primary" onClick={() => void save()} loading={saving} disabled={chosen.length === 0}>
        Export {chosen.length > 0 ? chosen.length : ""} connection{chosen.length === 1 ? "" : "s"}…
      </Button>
    </>
  );

  return (
    <Dialog open={open} onClose={close} title="Export connections" width="max-w-2xl" footer={footer}>
      {result ? (
        <div className="space-y-3">
          <Notice tone={result.leftOut.length ? "warn" : "ok"}>
            Wrote {result.exported} connection{result.exported === 1 ? "" : "s"} to <span className="break-all font-mono text-[11.5px]">{result.path}</span>. To use the file, open Import connections in VibeLens and choose it.
          </Notice>
          {result.leftOut.length > 0 && (
            <ul className="space-y-1 text-[12px]">
              {result.leftOut.map((s) => (
                <li key={s.name}>
                  <span className="text-fg">{s.name}</span>: <span className="text-muted">{s.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <Notice tone="info">
            The file holds connection settings only. Passwords, tokens, key passphrases and anything else kept in your keychain are never written, so whoever imports it enters their own. User names, AWS profile names and Secrets Manager ARNs are included.
          </Notice>
          {profiles.length === 0 ? (
            <p className="py-4 text-[12px] text-muted">There are no connections to export yet.</p>
          ) : (
            <div className="rounded-lg border border-border">
              <label className="flex items-center gap-2 border-b border-border px-3 py-2 text-[12.5px] font-medium">
                <input type="checkbox" aria-label="Select all connections" checked={allOn} onChange={(e) => setSelected(e.target.checked ? new Set(profiles.map((p) => p.id)) : new Set())} />
                All connections
                <span className="ml-auto text-[11px] font-normal text-muted">
                  {chosen.length} of {profiles.length} selected
                </span>
              </label>
              <ul className="max-h-[45vh] overflow-y-auto">
                {profiles.map((p) => {
                  const paths = machinePaths(p);
                  return (
                    <li key={p.id} className="border-b border-border/60 last:border-b-0">
                      <label className="flex items-center gap-2 px-3 py-1.5">
                        <input type="checkbox" aria-label={`Export ${p.name}`} checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                        <span className="truncate text-[12.5px]">{p.name}</span>
                        <Badge>{ENGINE_SHORT[p.engine]}</Badge>
                        <EnvBadge env={p.environment} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{profileTarget(p)}</span>
                        {paths.length > 0 && (
                          <span title={`Uses files on this machine:\n${paths.join("\n")}`} className="shrink-0 text-muted">
                            <FileKey2 className="size-3.5" />
                          </span>
                        )}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {withPaths > 0 && (
            <Notice tone="warn">
              {withPaths} of the selected connections use{withPaths === 1 ? "s" : ""} a key or certificate file. The path is exported, the file is not: on another machine the path has to be changed to where that file is there.
            </Notice>
          )}
          <ErrorBox error={error} />
        </div>
      )}
    </Dialog>
  );
}
