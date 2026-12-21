// Typed wrappers over every Tauri command in src-tauri/src/lib.rs.
// Components MUST go through these (or the hooks built on them), never raw `invoke`.
import { Channel, invoke } from "@tauri-apps/api/core";
import type * as T from "./types";

/** Narrow an unknown thrown value into an ErrorPayload. */
export function asError(e: unknown): T.ErrorPayload {
  if (e && typeof e === "object" && "code" in e && "message" in e) return e as T.ErrorPayload;
  return { code: "other", message: e instanceof Error ? e.message : String(e) };
}

export const api = {
  // app
  appInfo: () => invoke<T.AppInfo>("app_info"),
  /** `engine` "mysql" classifies with MySQL's own lexer and rules; anything else uses PostgreSQL's. */
  sqlClassify: (sql: string, engine?: T.EngineKind) => invoke<T.SqlClassification>("sql_classify", { sql, engine: engine ?? null }),
  /** Number of tabs with unsaved changes; Rust guards window close / quit while it is > 0. */
  appSetUnsaved: (count: number) => invoke<void>("app_set_unsaved", { count }),
  /** Number of tabs with an open transaction; the same guard asks before quitting while it is > 0. */
  appSetOpenTransactions: (count: number) => invoke<void>("app_set_open_transactions", { count }),

  // profiles
  listProfiles: () => invoke<T.ConnectionProfile[]>("list_profiles"),
  /** password / sshSecret: undefined = keep, "" = delete, value = store in OS keychain */
  /** icebergSecret: REST bearer token / OAuth2 client secret / SQL-catalog DB password.
   *  s3Keys: static S3 keys for storage kind "s3Static".
   *  engineSecret: Trino / Spark (Livy) password or bearer token. Same keep/delete semantics as password.
   *  confirmed: the user typed the connection name to turn personal-data masking off. Without it Rust
   *  refuses that change with `confirm_required`. */
  saveProfile: (
    profile: T.ConnectionProfile,
    password?: string,
    sshSecret?: string,
    icebergSecret?: string,
    s3Keys?: { accessKeyId: string; secretAccessKey: string },
    forgetHostKey?: boolean,
    engineSecret?: string,
    confirmed?: boolean,
  ) =>
    invoke<T.ConnectionProfile>("save_profile", {
      confirmed: confirmed ?? null,
      forgetHostKey,
      profile,
      password: password ?? null,
      sshSecret: sshSecret ?? null,
      icebergSecret: icebergSecret ?? null,
      s3AccessKeyId: s3Keys?.accessKeyId ?? null,
      s3SecretAccessKey: s3Keys?.secretAccessKey ?? null,
      engineSecret: engineSecret ?? null,
    }),
  deleteProfile: (id: string) => invoke<void>("delete_profile", { id }),
  /** Never stores anything. An unpinned SSH host comes back as `ok: false` with `hostKey` set. */
  /** `engineSecret`: a Trino / Spark password or token typed in the form; without it the stored one is used. */
  testConnection: (profile: T.ConnectionProfile, password?: string, engineSecret?: string) =>
    invoke<T.TestResult>("test_connection", { profile, password: password ?? null, engineSecret: engineSecret ?? null }),
  /**
   * Pins the host key an SSH server presented, on the saved profile. Call it only from the user's
   * "trust" action. Rust refuses when the profile's tunnel no longer points at that host and port,
   * or already has a different pin.
   */
  trustHostKey: (profileId: string, key: T.PresentedHostKey) =>
    invoke<T.ConnectionProfile>("trust_host_key", { profileId, host: key.host, port: key.port, fingerprint: key.fingerprint }),

  // import from other tools (no secrets are ever imported)
  importScan: () => invoke<T.ImportReport[]>("import_scan"),
  /** Native open dialog; null when cancelled. */
  importChooseFile: () => invoke<T.ImportReport | null>("import_choose_file"),
  importText: (text: string) => invoke<T.ImportReport>("import_text", { text }),
  /** Writes the chosen connections (null: all) to a file the user picks. Rust reads the profiles
   *  and builds the file; the vault is never read, so no secret is written. null = cancelled. */
  /** Files connections under a sidebar folder (null: out of any folder). Only the folder changes. */
  setProfileFolder: (ids: string[], folder: string | null) => invoke<T.ConnectionProfile[]>("set_profile_folder", { ids, folder }),
  exportConnections: (ids: string[] | null) => invoke<T.ExportConnectionsResult | null>("export_connections", { ids }),
  importSave: (selections: { profile: T.ConnectionProfile; source: T.ImportSource | null }[]) =>
    invoke<T.ImportSaveResult>("import_save", { selections }),

  /** Which keychain entries exist for a profile (never the secrets). */
  profileSecretStatus: (id: string) => invoke<T.SecretStatus>("profile_secret_status", { id }),

  // connections
  connect: (profileId: string) => invoke<T.ConnectionStatus>("connect", { profileId }),
  disconnect: (profileId: string) => invoke<void>("disconnect", { profileId }),
  connectionStatus: () => invoke<T.ConnectionStatus[]>("connection_status"),

  // postgres
  pgListDatabases: (profileId: string) => invoke<T.DatabaseInfo[]>("pg_list_databases", { profileId }),
  pgListSchemas: (profileId: string, database: string | null) =>
    invoke<T.SchemaInfo[]>("pg_list_schemas", { profileId, database }),
  pgListObjects: (profileId: string, database: string | null, schema: string) =>
    invoke<T.SchemaObject[]>("pg_list_objects", { profileId, database, schema }),
  pgListPartitions: (profileId: string, database: string | null, schema: string, table: string) =>
    invoke<T.PartitionListing>("pg_list_partitions", { profileId, database, schema, table }),
  pgDescribeTable: (profileId: string, database: string | null, schema: string, table: string) =>
    invoke<T.TableDescription>("pg_describe_table", { profileId, database, schema, table }),
  /**
   * Streams QueryEvents to `onEvent`. Resolves with the queryId as soon as execution starts.
   * Rejects with code "confirm_required" on prod writes unless `confirmed` is true.
   */
  pgExecute: (args: {
    profileId: string;
    database: string | null;
    sql: string;
    options?: Partial<T.ExecOptions>;
    confirmed?: boolean;
    /** The SQL tab the run comes from, so its session can be kept while a transaction is open. */
    tab?: T.PgTabArgs;
    onEvent: (ev: T.QueryEvent) => void;
  }) => {
    const ch = new Channel<T.QueryEvent>();
    ch.onmessage = args.onEvent;
    const options: T.ExecOptions = { readOnly: false, maxRows: 100_000, pageSize: 500, timeoutMs: null, ...args.options };
    return invoke<string>("pg_execute", {
      profileId: args.profileId,
      database: args.database,
      sql: args.sql,
      options,
      confirmed: args.confirmed ?? false,
      tab: args.tab ?? null,
      onEvent: ch,
    });
  },
  pgCancel: (queryId: string) => invoke<void>("pg_cancel", { queryId }),

  // import a CSV or Parquet file into a table
  /** Native Open dialog; null if cancelled. The path stays in Rust. */
  dataImportPick: () => invoke<T.PickedImportFile | null>("data_import_pick"),
  /** Reads the whole file once: columns, inferred types, first rows, row count. */
  dataImportInspect: (token: string, csv: T.ImportCsvOptions | null) => invoke<T.ImportInspection>("data_import_inspect", { token, csv }),
  /** The SQL an import would run (validated in Rust), for review. Runs nothing. */
  pgImportSql: (plan: T.ImportPlan) => invoke<T.ImportSql>("pg_import_sql", { plan }),
  /**
   * Loads the file in one transaction; resolves with the run id (cancel with pgCancel). Rejects with
   * "confirm_required" on a production connection unless `confirmed`, like any other write.
   */
  pgImportRun: (args: {
    profileId: string;
    database: string | null;
    token: string;
    csv: T.ImportCsvOptions | null;
    plan: T.ImportPlan;
    confirmed?: boolean;
    onEvent: (ev: T.ImportEvent) => void;
  }) => {
    const ch = new Channel<T.ImportEvent>();
    ch.onmessage = args.onEvent;
    return invoke<string>("pg_import_run", {
      profileId: args.profileId,
      database: args.database,
      token: args.token,
      csv: args.csv,
      plan: args.plan,
      readOnly: false,
      confirmed: args.confirmed ?? false,
      onEvent: ch,
    });
  },
  /** What the SQL tab `key` holds on this connection. Never connects. */
  pgTabStatus: (profileId: string, database: string | null, key: string) => invoke<T.TabTx>("pg_tab_status", { profileId, database, key }),
  /** Commits or rolls back the tab's open transaction. A commit on production needs `confirmed`. */
  pgTabEnd: (args: { profileId: string; database: string | null; key: string; commit: boolean; confirmed?: boolean }) =>
    invoke<T.TabTx>("pg_tab_end", { profileId: args.profileId, database: args.database, key: args.key, commit: args.commit, confirmed: args.confirmed ?? false }),
  /** Sent once when the UI starts: `keys` are the tabs that exist. Sessions kept for any other tab are released. */
  pgTabsSweep: (keys: string[]) => invoke<number>("pg_tabs_sweep", { keys }),
  /** The tab is closing or leaving the connection: its kept session is released (an open transaction is rolled back). */
  pgTabRelease: (profileId: string, database: string | null, key: string) => invoke<void>("pg_tab_release", { profileId, database, key }),
  /** Tables + columns + indexes + FKs for a database (optionally one schema). Cache it: see lib/schemaCache.ts. */
  pgSchemaMetadata: (profileId: string, database: string | null, schema?: string | null, maxTables?: number) =>
    invoke<T.SchemaMetadata>("pg_schema_metadata", { profileId, database, schema: schema ?? null, maxTables: maxTables ?? null }),

  // iceberg
  iceListNamespaces: (profileId: string, parent: string[] | null = null) =>
    invoke<T.IcebergNamespace[]>("ice_list_namespaces", { profileId, parent }),
  iceListTables: (profileId: string, namespace: string[]) => invoke<T.IcebergTableRef[]>("ice_list_tables", { profileId, namespace }),
  iceDescribeTable: (profileId: string, namespace: string[], name: string) =>
    invoke<T.IcebergTableInfo>("ice_describe_table", { profileId, namespace, name }),
  /** Catalog shaped like Postgres SchemaMetadata (schema = namespace joined with "."), for autocomplete. */
  iceSchemaMetadata: (profileId: string, namespace: string[] | null = null, maxTables?: number) =>
    invoke<T.SchemaMetadata>("ice_schema_metadata", { profileId, namespace, maxTables: maxTables ?? null }),
  /** Same streaming contract as pgExecute; cancel with pgCancel(queryId). */
  iceExecute: (args: {
    profileId: string;
    sql: string;
    options?: Partial<T.ExecOptions>;
    confirmed?: boolean;
    onEvent: (ev: T.QueryEvent) => void;
  }) => {
    const ch = new Channel<T.QueryEvent>();
    ch.onmessage = args.onEvent;
    const options: T.ExecOptions = { readOnly: false, maxRows: 100_000, pageSize: 500, timeoutMs: null, ...args.options };
    return invoke<string>("ice_execute", { profileId: args.profileId, sql: args.sql, options, confirmed: args.confirmed ?? false, onEvent: ch });
  },
  /** Always rejects with code "confirm_required" unless confirmed: it permanently removes time-travel history. */
  iceExpireSnapshots: (profileId: string, namespace: string[], name: string, opts: { olderThanMs?: number; retainLast?: number; confirmed?: boolean }) =>
    invoke<T.ExpireSnapshotsResult>("ice_expire_snapshots", {
      profileId,
      namespace,
      name,
      olderThanMs: opts.olderThanMs ?? null,
      retainLast: opts.retainLast ?? null,
      confirmed: opts.confirmed ?? false,
    }),

  // redshift (Data API). `database` null = the profile's database.
  rsListDatabases: (profileId: string) => invoke<string[]>("rs_list_databases", { profileId }),
  rsListSchemas: (profileId: string, database: string | null) => invoke<string[]>("rs_list_schemas", { profileId, database }),
  rsListTables: (profileId: string, database: string | null, schema: string) =>
    invoke<T.RedshiftTableRef[]>("rs_list_tables", { profileId, database, schema }),
  rsDescribeTable: (profileId: string, database: string | null, schema: string, name: string) =>
    invoke<T.RedshiftColumn[]>("rs_describe_table", { profileId, database, schema, name }),
  /** Catalog in the Postgres SchemaMetadata shape, for autocomplete. */
  rsSchemaMetadata: (profileId: string, database: string | null, maxTables?: number) =>
    invoke<T.SchemaMetadata>("rs_schema_metadata", { profileId, database, maxTables: maxTables ?? null }),
  /** Same streaming contract as iceExecute; cancel with pgCancel(queryId). */
  rsExecute: (args: {
    profileId: string;
    database: string | null;
    sql: string;
    options?: Partial<T.ExecOptions>;
    confirmed?: boolean;
    onEvent: (ev: T.QueryEvent) => void;
  }) => {
    const ch = new Channel<T.QueryEvent>();
    ch.onmessage = args.onEvent;
    const options: T.ExecOptions = { readOnly: false, maxRows: 100_000, pageSize: 500, timeoutMs: null, ...args.options };
    return invoke<string>("rs_execute", { profileId: args.profileId, sql: args.sql, database: args.database, options, confirmed: args.confirmed ?? false, onEvent: ch });
  },

  // mysql. Objects carry `schema` = their database.
  myListDatabases: (profileId: string) => invoke<string[]>("my_list_databases", { profileId }),
  myListObjects: (profileId: string, database: string) => invoke<T.SchemaObject[]>("my_list_objects", { profileId, database }),
  myDescribeTable: (profileId: string, database: string, table: string) =>
    invoke<T.TableDescription>("my_describe_table", { profileId, database, table }),
  /** `database` null = the profile's database. */
  mySchemaMetadata: (profileId: string, database: string | null, maxTables?: number) =>
    invoke<T.SchemaMetadata>("my_schema_metadata", { profileId, database, maxTables: maxTables ?? null }),
  /** Same streaming contract as pgExecute; cancel with pgCancel(queryId) (KILL QUERY on the server). */
  myExecute: (args: {
    profileId: string;
    database: string | null;
    sql: string;
    options?: Partial<T.ExecOptions>;
    confirmed?: boolean;
    onEvent: (ev: T.QueryEvent) => void;
  }) => {
    const ch = new Channel<T.QueryEvent>();
    ch.onmessage = args.onEvent;
    const options: T.ExecOptions = { readOnly: false, maxRows: 100_000, pageSize: 500, timeoutMs: null, ...args.options };
    return invoke<string>("my_execute", { profileId: args.profileId, database: args.database, sql: args.sql, options, confirmed: args.confirmed ?? false, onEvent: ch });
  },

  // files
  /** Native Save dialog, then writes the file. Resolves to the saved path, or null if cancelled. */
  exportFile: (suggestedName: string, contents: string) => invoke<string | null>("export_file", { suggestedName, contents }),
  /**
   * Writes the rows the grid holds as a Parquet file (encoded in Rust) where the user chooses; null if
   * cancelled. The rows are sent as they are, masked markers included: Rust never has the real values.
   */
  exportParquet: (suggestedName: string, columns: T.ColumnMeta[], rows: T.Cell[][]) =>
    invoke<T.ParquetExported | null>("export_parquet", { suggestedName, columns, rows }),

  // valkey
  vkServerInfo: (profileId: string) => invoke<T.ValkeyServerInfo>("vk_server_info", { profileId }),
  vkListDbs: (profileId: string) => invoke<T.ValkeyDbInfo[]>("vk_list_dbs", { profileId }),
  vkScan: (profileId: string, db: number, pattern = "*", cursor = "0", count?: number) =>
    invoke<T.ScanPage>("vk_scan", { profileId, db, pattern, cursor, count: count ?? null }),
  vkGetValue: (profileId: string, db: number, key: string, maxItems?: number) =>
    invoke<T.ValkeyValue>("vk_get_value", { profileId, db, key, maxItems: maxItems ?? null }),
  vkCommand: (profileId: string, db: number, argv: string[], allowWrite = false, confirmed = false) =>
    invoke<T.CommandOutcome>("vk_command", { profileId, db, argv, allowWrite, confirmed }),

  // aws
  awsListProfiles: () => invoke<T.AwsProfileSummary[]>("aws_list_profiles"),
  awsSsoStart: (startUrl: string, region: string) => invoke<T.DeviceLoginStart>("aws_sso_start", { startUrl, region }),
  awsSsoComplete: (loginId: string) => invoke<T.SsoSessionInfo>("aws_sso_complete", { loginId }),
  awsSsoSessions: () => invoke<T.SsoSessionInfo[]>("aws_sso_sessions"),
  awsSsoListAccounts: (startUrl: string) => invoke<T.SsoAccount[]>("aws_sso_list_accounts", { startUrl }),
  awsSsoListRoles: (startUrl: string, accountId: string) =>
    invoke<T.SsoRole[]>("aws_sso_list_roles", { startUrl, accountId }),

  // agent
  agentListProviders: () => invoke<T.ProviderSummary[]>("agent_list_providers"),
  /** apiKey: undefined = keep, "" = delete */
  agentSaveProvider: (config: T.ProviderConfig, apiKey?: string) =>
    invoke<void>("agent_save_provider", { config, apiKey: apiKey ?? null }),
  agentDeleteProvider: (id: string) => invoke<void>("agent_delete_provider", { id }),
  agentStartTurn: (args: {
    sessionId: string;
    providerId: string;
    prompt: string;
    context: T.AgentContext;
    onEvent: (ev: T.AgentEvent) => void;
  }) => {
    const ch = new Channel<T.AgentEvent>();
    ch.onmessage = args.onEvent;
    return invoke<string>("agent_start_turn", {
      sessionId: args.sessionId,
      providerId: args.providerId,
      prompt: args.prompt,
      context: args.context,
      onEvent: ch,
    });
  },
  agentResolveApproval: (sessionId: string, callId: string, decision: T.ApprovalDecision) =>
    invoke<void>("agent_resolve_approval", { sessionId, callId, decision }),
  agentCancel: (sessionId: string) => invoke<void>("agent_cancel", { sessionId }),
  agentReset: (sessionId: string) => invoke<void>("agent_reset", { sessionId }),

  // workspace
  wsList: () => invoke<T.WorkspaceFile[]>("ws_list"),
  wsRead: (path: string) => invoke<string>("ws_read", { path }),
  wsWrite: (path: string, contents: string) => invoke<void>("ws_write", { path, contents }),
  /** Native file picker, then copies the chosen files into the workspace. null = cancelled. Rust picks and checks every path. */
  wsImportFiles: () => invoke<T.WorkspaceImportOutcome | null>("ws_import_files"),
  /** Shows the workspace folder in the system file manager. */
  wsReveal: () => invoke<void>("ws_reveal"),
};

export type Api = typeof api;
