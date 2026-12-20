use tauri::State;
use tauri::ipc::Channel;
use vibelens_core::connections::PgRun;
use vibelens_core::model::*;
use vibelens_core::pg::PgTab;
use vibelens_core::sql::StatementClass;
use vibelens_core::{CoreError, ErrorPayload};

use super::{CmdResult, err};
use crate::state::AppState;

#[tauri::command]
pub async fn pg_list_databases(
    state: State<'_, AppState>,
    profile_id: String,
) -> CmdResult<Vec<DatabaseInfo>> {
    let h = state.connections.pg(&profile_id, None).await.map_err(err)?;
    h.list_databases().await.map_err(err)
}

#[tauri::command]
pub async fn pg_list_schemas(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
) -> CmdResult<Vec<SchemaInfo>> {
    let h = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    h.list_schemas().await.map_err(err)
}

#[tauri::command]
pub async fn pg_list_objects(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    schema: String,
) -> CmdResult<Vec<SchemaObject>> {
    let h = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    h.list_objects(&schema).await.map_err(err)
}

/// Partitions (and pg_partman settings, when present) of one partitioned table.
#[tauri::command]
pub async fn pg_list_partitions(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    schema: String,
    table: String,
) -> CmdResult<PartitionListing> {
    let h = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    h.list_partitions(&schema, &table).await.map_err(err)
}

#[tauri::command]
pub async fn pg_describe_table(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    schema: String,
    table: String,
) -> CmdResult<TableDescription> {
    let h = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    h.describe_table(&schema, &table).await.map_err(err)
}

/// The SQL tab a run comes from (see [`PgTab`]).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabArgs {
    key: String,
    manual: bool,
    expect_open: bool,
    #[serde(default)]
    alongside: bool,
}

impl From<TabArgs> for PgTab {
    fn from(t: TabArgs) -> Self {
        PgTab {
            key: t.key,
            manual: t.manual,
            expect_open: t.expect_open,
            alongside: t.alongside,
        }
    }
}

/// What the SQL tab `key` holds on this connection: an open or aborted transaction, one that
/// was lost with its session, or nothing. Never opens a connection.
#[tauri::command]
pub fn pg_tab_status(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    key: String,
) -> TabTx {
    state
        .connections
        .pg_tab_status(&profile_id, database.as_deref(), &key)
}

/// Commits (`commit = true`) or rolls back the transaction the SQL tab `key` has open. On a
/// production connection a commit is a write and needs `confirmed = true`; a rollback discards
/// and needs nothing.
#[tauri::command]
pub async fn pg_tab_end(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    key: String,
    commit: bool,
    confirmed: Option<bool>,
) -> CmdResult<TabTx> {
    let profile = state.profiles.get(&profile_id).map_err(err)?;
    if commit && profile.environment == Environment::Prod && !confirmed.unwrap_or(false) {
        return Err(ErrorPayload::new(
            "confirm_required",
            format!(
                "Production write guard: {}",
                vibelens_core::pg::COMMIT_GUARD
            ),
        ));
    }
    state
        .connections
        .pg_tab_end(&profile_id, database.as_deref(), &key, commit)
        .await
        .map_err(|e| {
            // A commit can fail with a constraint message that quotes row values.
            if profile.pii_masking.is_masked() {
                err(vibelens_core::masking::scrub_error(e))
            } else {
                err(e)
            }
        })
}

/// The SQL tab `key` is closing or moving to another connection: the session it kept, if any,
/// is released, which rolls an open transaction back.
#[tauri::command]
pub fn pg_tab_release(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    key: String,
) {
    state
        .connections
        .pg_tab_release(&profile_id, database.as_deref(), &key);
}

/// The webview has just started (or been reloaded) and these are the tabs it has: whatever a
/// connection still holds for any other tab is released. A tab that was open before a reload
/// and was not restored can no longer release its session itself.
#[tauri::command]
pub fn pg_tabs_sweep(state: State<'_, AppState>, keys: Vec<String>) -> usize {
    state.connections.pg_tabs_sweep(&keys)
}

/// Streams results over `on_event`. Returns the query id immediately (use with `pg_cancel`).
/// Prod write-guard: on `environment = prod`, writes/DDL/unparseable SQL need `confirmed = true`
/// (UI shows a typed-confirmation dialog and resends).
// One parameter per IPC argument.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn pg_execute(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    sql: String,
    options: Option<ExecOptions>,
    confirmed: Option<bool>,
    tab: Option<TabArgs>,
    on_event: Channel<QueryEvent>,
) -> CmdResult<String> {
    let profile = state.profiles.get(&profile_id).map_err(err)?;
    let mut opts = options.unwrap_or_default();
    let tab = tab.map(PgTab::from);
    if let Some(reason) = pg_run_guard(
        profile.environment == Environment::Prod,
        confirmed.unwrap_or(false),
        &sql,
        opts.read_only,
        tab.as_ref(),
    ) {
        return Err(ErrorPayload::new(
            "confirm_required",
            format!("Production write guard: {reason}"),
        ));
    }

    let run = state.running_queries.start();
    let (query_id, cancel) = (run.id.clone(), run.cancel.clone());

    // Masking, and with it where the run goes: a run exempt from value masking is never sent
    // to a session the tab keeps. Both are decided here, from the stored profile.
    let holds = tab.as_ref().is_some_and(|t| {
        let st = state
            .connections
            .pg_tab_status(&profile_id, database.as_deref(), &t.key);
        st.busy || matches!(st.state, TxState::Open | TxState::Aborted)
    });
    let (masker, tab) = super::stream::pg_tab_masker(&profile, &sql, tab, holds, &mut opts);
    let tx = super::stream::forward_masked(masker, on_event);

    // Connecting is part of the run: the query id goes back at once, so Cancel works while the
    // connection is still being opened, and a connection that was lost is dialed again there.
    let connections = state.connections.clone();
    let qid = query_id.clone();
    tauri::async_runtime::spawn(async move {
        // Registered for as long as this task runs: the entry goes when the statement ends.
        let _run = run;
        let run = PgRun {
            profile_id: &profile_id,
            database: database.as_deref(),
            query_id: qid,
            sql: &sql,
            opts,
            tab,
        };
        connections.pg_execute_stream(run, cancel, tx).await;
    });
    Ok(query_id)
}

