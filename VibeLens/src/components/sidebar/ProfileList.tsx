import { hasAccessTab, openAccessTab } from "../access/runAccess";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Ellipsis, FlaskConical, Folder, FolderOpen, Import, Layers, Plus, Share } from "lucide-react";
import { useUIStore } from "../../store/useUIStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useConnect, useConnectionStatuses, useDisconnect } from "../../hooks/useConnectionStatus";
import { PROFILES_KEY, useProfiles } from "../../hooks/useProfiles";
import { useTabActions } from "../../hooks/useTabActions";
import { api, asError } from "../../ipc/commands";
import type { ConnectionProfile, Environment } from "../../ipc/types";
import { cn } from "../../lib/cn";
import { Button, EnvBadge, ErrorBox, IconButton } from "../ui";
import { useMenu, type MenuEntry } from "../ui/Menu";
import { SkeletonRows, StatusDot } from "../ui/wsKit";
import { EngineIcon } from "../ui/EngineIcon";
import { ENGINE_NAME } from "../../lib/engines";
import { redshiftSummary } from "../connections/redshiftForm";
import { demoProfiles } from "./demoProfiles";
import { SectionHeader } from "./TreeRow";
import { FolderDialog, type FolderRequest } from "./FolderDialog";
import { ENV_ORDER, folderNames, folderOf, layoutConnections } from "./folders";

/** An empty worksheet bound to an Iceberg connection (the Postgres-only `newSqlTab` would drop the binding). */
function openIcebergBlankTab(profileId: string) {
  const tabs = useWorkspaceStore.getState().tabs;
  let n = 1;
  while (tabs.some((t) => t.title === `query-${n}.sql`)) n++;
  useWorkspaceStore.getState().openTab({ kind: "sql", title: `query-${n}.sql`, profileId, database: null, contents: "" });
}

function profileTitle(p: ConnectionProfile): string {
  if (p.engine === "redshift") return `${p.name} (${redshiftSummary(p.redshift).replace(/^Redshift/, ENGINE_NAME.redshift)})`;
  if (p.engine !== "iceberg" || !p.iceberg) return `${p.name} (${ENGINE_NAME[p.engine]}, ${p.host}:${p.port})`;
  const c = p.iceberg.catalog;
  const where = c.kind === "rest" || c.kind === "sql" ? c.uri : c.kind === "hms" ? c.address : c.kind === "s3Tables" ? c.tableBucketArn : `Glue ${c.aws.region}`;
  return `${p.name} (Apache Iceberg, ${where})`;
}

const GROUP_KEY = "vibelens.connections.groupByEnv";
const COLLAPSED_KEY = "vibelens.connections.collapsedEnvs";
// Which folders are closed is a view preference of this machine; the folders themselves are on the profiles.
const COLLAPSED_FOLDERS_KEY = "vibelens.connections.collapsedFolders";

function loadGroup(): boolean {
  try {
    return localStorage.getItem(GROUP_KEY) !== "0";
  } catch {
    return true;
  }
}

function loadCollapsed(): Environment[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is Environment => ENV_ORDER.includes(x as Environment)) : [];
  } catch {
    return [];
  }
}

function loadCollapsedFolders(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the choice just won't persist */
  }
}

