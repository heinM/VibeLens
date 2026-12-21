// Pure helpers for exporting connections to a file and importing them back. What is written to
// the file is decided in Rust (crates/vibelens-core/src/import/vibelens.rs); this only describes
// connections in the two dialogs.
import type { ConnectionProfile } from "../../ipc/types";
import { redshiftSummary } from "./redshiftForm";

/** Where a connection points, the way people read it: `host:port/db`, a catalog address, a cluster. */
export function profileTarget(p: ConnectionProfile): string {
  if (p.engine === "redshift") return redshiftSummary(p.redshift);
  if (p.engine === "iceberg") {
    const c = p.iceberg?.catalog;
    if (!c) return "";
    return c.kind === "rest" || c.kind === "sql" ? c.uri : c.kind === "hms" ? c.address : c.kind === "s3Tables" ? c.tableBucketArn : `Glue ${c.aws.region}`;
  }
  const db = (p.engine === "postgres" || p.engine === "mysql") && p.database ? `/${p.database}` : "";
  return `${p.host}:${p.port}${db}`;
}

/** Key and certificate files a connection refers to. The paths are exported as they are, but they
 *  only exist on this machine: whoever imports the file has to point them at their own. */
export function machinePaths(p: ConnectionProfile): string[] {
  const out: string[] = [];
  const add = (path: string | null | undefined) => {
    if (path && path.trim() && !out.includes(path)) out.push(path);
  };
  add(p.tls.caCertPath);
  if (p.tunnel?.auth.kind === "privateKey") add(p.tunnel.auth.path);
  const engine = p.iceberg?.queryEngine;
  if (engine && (engine.kind === "trino" || engine.kind === "spark")) add(engine.caCertPath);
  const rs = p.redshift?.auth;
  if (rs?.kind === "entraBrowser") add(rs.pgproxy?.caCertPath);
  return out;
}

/** Ids to export: null means "all" (Rust then reads every profile itself). */
export function exportIds(profiles: ConnectionProfile[], selected: ReadonlySet<string>): string[] | null {
  const ids = profiles.filter((p) => selected.has(p.id)).map((p) => p.id);
  return ids.length === profiles.length ? null : ids;
}
