// Which connection and database a tab is bound to, as the tab strip shows it.
import type { ConnectionProfile } from "../../ipc/types";
import type { WorkspaceTab } from "../../store/useWorkspaceStore";

export interface TabIdentity {
  /** Connection name, or "" when the tab has no connection (or it was deleted). */
  connection: string;
  /** The database the tab runs against, or "" when the engine has none to name. */
  database: string;
  /** `connection / database`, for the second line of the tab and its tooltip. */
  where: string;
  isProd: boolean;
}

/**
 * The database is the tab's own when it has one, else the connection's default: a worksheet opened
 * on a connection without choosing a database still runs somewhere, and the tab should say where.
 * A Valkey console names its logical database (`db 0`).
 */
export function tabIdentity(tab: Pick<WorkspaceTab, "kind" | "database" | "valkeyDb">, profile: ConnectionProfile | null | undefined): TabIdentity {
  if (!profile) return { connection: "", database: "", where: "", isProd: false };
  const database =
    tab.kind === "valkey" || profile.engine === "valkey"
      ? `db ${tab.valkeyDb ?? 0}`
      : (tab.database?.trim() || (profile.engine === "redshift" ? profile.redshift?.database : profile.database)?.trim() || "");
  const connection = profile.name || "(unnamed)";
  return { connection, database, where: database ? `${connection} / ${database}` : connection, isProd: profile.environment === "prod" };
}

/** The tooltip: what the tab is, then where it runs, with production spelled out. */
export function tabTooltip(noun: string, label: string, id: TabIdentity): string {
  const first = `${noun}: ${label}`;
  if (!id.where) return first;
  return `${first}\n${id.where}${id.isProd ? "\nProduction connection" : ""}`;
}
