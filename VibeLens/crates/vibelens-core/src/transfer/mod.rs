//! Moving tabular data between results and files.
//!
//! * [`parquet_export`] — a result set, as the grid holds it, written as a Parquet file.
//! * [`source`] — a CSV or Parquet file picked for import, read as rows of text values
//!   (the load itself is the engine's: `pg::PgHandle::import_file`).
//!
//! Parquet needs Arrow, which only the `iceberg` feature brings in (through `datafusion`).
//! Without it [`PARQUET_SUPPORTED`] is `false` and the UI hides the option.

use crate::error::Result;
use crate::model::{Cell, ColumnMeta};

#[cfg(feature = "iceberg")]
mod parquet_export;
#[cfg(feature = "iceberg")]
mod parquet_source;
pub mod source;

pub use source::{
    CsvOptions, FileFormat, Inspection, MAX_IMPORT_COLUMNS, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_ROWS,
    PREVIEW_ROWS, SourceColumn, TextRow, format_of, inspect, read_rows,
};

/// Whether this build can write Parquet (the `iceberg` feature is on).
pub const PARQUET_SUPPORTED: bool = cfg!(feature = "iceberg");

/// What a masked value becomes in a file. The same text the CSV and JSON exports use
/// (`MASKED_PLACEHOLDER` in the webview), so nothing about the value leaves.
pub const MASKED_PLACEHOLDER: &str = "‹masked›";

/// Most rows one Parquet export holds. A result in the grid is capped far below this; the
/// bound is here because the rows arrive from the webview.
pub const MAX_EXPORT_ROWS: usize = 5_000_000;
/// Most columns one Parquet export holds (PostgreSQL's own limit for a result is 1664).
pub const MAX_EXPORT_COLUMNS: usize = 2_000;

/// How one column was written, so the UI can say what happened to it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedColumn {
    /// The name in the file (made unique when the result repeats a name).
    pub name: String,
    /// The Arrow type, as Arrow prints it: `Int64`, `Decimal128(12, 2)`, `Utf8`, ...
    pub arrow_type: String,
    /// The column's own type could not hold every value (a masked or oversized value, `NaN` in
    /// a numeric, `infinity` in a timestamp), so the whole column was written as text.
    pub as_text: bool,
}

/// A result encoded as one Parquet file.
#[derive(Debug)]
pub struct ParquetExport {
    pub bytes: Vec<u8>,
    pub columns: Vec<ExportedColumn>,
    pub rows: usize,
}

/// Encodes `rows` (cells exactly as the webview holds them) as a Parquet file.
///
/// The rows are what the grid shows: on a connection that masks personal data they already
/// hold `$masked` markers instead of values, and this function has no way to reach the real
/// ones. A marker is written as [`MASKED_PLACEHOLDER`], which makes its column text.
#[cfg(feature = "iceberg")]
pub fn result_to_parquet(columns: &[ColumnMeta], rows: &[Vec<Cell>]) -> Result<ParquetExport> {
    parquet_export::encode(columns, rows)
}

/// This build has no Arrow (the `iceberg` feature is off).
#[cfg(not(feature = "iceberg"))]
pub fn result_to_parquet(_columns: &[ColumnMeta], _rows: &[Vec<Cell>]) -> Result<ParquetExport> {
    Err(crate::error::CoreError::NotImplemented(
        "this build of VibeLens cannot write Parquet files",
    ))
}
