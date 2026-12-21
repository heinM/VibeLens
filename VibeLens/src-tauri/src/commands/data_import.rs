//! Importing a CSV or Parquet file into a PostgreSQL table.
//!
//! The webview never names a path: the user picks the file in the native dialog, the path
//! stays in [`PickedFiles`], and the webview holds only a token for it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::mpsc;
use vibelens_core::pg::{ImportPlan, ImportSql, import_guard, import_sql};
use vibelens_core::transfer::{self, CsvOptions, Inspection};
use vibelens_core::{CoreError, ErrorPayload};

use super::{CmdResult, err};
use crate::state::AppState;

/// Files the user has picked for import in this run of the app, by token.
#[derive(Default)]
pub struct PickedFiles(Mutex<HashMap<String, PathBuf>>);

impl PickedFiles {
    /// Only the most recent picks are kept; an import dialog uses one at a time.
    const KEEP: usize = 8;

    fn add(&self, path: PathBuf) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= Self::KEEP {
            map.clear();
        }
        map.insert(token.clone(), path);
        token
    }

    fn get(&self, token: &str) -> CmdResult<PathBuf> {
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.get(token).cloned().ok_or_else(|| {
            err(CoreError::NotFound(
                "the picked file is no longer known; choose it again".into(),
            ))
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedFile {
    pub token: String,
    /// The file name only, for display.
    pub name: String,
}

/// Shows the native "Open" dialog for a CSV or Parquet file. `None` if the user cancelled.
#[tauri::command]
pub async fn data_import_pick(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<Option<PickedFile>> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file();
        dialog = if transfer::PARQUET_SUPPORTED {
            dialog.add_filter("CSV and Parquet", &["csv", "tsv", "txt", "parquet", "pq"])
        } else {
            dialog.add_filter("CSV", &["csv", "tsv", "txt"])
        };
        dialog.blocking_pick_file()
    })
    .await
    .map_err(|e| err(CoreError::Other(format!("open dialog failed: {e}"))))?;
    let Some(path) = picked else { return Ok(None) };
    let path = path.into_path().map_err(|e| {
        err(CoreError::Invalid(format!(
            "unsupported file location: {e}"
        )))
    })?;
    transfer::format_of(&path).map_err(err)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Some(PickedFile {
        token: state.picked_imports.add(path),
        name,
    }))
}

/// Reads the whole picked file once: columns, inferred types, the first rows, the row count.
#[tauri::command]
pub async fn data_import_inspect(
    state: State<'_, AppState>,
    token: String,
    csv: Option<CsvOptions>,
) -> CmdResult<Inspection> {
    let path = state.picked_imports.get(&token)?;
    let csv = csv.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || transfer::inspect(&path, &csv))
        .await
        .map_err(|e| err(CoreError::Other(format!("reading the file failed: {e}"))))?
        .map_err(err)
}

/// The statements an import would run, for the review step. Runs nothing.
#[tauri::command]
pub fn pg_import_sql(plan: ImportPlan) -> CmdResult<ImportSql> {
    import_sql(&plan).map_err(err)
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportEvent {
    Progress { rows: u64 },
    Finished { rows: u64, elapsed_ms: u64 },
    Failed { error: ErrorPayload },
}

/// Loads the picked file into a table, in one transaction. Returns the run id at once (cancel
/// with `pg_cancel`); progress and the outcome arrive on `on_event`.
///
/// An import is a write: refused on a read-only run, and on a production connection it needs
/// `confirmed = true` exactly as `pg_execute` does (`confirm_required`, typed confirmation).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pg_import_run(
    state: State<'_, AppState>,
    profile_id: String,
    database: Option<String>,
    token: String,
    csv: Option<CsvOptions>,
    plan: ImportPlan,
    read_only: Option<bool>,
    confirmed: Option<bool>,
    on_event: Channel<ImportEvent>,
) -> CmdResult<String> {
    let profile = state.profiles.get(&profile_id).map_err(err)?;
    let read_only = read_only.unwrap_or(false);
    let sql = import_sql(&plan).map_err(err)?;
    import_guard(
        profile.environment,
        &sql,
        read_only,
        confirmed.unwrap_or(false),
    )?;
    let path = state.picked_imports.get(&token)?;
    let handle = state
        .connections
        .pg(&profile_id, database.as_deref())
        .await
        .map_err(err)?;
    let run = state.running_queries.start();
    let query_id = run.id.clone();
    // A server error can quote a value from the file; on a masking connection it is scrubbed
    // like every other error text.
    let masked = profile.pii_masking.is_masked();

    let (tx, mut rx) = mpsc::channel::<u64>(64);
    let events = on_event.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(rows) = rx.recv().await {
            if events.send(ImportEvent::Progress { rows }).is_err() {
                break;
            }
        }
    });
    tauri::async_runtime::spawn(async move {
        // Registered for as long as this task runs, so `pg_cancel` finds it.
        let run = run;
        let t0 = Instant::now();
        let out = handle
            .import_file(
                path,
                csv.unwrap_or_default(),
                &plan,
                read_only,
                &run.cancel,
                &tx,
            )
            .await;
        let _ = on_event.send(match out {
            Ok(rows) => ImportEvent::Finished {
                rows,
                elapsed_ms: u64::try_from(t0.elapsed().as_millis()).unwrap_or(u64::MAX),
            },
            Err(e) => {
                let error = ErrorPayload::from(&e);
                ImportEvent::Failed {
                    error: if masked {
                        vibelens_core::masking::scrub_payload(error)
                    } else {
                        error
                    },
                }
            }
        });
    });
    Ok(query_id)
}
