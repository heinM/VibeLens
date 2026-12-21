// Connection folders in the sidebar. The folder is a field of the profile (`folder`, stored by
// Rust in profiles.json), so it travels with an exported connections file. A folder is only a
// label: it exists for as long as a connection names it, and is created by moving a connection
// into a new name.
import type { ConnectionProfile, Environment } from "../../ipc/types";

/** Mirrors `MAX_FOLDER_CHARS` in crates/vibelens-core/src/model/profile.rs (Rust enforces it). */
export const MAX_FOLDER_CHARS = 60;

export const ENV_ORDER: Environment[] = ["prod", "staging", "test", "dev"];

/** The folder a profile is in, or null. Blank counts as none. */
export const folderOf = (p: Pick<ConnectionProfile, "folder">): string | null => p.folder?.trim() || null;

/** A typed folder name as it will be stored (trimmed, single spaces), and why it cannot be used, if so. */
export function checkFolderName(raw: string): { name: string; error: string | null } {
  const name = raw.split(/\s+/).filter(Boolean).join(" ");
  if (!name) return { name, error: "Type a folder name." };
  if ([...name].length > MAX_FOLDER_CHARS) return { name, error: `A folder name can be at most ${MAX_FOLDER_CHARS} characters.` };
  return { name, error: null };
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** Folder names in use, sorted the way the sidebar lists them. */
export function folderNames(profiles: readonly ConnectionProfile[]): string[] {
  return [...new Set(profiles.map(folderOf).filter((f): f is string => f !== null))].sort(byName);
}

export interface FolderGroup {
  name: string;
  items: ConnectionProfile[];
}

export interface ConnectionLayout {
  /** Folders first, by name. */
  folders: FolderGroup[];
  /** Connections in no folder, in list order. */
  unfiled: ConnectionProfile[];
}

/**
 * How the sidebar lists connections: folders at the top, then the connections in no folder (which
 * the caller groups by environment when that toggle is on, exactly as before folders existed).
 * Inside a folder there are no nested environment headers; with `byEnvironment` its connections are
 * ordered production first, and every row carries its environment badge.
 */
export function layoutConnections(profiles: readonly ConnectionProfile[], byEnvironment: boolean): ConnectionLayout {
  const order = (items: ConnectionProfile[]) =>
    byEnvironment ? [...items].sort((a, b) => ENV_ORDER.indexOf(a.environment) - ENV_ORDER.indexOf(b.environment)) : items;
  return {
    folders: folderNames(profiles).map((name) => ({ name, items: order(profiles.filter((p) => folderOf(p) === name)) })),
    unfiled: profiles.filter((p) => folderOf(p) === null),
  };
}