/// Why this run needs typed confirmation before it starts, or `None`. Only production
/// connections ask, and only once (`confirmed`).
///
/// The guard sees the user's text and nothing else: the BEGIN a manual-commit tab opens is
/// sent by the engine and is never part of `sql`. A COMMIT in a tab's run is a write here
/// even though the classifier calls it session control: it is the statement that makes the
/// tab's earlier writes permanent. That does not depend on what the tab holds right now,
/// which could change before the run starts (see `commit_guard_reason`).
pub(crate) fn pg_run_guard(
    prod: bool,
    confirmed: bool,
    sql: &str,
    read_only: bool,
    tab: Option<&PgTab>,
) -> Option<String> {
    if !prod || confirmed {
        return None;
    }
    prod_guard_reason(sql, read_only).or_else(|| vibelens_core::pg::commit_guard_reason(sql, tab?))
}

/// Why a statement on a prod connection needs typed confirmation, or `None` if it doesn't.
/// A READ ONLY transaction blocks ordinary writes, but NOT side-effecting functions
/// (`dblink_exec`, `lo_export`, `pg_terminate_backend`, advisory locks, …), which the classifier
/// reports as `Unknown`. So read-only runs are still classified on prod.
pub(crate) fn prod_guard_reason(sql: &str, read_only: bool) -> Option<String> {
    prod_guard_reason_on(None, sql, read_only)
}

/// [`prod_guard_reason`] for an Iceberg connection on `engine`: Trino and Spark SQL the
/// PostgreSQL parser cannot read is judged by the engine's own read-only check
/// (`remote::classify_on`), so ordinary reads do not hit the write guard.
pub(crate) fn prod_guard_reason_on(
    engine: Option<&vibelens_core::model::IcebergQueryEngine>,
    sql: &str,
    read_only: bool,
) -> Option<String> {
    let c = vibelens_core::remote::classify_on(engine, sql);
    let needs = if read_only {
        c.overall == StatementClass::Unknown
    } else {
        c.overall >= StatementClass::Write
    };
    needs.then_some(c.summary)
}

#[tauri::command]
pub async fn pg_cancel(state: State<'_, AppState>, query_id: String) -> CmdResult<()> {
    // Not found: no such run, or it has already ended or been cancelled.
    if state.running_queries.cancel(&query_id) {
        Ok(())
    } else {
        Err(CoreError::NotFound(format!("query {query_id}")).into())
    }
}

/// Whole-schema catalog (tables, columns, indexes, FKs) in one call. Powers editor
/// autocomplete, the command palette and ER diagrams. Capped at `max_tables` (default 2000).
#[tauri::command]
pub async fn pg_schema_metadata(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    schema: Option<String>,
    max_tables: Option<usize>,
) -> CmdResult<SchemaMetadata> {
    let h = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    h.schema_metadata(schema.as_deref(), max_tables.unwrap_or(2000))
        .await
        .map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(manual: bool, expect_open: bool, alongside: bool) -> PgTab {
        PgTab {
            key: "t".into(),
            manual,
            expect_open,
            alongside,
        }
    }

    /// What `pg_execute` asks before a run starts. There is no harness here that builds the
    /// command's `State` and `Channel`, so the decision is a function of its own.
    #[test]
    fn a_commit_in_a_tab_run_on_production_needs_confirmation() {
        let plain = tab(false, false, false);
        // Whatever the tab says it holds: the engine may come to hold a transaction for it
        // between this check and the run.
        for t in [&plain, &tab(true, false, false), &tab(false, true, false)] {
            let reason = pg_run_guard(true, false, "COMMIT", false, Some(t)).expect("guarded");
            assert!(reason.contains("permanent"), "{reason}");
            assert!(pg_run_guard(true, false, "select 1; end", false, Some(t)).is_some());
        }
        // Confirmed once, or not production: nothing to ask.
        assert!(pg_run_guard(true, true, "COMMIT", false, Some(&plain)).is_none());
        assert!(pg_run_guard(false, false, "COMMIT", false, Some(&plain)).is_none());
        // Rolling back discards. A read needs nothing.
        assert!(pg_run_guard(true, false, "ROLLBACK", false, Some(&plain)).is_none());
        assert!(pg_run_guard(true, false, "SELECT 1", false, Some(&plain)).is_none());
        // A run alongside has a session of its own; a run without a tab is not a tab's.
        assert!(
            pg_run_guard(true, false, "COMMIT", false, Some(&tab(false, false, true))).is_none()
        );
        assert!(pg_run_guard(true, false, "COMMIT", false, None).is_none());
        // Writes are guarded as they always were, tab or not.
        assert!(pg_run_guard(true, false, "UPDATE t SET n = 1", false, None).is_some());
        assert!(pg_run_guard(true, false, "UPDATE t SET n = 1", false, Some(&plain)).is_some());
    }
}