export function ProfileList() {
  const { data: profiles, isLoading, error } = useProfiles();
  const { data: statuses } = useConnectionStatuses();
  const activeProfileId = useUIStore((s) => s.activeProfileId);
  const setActiveTarget = useUIStore((s) => s.setActiveTarget);
  const openWizard = useUIStore((s) => s.openWizard);
  const connect = useConnect();
  const disconnect = useDisconnect();
  const { newSqlTab, newValkeyConsole } = useTabActions();
  const { menuNode, openAt, openFrom } = useMenu();
  const qc = useQueryClient();
  const [grouped, setGrouped] = useState(loadGroup);
  const [collapsed, setCollapsed] = useState<Environment[]>(loadCollapsed);
  const [collapsedFolders, setCollapsedFolders] = useState<string[]>(loadCollapsedFolders);
  const [folderRequest, setFolderRequest] = useState<FolderRequest | null>(null);
  const [folderError, setFolderError] = useState<ReturnType<typeof asError> | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<ReturnType<typeof asError> | null>(null);

  /** Creates the two Docker demo connections (see scripts/dev-mac.sh) and refreshes the list. */
  const addDemoConnections = async () => {
    setDemoBusy(true);
    setDemoError(null);
    try {
      for (const d of demoProfiles()) await api.saveProfile(d.profile, d.password);
    } catch (e) {
      setDemoError(asError(e));
    } finally {
      setDemoBusy(false);
      await qc.invalidateQueries({ queryKey: PROFILES_KEY });
    }
  };

  const toggleGrouped = () => {
    setGrouped((g) => {
      save(GROUP_KEY, g ? "0" : "1");
      return !g;
    });
  };
  const toggleEnv = (env: Environment) => {
    setCollapsed((c) => {
      const next = c.includes(env) ? c.filter((e) => e !== env) : [...c, env];
      save(COLLAPSED_KEY, JSON.stringify(next));
      return next;
    });
  };
  const setAllCollapsed = (except: Environment | null) => {
    const next = ENV_ORDER.filter((e) => e !== except);
    save(COLLAPSED_KEY, JSON.stringify(next));
    setCollapsed(next);
  };

  const toggleFolder = (name: string) => {
    setCollapsedFolders((c) => {
      const next = c.includes(name) ? c.filter((f) => f !== name) : [...c, name];
      save(COLLAPSED_FOLDERS_KEY, JSON.stringify(next));
      return next;
    });
  };

  /** Files connections under `folder` (null: none). Rust changes only the folder of each stored profile. */
  const setFolder = async (ids: string[], folder: string | null) => {
    try {
      await api.setProfileFolder(ids, folder);
    } finally {
      await qc.invalidateQueries({ queryKey: PROFILES_KEY });
    }
  };
  /** For menu actions that have no dialog to show a failure in. */
  const setFolderNow = (ids: string[], folder: string | null) => {
    setFolderError(null);
    setFolder(ids, folder).catch((e) => setFolderError(asError(e)));
  };

  const folderMenu = (name: string, items: ConnectionProfile[]): MenuEntry[] => [
    {
      label: "Rename folder…",
      onSelect: () =>
        setFolderRequest({
          title: "Rename folder",
          description: `Renames “${name}” for the ${items.length === 1 ? "connection" : `${items.length} connections`} in it. Typing the name of another folder merges the two.`,
          confirmText: "Rename",
          initial: name,
          apply: (next) => setFolder(items.map((p) => p.id), next),
        }),
    },
    { label: "Remove folder (keeps its connections)", onSelect: () => setFolderNow(items.map((p) => p.id), null) },
  ];

  const stateOf = (id: string) => statuses?.find((s) => s.profileId === id)?.state ?? "disconnected";

  const menuFor = (p: ConnectionProfile): MenuEntry[] => {
    const st = stateOf(p.id);
    return [
      st === "connected" || st === "connecting"
        ? { label: "Disconnect", onSelect: () => disconnect.mutate(p.id) }
        : { label: "Connect", onSelect: () => connect.mutate(p.id) },
      "separator",
      p.engine === "postgres"
        ? { label: "New SQL tab", onSelect: () => newSqlTab({ profileId: p.id, database: null }) }
        : p.engine === "iceberg"
          ? { label: "New SQL tab", onSelect: () => openIcebergBlankTab(p.id) }
          : p.engine === "redshift" || p.engine === "mysql"
            ? { label: "New SQL tab", onSelect: () => newSqlTab({ profileId: p.id, database: null }) }
            : { label: "New Valkey console", onSelect: () => newValkeyConsole({ profileId: p.id }) },
      ...(hasAccessTab(p.engine) ? [{ label: "Roles & access", onSelect: () => openAccessTab(p.id, null) }] : []),
      "separator",
      { label: "Edit connection…", onSelect: () => openWizard(p.id) },
      "separator",
      {
        label: "Move to folder…",
        onSelect: () =>
          setFolderRequest({
            title: "Move to folder",
            description: `Files “${p.name}” under a folder in the Connections list.`,
            confirmText: "Move",
            initial: folderOf(p) ?? "",
            apply: (next) => setFolder([p.id], next),
          }),
      },
      ...(folderOf(p) ? [{ label: `Remove from “${folderOf(p)}”`, onSelect: () => setFolderNow([p.id], null) }] : []),
    ];
  };

  const renderRow = (p: ConnectionProfile, inFolder = false) => {
          const selected = p.id === activeProfileId;
          const st = stateOf(p.id);
          return (
            <div
              key={p.id}
              role="option"
              aria-selected={selected}
              tabIndex={0}
              title={profileTitle(p)}
              onClick={() => setActiveTarget(p.id, null)}
              onDoubleClick={() => st === "disconnected" || st === "error" ? connect.mutate(p.id) : undefined}
              onContextMenu={(e) => openAt(e, menuFor(p))}
              onKeyDown={(e) => {
                if (e.key === "Enter") setActiveTarget(p.id, null);
                if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) openFrom(e.currentTarget, menuFor(p));
              }}
              className={cn(
                "group relative flex h-8 cursor-default items-center gap-2 pr-1 outline-none",
                inFolder ? "pl-7" : "pl-3",
                selected ? "bg-accent/15" : "hover:bg-panel-2",
              )}
            >
              {selected && <span aria-hidden className="absolute inset-y-1 left-0 w-0.5 rounded-r bg-accent" />}
              <EngineIcon engine={p.engine} />
              <span className="min-w-0 flex-1 truncate text-[13px]">{p.name || "(unnamed)"}</span>
              <EnvBadge env={p.environment} />
              <StatusDot state={st} />
              <button
                type="button"
                aria-label={`Actions for ${p.name}`}
                aria-haspopup="menu"
                onClick={(e) => {
                  e.stopPropagation();
                  openFrom(e.currentTarget, menuFor(p), "right");
                }}
                className="flex size-6 shrink-0 items-center justify-center rounded text-muted opacity-0 hover:bg-border hover:text-fg focus-visible:opacity-100 group-hover:opacity-100"
              >
                <Ellipsis className="size-4" />
              </button>
            </div>
          );
  };

  const layout = layoutConnections(profiles ?? [], grouped);

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <SectionHeader
        title="Connections"
        count={profiles?.length}
        actions={
          <>
            <IconButton label={grouped ? "Stop grouping connections by environment" : "Group connections by environment (folders stay on top)"} onClick={toggleGrouped}>
              <Layers className={cn("size-4", grouped && "text-accent")} />
            </IconButton>
            <IconButton label="Import connections" onClick={() => useUIStore.getState().setImportOpen(true)}>
              <Import className="size-4" />
            </IconButton>
            <IconButton label="Export connections to a file (no passwords)" onClick={() => useUIStore.getState().setExportOpen(true)}>
              <Share className="size-4" />
            </IconButton>
            <IconButton label="New connection" onClick={() => openWizard()}>
              <Plus className="size-4" />
            </IconButton>
          </>
        }
      />
      <div role="listbox" aria-label="Connections" className="min-h-0 flex-1 overflow-y-auto py-1">
        {isLoading && <SkeletonRows rows={3} />}
        {error && (
          <div className="p-2">
            <ErrorBox error={asError(error)} />
          </div>
        )}
        {profiles && profiles.length === 0 && (
          <div className="flex flex-col items-start gap-2 px-3 py-3">
            <Button variant="primary" size="sm" onClick={() => openWizard()}>
              <Plus className="size-3.5" /> New connection
            </Button>
            <Button size="sm" onClick={() => useUIStore.getState().setImportOpen(true)}>
              <Import className="size-3.5" /> Import from DataGrip, DBeaver, …
            </Button>
            <div className="mt-1 w-full border-t border-border pt-3">
              <Button size="sm" loading={demoBusy} onClick={() => void addDemoConnections()}>
                <FlaskConical className="size-3.5" /> Add local demo connections
              </Button>
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                Postgres on port 55432 and Valkey on 56379, matching the Docker databases <span className="font-mono">scripts/dev-mac.sh</span> starts.
              </p>
              {demoError && (
                <div className="mt-2">
                  <ErrorBox error={demoError} />
                </div>
              )}
            </div>
          </div>
        )}
        {folderError && (
          <div className="p-2">
            <ErrorBox error={folderError} />
          </div>
        )}
        {layout.folders.map(({ name, items }) => {
          const open = !collapsedFolders.includes(name);
          return (
            <div key={`folder:${name}`}>
              <div
                role="button"
                tabIndex={0}
                aria-expanded={open}
                aria-label={`Folder ${name}, ${items.length} connection${items.length === 1 ? "" : "s"}`}
                onClick={() => toggleFolder(name)}
                onContextMenu={(e) => openAt(e, folderMenu(name, items))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleFolder(name);
                  }
                  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) openFrom(e.currentTarget, folderMenu(name, items));
                }}
                title="Click to expand or collapse. Right-click to rename or remove the folder."
                className="flex h-7 cursor-default items-center gap-1 pl-1.5 pr-2 text-[12px] font-medium outline-none hover:bg-panel-2"
              >
                {open ? <ChevronDown className="size-3.5 text-muted" /> : <ChevronRight className="size-3.5 text-muted" />}
                {open ? <FolderOpen className="size-3.5 shrink-0 text-muted" /> : <Folder className="size-3.5 shrink-0 text-muted" />}
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {/* A closed folder must not hide that production is inside it. */}
                {!open && items.some((p) => p.environment === "prod") && <EnvBadge env="prod" />}
                <span className="text-[11px] font-normal tabular-nums text-muted">{items.length}</span>
              </div>
              {open && items.map((p) => renderRow(p, true))}
            </div>
          );
        })}
        {!grouped && layout.folders.length > 0 && layout.unfiled.length > 0 && (
          <div className="flex h-7 items-center pl-3 pr-2 text-[11px] uppercase tracking-wide text-muted">Not in a folder</div>
        )}
        {!grouped && layout.unfiled.map((p) => renderRow(p))}
        {grouped && ENV_ORDER.map((env) => {
          const items = layout.unfiled.filter((p) => p.environment === env);
          if (items.length === 0) return null;
          const open = !collapsed.includes(env);
          return (
            <div key={env}>
              <div
                role="button"
                tabIndex={0}
                aria-expanded={open}
                onClick={(e) => (e.altKey ? setAllCollapsed(env) : toggleEnv(env))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleEnv(env);
                  }
                }}
                title="Click to expand or collapse. Alt-click shows only this group."
                className="flex h-7 cursor-default items-center gap-1 pl-1.5 pr-2 text-[11px] uppercase tracking-wide text-muted outline-none hover:bg-panel-2"
              >
                {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                <EnvBadge env={env} />
                <span className="ml-auto tabular-nums">{items.length}</span>
              </div>
              {open && items.map((p) => renderRow(p))}
            </div>
          );
        })}
      </div>
      {menuNode}
      <FolderDialog request={folderRequest} existing={folderNames(profiles ?? [])} onClose={() => setFolderRequest(null)} />
    </div>
  );
}
