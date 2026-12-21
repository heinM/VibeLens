//! Result cells → Arrow arrays → one Parquet file.
//!
//! The type of a column comes from its `ColumnMeta::type_name`. A column is written with that
//! type only when **every** value fits it; otherwise the whole column is written as text, so a
//! file never holds a guessed or altered value. That is also what happens to a column holding
//! a masked or oversized value: its marker becomes a fixed note, and a note is text.

use std::sync::Arc;

use base64::Engine as _;
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use datafusion::arrow::array::{
    ArrayRef, BinaryArray, BooleanArray, Date32Array, Decimal128Array, Float32Array, Float64Array,
    Int16Array, Int32Array, Int64Array, StringArray, TimestampMicrosecondArray,
};
use datafusion::arrow::datatypes::{DataType, Field, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::parquet::arrow::ArrowWriter;
use datafusion::parquet::basic::Compression;
use datafusion::parquet::file::properties::WriterProperties;
use serde_json::Value;

use super::{
    ExportedColumn, MASKED_PLACEHOLDER, MAX_EXPORT_COLUMNS, MAX_EXPORT_ROWS, ParquetExport,
};
use crate::error::{CoreError, Result};
use crate::masking::is_masked_cell;
use crate::model::{Cell, ColumnMeta, is_truncated_cell};

/// Rows per Arrow batch (and so per Parquet row group at most).
const BATCH_ROWS: usize = 50_000;
/// Decimal128 holds at most this many digits.
const MAX_DECIMAL_DIGITS: usize = 38;

/// What a result column's type name asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Int16,
    Int32,
    Int64,
    Float32,
    Float64,
    Bool,
    /// `numeric` without a known precision: decimal when every value fits one, else text.
    Numeric,
    Timestamp,
    TimestampTz,
    Date,
    Bytes,
    /// json / jsonb: the JSON source text.
    Json,
    Text,
}

/// PostgreSQL type names (`ColumnMeta::type_name` of the PostgreSQL engine), plus the spellings
/// MySQL, Redshift and the Iceberg engines use for the same types. Anything else is text.
fn kind_of(type_name: &str) -> Kind {
    let t = type_name.trim().to_ascii_lowercase();
    // `numeric(12,2)`, `varchar(20)`: the part before the bracket decides.
    let base = t.split('(').next().unwrap_or("").trim();
    match base {
        "int2" | "smallint" | "tinyint" => Kind::Int16,
        "int4" | "int" | "integer" | "mediumint" => Kind::Int32,
        "int8" | "bigint" | "oid" => Kind::Int64,
        "float4" | "real" | "float" => Kind::Float32,
        "float8" | "double precision" | "double" => Kind::Float64,
        "bool" | "boolean" => Kind::Bool,
        "numeric" | "decimal" => Kind::Numeric,
        "timestamp" | "timestamp without time zone" | "datetime" => Kind::Timestamp,
        "timestamptz" | "timestamp with time zone" => Kind::TimestampTz,
        "date" => Kind::Date,
        "bytea" | "blob" | "binary" | "varbinary" => Kind::Bytes,
        "json" | "jsonb" => Kind::Json,
        _ => Kind::Text,
    }
}

/// Whether `v` is, or holds at any depth, a `$masked` or `$truncated` marker.
fn holds_marker(v: &Value) -> bool {
    if is_masked_cell(v) || is_truncated_cell(v) {
        return true;
    }
    match v {
        Value::Array(a) => a.iter().any(holds_marker),
        Value::Object(m) => m.values().any(holds_marker),
        _ => false,
    }
}

/// The note that stands in for a value that was too large to load (as CSV and JSON exports do).
fn truncated_note(v: &Value) -> String {
    let t = &v["$truncated"];
    let bytes = t["bytes"].as_u64().unwrap_or(0);
    let what = match t["kind"].as_str() {
        Some("text") => " of text",
        Some("json") => " of JSON",
        Some("bytes") => " of binary data",
        _ => "",
    };
    format!("‹value not loaded in full: {bytes} bytes{what}›")
}

/// `v` with every marker inside it replaced by its note, so JSON text never carries one.
fn without_markers(v: &Value) -> Value {
    if is_masked_cell(v) {
        return Value::String(MASKED_PLACEHOLDER.into());
    }
    if is_truncated_cell(v) {
        return Value::String(truncated_note(v));
    }
    match v {
        Value::Array(a) => Value::Array(a.iter().map(without_markers).collect()),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| (k.clone(), without_markers(x)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn bytes_of(v: &Value) -> Option<Vec<u8>> {
    let m = v.as_object()?;
    if m.len() != 2 || !m.contains_key("len") {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(m.get("$bytes")?.as_str()?)
        .ok()
}

/// A cell as text, for a text column. `json` keeps a JSON string value quoted (the JSON source
/// text); everywhere else a string is itself. Binary is `\x` hex, as in the CSV export.
fn text_of(v: &Value, json: bool) -> Option<String> {
    Some(match v {
        Value::Null => return None,
        _ if is_masked_cell(v) => MASKED_PLACEHOLDER.to_string(),
        _ if is_truncated_cell(v) => truncated_note(v),
        Value::String(s) if !json => s.clone(),
        Value::Bool(b) if !json => b.to_string(),
        Value::Number(n) if !json => n.to_string(),
        Value::Object(_) if !json && bytes_of(v).is_some() => {
            format!("\\x{}", hex::encode(bytes_of(v).unwrap_or_default()))
        }
        other => without_markers(other).to_string(),
    })
}

fn text_array<'a>(cells: impl Iterator<Item = &'a Value>, json: bool) -> ArrayRef {
    Arc::new(cells.map(|c| text_of(c, json)).collect::<StringArray>())
}

fn as_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        // int8 arrives as a string so the webview does not round it.
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => match s.as_str() {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            _ => None,
        },
        _ => None,
    }
}

/// Microseconds since the epoch. With `tz` the text must carry an offset; without, it must not.
fn as_micros(v: &Value, tz: bool) -> Option<i64> {
    let s = v.as_str()?;
    if tz {
        return Some(DateTime::parse_from_rfc3339(s).ok()?.timestamp_micros());
    }
    ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"]
        .iter()
        .find_map(|f| NaiveDateTime::parse_from_str(s, f).ok())
        .map(|t| t.and_utc().timestamp_micros())
}

fn as_date32(v: &Value) -> Option<i32> {
    let d = NaiveDate::parse_from_str(v.as_str()?, "%Y-%m-%d").ok()?;
    let epoch = NaiveDate::from_ymd_opt(1970, 1, 1)?;
    i32::try_from(d.signed_duration_since(epoch).num_days()).ok()
}

/// `(digits before the point, digits after it)` of a plain decimal, or `None` for anything
/// else (`NaN`, an exponent, a currency sign).
fn decimal_shape(s: &str) -> Option<(usize, usize)> {
    let body = s.strip_prefix(['-', '+']).unwrap_or(s);
    let (int, frac) = body.split_once('.').unwrap_or((body, ""));
    let digits = |p: &str| p.bytes().all(|b| b.is_ascii_digit());
    if int.is_empty() || !digits(int) || !digits(frac) || (body.contains('.') && frac.is_empty()) {
        return None;
    }
    Some((int.trim_start_matches('0').len().max(1), frac.len()))
}

/// A `numeric` column as Decimal128, with the smallest precision and scale that hold every
/// value exactly. `None` when a value is not a plain decimal or more than 38 digits are needed.
fn decimal_array<'a>(cells: impl Iterator<Item = &'a Value> + Clone) -> Option<ArrayRef> {
    let (mut int, mut scale) = (1usize, 0usize);
    for c in cells.clone() {
        let s = match c {
            Value::Null => continue,
            Value::String(s) => s.as_str(),
            _ => return None,
        };
        let (i, f) = decimal_shape(s)?;
        int = int.max(i);
        scale = scale.max(f);
    }
    if int + scale > MAX_DECIMAL_DIGITS {
        return None;
    }
    let mut values = Vec::new();
    for c in cells {
        let Value::String(s) = c else {
            values.push(None);
            continue;
        };
        // Pad the fraction to the common scale, drop the point: the unscaled integer.
        let (i, f) = s.split_once('.').unwrap_or((s.as_str(), ""));
        let unscaled = format!("{i}{f}{}", "0".repeat(scale - f.len()));
        values.push(Some(unscaled.parse::<i128>().ok()?));
    }
    let (p, s) = (u8::try_from(int + scale).ok()?, i8::try_from(scale).ok()?);
    Some(Arc::new(
        Decimal128Array::from(values)
            .with_precision_and_scale(p, s)
            .ok()?,
    ))
}

/// The column with its own type, or `None` when some value does not fit it.
fn typed_array<'a>(kind: Kind, cells: impl Iterator<Item = &'a Value> + Clone) -> Option<ArrayRef> {
    /// Every cell through `f`; `None` as soon as a non-null cell has no value of that type.
    fn all<'a, T>(
        cells: impl Iterator<Item = &'a Value>,
        f: impl Fn(&Value) -> Option<T>,
    ) -> Option<Vec<Option<T>>> {
        cells
            .map(|c| {
                if c.is_null() {
                    Some(None)
                } else {
                    f(c).map(Some)
                }
            })
            .collect()
    }
    Some(match kind {
        Kind::Int16 => Arc::new(Int16Array::from(all(cells, |c| {
            as_i64(c).and_then(|n| i16::try_from(n).ok())
        })?)),
        Kind::Int32 => Arc::new(Int32Array::from(all(cells, |c| {
            as_i64(c).and_then(|n| i32::try_from(n).ok())
        })?)),
        Kind::Int64 => Arc::new(Int64Array::from(all(cells, as_i64)?)),
        // Narrowing to f32 is exact here: the value was an f32 before it became JSON.
        Kind::Float32 => Arc::new(Float32Array::from(all(cells, |c| {
            as_f64(c).map(|f| f as f32)
        })?)),
        Kind::Float64 => Arc::new(Float64Array::from(all(cells, as_f64)?)),
        Kind::Bool => Arc::new(BooleanArray::from(all(cells, Value::as_bool)?)),
        Kind::Numeric => decimal_array(cells)?,
        Kind::Timestamp => Arc::new(TimestampMicrosecondArray::from(all(cells, |c| {
            as_micros(c, false)
        })?)),
        Kind::TimestampTz => Arc::new(
            TimestampMicrosecondArray::from(all(cells, |c| as_micros(c, true))?)
                .with_timezone("UTC"),
        ),
        Kind::Date => Arc::new(Date32Array::from(all(cells, as_date32)?)),
        Kind::Bytes => {
            let v = all(cells, bytes_of)?;
            Arc::new(v.iter().map(|b| b.as_deref()).collect::<BinaryArray>())
        }
        Kind::Json | Kind::Text => return None,
    })
}

/// One batch column: `kind`'s own type when `typed`, else text.
fn column_array(kind: Kind, typed: bool, rows: &[Vec<Cell>], index: usize) -> Result<ArrayRef> {
    let cells = rows.iter().map(|r| r.get(index).unwrap_or(&Value::Null));
    if typed {
        return typed_array(kind, cells).ok_or_else(|| {
            CoreError::Other("a value changed type while the Parquet file was written".into())
        });
    }
    Ok(text_array(cells, kind == Kind::Json))
}

/// Names for the file: Parquet readers address columns by name, so an empty name gets one and
/// a repeated name a suffix (`id`, `id_2`), as the JSON export does.
fn unique_names(columns: &[ColumnMeta]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    columns
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let base = if c.name.is_empty() {
                format!("column_{}", i + 1)
            } else {
                c.name.clone()
            };
            let mut name = base.clone();
            let mut n = 2;
            while !seen.insert(name.clone()) {
                name = format!("{base}_{n}");
                n += 1;
            }
            name
        })
        .collect()
}

fn arrow_err(e: impl std::fmt::Display) -> CoreError {
    CoreError::Other(format!("cannot write the Parquet file: {e}"))
}

pub(super) fn encode(columns: &[ColumnMeta], rows: &[Vec<Cell>]) -> Result<ParquetExport> {
    if columns.is_empty() {
        return Err(CoreError::Invalid("the result has no columns".into()));
    }
    if columns.len() > MAX_EXPORT_COLUMNS {
        return Err(CoreError::Invalid(format!(
            "a Parquet export holds at most {MAX_EXPORT_COLUMNS} columns"
        )));
    }
    if rows.len() > MAX_EXPORT_ROWS {
        return Err(CoreError::Invalid(format!(
            "a Parquet export holds at most {MAX_EXPORT_ROWS} rows"
        )));
    }
    let names = unique_names(columns);

    // Decide each column's type from all of its values, before anything is written: a column
    // keeps its own type only when no cell holds a marker and every value fits.
    let mut plan = Vec::with_capacity(columns.len());
    let mut fields = Vec::with_capacity(columns.len());
    let mut report = Vec::with_capacity(columns.len());
    for (i, (col, name)) in columns.iter().zip(&names).enumerate() {
        let kind = kind_of(&col.type_name);
        let cells = || rows.iter().map(|r| r.get(i).unwrap_or(&Value::Null));
        let typed = if cells().any(holds_marker) {
            None
        } else {
            typed_array(kind, cells())
        };
        let data_type = typed
            .as_ref()
            .map_or(DataType::Utf8, |a| a.data_type().clone());
        report.push(ExportedColumn {
            name: name.clone(),
            arrow_type: data_type.to_string(),
            as_text: typed.is_none() && !matches!(kind, Kind::Text | Kind::Json),
        });
        fields.push(Field::new(name, data_type, true));
        plan.push((kind, typed.is_some()));
    }
    let schema = Arc::new(Schema::new(fields));

    let props = WriterProperties::builder()
        .set_compression(Compression::SNAPPY)
        .set_created_by(format!("VibeLens {}", env!("CARGO_PKG_VERSION")))
        .build();
    let mut bytes = Vec::new();
    let mut writer =
        ArrowWriter::try_new(&mut bytes, Arc::clone(&schema), Some(props)).map_err(arrow_err)?;
    // An empty result still gets a file with the schema.
    let mut chunks = rows.chunks(BATCH_ROWS).peekable();
    if chunks.peek().is_none() {
        writer
            .write(&RecordBatch::new_empty(Arc::clone(&schema)))
            .map_err(arrow_err)?;
    }
    for chunk in chunks {
        let arrays = plan
            .iter()
            .enumerate()
            .map(|(i, (kind, typed))| column_array(*kind, *typed, chunk, i))
            .collect::<Result<Vec<_>>>()?;
        let batch = RecordBatch::try_new(Arc::clone(&schema), arrays).map_err(arrow_err)?;
        writer.write(&batch).map_err(arrow_err)?;
    }
    writer.close().map_err(arrow_err)?;
    Ok(ParquetExport {
        bytes,
        columns: report,
        rows: rows.len(),
    })
}

#[cfg(test)]
mod tests {
    use datafusion::arrow::array::{Array, AsArray};
    use datafusion::arrow::datatypes::{
        Date32Type, Decimal128Type, Float64Type, Int16Type, Int32Type, Int64Type,
        TimestampMicrosecondType,
    };
    use datafusion::parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use serde_json::json;

    use super::*;
    use crate::masking::{Kind as PiiKind, masked_cell};
    use crate::model::{TruncatedKind, truncated_cell};

    fn col(name: &str, type_name: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.into(),
            type_name: type_name.into(),
            type_oid: 0,
        }
    }

    /// Reads a file back as one batch.
    fn read_back(bytes: Vec<u8>) -> RecordBatch {
        let reader = ParquetRecordBatchReaderBuilder::try_new(bytes::Bytes::from(bytes))
            .unwrap()
            .build()
            .unwrap();
        let batches: Vec<RecordBatch> = reader.map(|b| b.unwrap()).collect();
        let schema = batches[0].schema();
        datafusion::arrow::compute::concat_batches(&schema, &batches).unwrap()
    }

    #[test]
    fn every_supported_type_round_trips_with_nulls() {
        let columns = vec![
            col("i2", "int2"),
            col("i4", "int4"),
            col("i8", "int8"),
            col("f8", "float8"),
            col("b", "bool"),
            col("t", "text"),
            col("n", "numeric"),
            col("ts", "timestamp"),
            col("tz", "timestamptz"),
            col("d", "date"),
            col("raw", "bytea"),
            col("j", "jsonb"),
        ];
        let rows = vec![
            vec![
                json!(-7),
                json!(2_000_000_000),
                json!("9223372036854775807"),
                json!(1.5),
                json!(true),
                json!("héllo \"q\"\n✓"),
                json!("-12345.6789"),
                json!("2024-02-29T23:59:59.123456"),
                json!("2024-02-29T23:59:59.5+02:00"),
                json!("1969-12-31"),
                json!({"$bytes": "3q2+7w==", "len": 4}),
                json!({"a": [1, "x"], "b": null}),
            ],
            vec![Value::Null; 12],
            vec![
                json!(0),
                json!(0),
                json!("-1"),
                json!("NaN"),
                json!(false),
                json!(""),
                json!("7"),
                json!("0001-01-01T00:00:00"),
                json!("1970-01-01T00:00:00Z"),
                json!("2000-01-01"),
                json!({"$bytes": "", "len": 0}),
                json!("just a string"),
            ],
        ];
        let out = encode(&columns, &rows).unwrap();
        assert_eq!(out.rows, 3);
        assert!(out.columns.iter().all(|c| !c.as_text), "{:?}", out.columns);
        let types: Vec<&str> = out.columns.iter().map(|c| c.arrow_type.as_str()).collect();
        assert_eq!(
            types,
            [
                "Int16",
                "Int32",
                "Int64",
                "Float64",
                "Boolean",
                "Utf8",
                "Decimal128(9, 4)",
                "Timestamp(µs)",
                "Timestamp(µs, \"UTC\")",
                "Date32",
                "Binary",
                "Utf8"
            ]
        );

        let b = read_back(out.bytes);
        assert_eq!(b.num_rows(), 3);
        // The middle row is null in every column, and only there.
        for c in b.columns() {
            assert_eq!(c.null_count(), 1);
            assert!(c.is_null(1));
        }
        assert_eq!(b.column(0).as_primitive::<Int16Type>().value(0), -7);
        assert_eq!(
            b.column(1).as_primitive::<Int32Type>().value(0),
            2_000_000_000
        );
        assert_eq!(b.column(2).as_primitive::<Int64Type>().value(0), i64::MAX);
        assert_eq!(b.column(3).as_primitive::<Float64Type>().value(0), 1.5);
        assert!(b.column(3).as_primitive::<Float64Type>().value(2).is_nan());
        assert!(b.column(4).as_boolean().value(0));
        assert_eq!(b.column(5).as_string::<i32>().value(0), "héllo \"q\"\n✓");
        // An empty string stays an empty string, not null.
        assert_eq!(b.column(5).as_string::<i32>().value(2), "");
        assert!(!b.column(5).is_null(2));
        let n = b.column(6).as_primitive::<Decimal128Type>();
        assert_eq!((n.value(0), n.value(2)), (-123_456_789, 70_000));
        let ts = b.column(7).as_primitive::<TimestampMicrosecondType>();
        assert_eq!(ts.value(0), 1_709_251_199_123_456);
        // 23:59:59.5 at +02:00 is 21:59:59.5 UTC.
        let tz = b.column(8).as_primitive::<TimestampMicrosecondType>();
        assert_eq!(tz.value(0), 1_709_243_999_500_000);
        assert_eq!(tz.value(2), 0);
        assert_eq!(b.column(9).as_primitive::<Date32Type>().value(0), -1);
        assert_eq!(
            b.column(10).as_binary::<i32>().value(0),
            [0xDE, 0xAD, 0xBE, 0xEF]
        );
        assert_eq!(b.column(10).as_binary::<i32>().value(2), b"");
        assert_eq!(
            b.column(11).as_string::<i32>().value(0),
            r#"{"a":[1,"x"],"b":null}"#
        );
        // A JSON string value keeps its quotes: the column holds JSON source text.
        assert_eq!(
            b.column(11).as_string::<i32>().value(2),
            r#""just a string""#
        );
    }

    #[test]
    fn a_masked_result_holds_the_placeholder_and_no_real_value() {
        // What the masker hands the webview for `SELECT id, email, card, profile, amount`:
        // the real values (ada@example.com, 4111111111111111) are already gone, and the hint
        // (a domain, the last four digits) must not be written either.
        let columns = vec![
            col("id", "int4"),
            col("email", "text"),
            col("card", "int8"),
            col("profile", "jsonb"),
            col("amount", "numeric"),
        ];
        let rows = vec![
            vec![
                json!(1),
                masked_cell(PiiKind::Email, Some("…@example.com".into())),
                masked_cell(PiiKind::Card, Some("…1111".into())),
                json!({"name": "Ada", "contact": masked_cell(PiiKind::Email, Some("…@example.com".into()))}),
                json!("10.50"),
            ],
            vec![
                json!(2),
                Value::Null,
                json!("42"),
                json!({"n": 1}),
                json!("3"),
            ],
        ];
        let out = encode(&columns, &rows).unwrap();
        let by_name = |n: &str| out.columns.iter().find(|c| c.name == n).unwrap().clone();
        // A marker forces its column to text; untouched columns keep their types.
        assert_eq!(by_name("id").arrow_type, "Int32");
        assert_eq!(
            (by_name("card").arrow_type.as_str(), by_name("card").as_text),
            ("Utf8", true)
        );
        assert_eq!(by_name("amount").arrow_type, "Decimal128(4, 2)");

        let raw = out.bytes.clone();
        let b = read_back(out.bytes);
        assert_eq!(b.column(1).as_string::<i32>().value(0), MASKED_PLACEHOLDER);
        assert!(b.column(1).is_null(1));
        assert_eq!(b.column(2).as_string::<i32>().value(0), MASKED_PLACEHOLDER);
        // The unmasked value in the same column is still there, as text.
        assert_eq!(b.column(2).as_string::<i32>().value(1), "42");
        assert_eq!(
            b.column(3).as_string::<i32>().value(0),
            format!(r#"{{"contact":"{MASKED_PLACEHOLDER}","name":"Ada"}}"#)
        );
        // Nothing of the marker (kind, hint) is anywhere in the file. Snappy leaves short
        // strings readable, so a plain byte search is a real check.
        let hay = String::from_utf8_lossy(&raw);
        for needle in ["example.com", "…1111", "4111", "$masked", "hint"] {
            assert!(!hay.contains(needle), "the file contains {needle:?}");
        }
    }

    #[test]
    fn an_oversized_value_is_a_note_and_never_its_start() {
        let columns = vec![col("doc", "text"), col("blob", "bytea")];
        let rows = vec![vec![
            truncated_cell(TruncatedKind::Text, 5_000_000, b"SECRETSTART"),
            truncated_cell(TruncatedKind::Bytes, 9, &[1, 2, 3]),
        ]];
        let out = encode(&columns, &rows).unwrap();
        assert!(out.columns[1].as_text);
        let raw = String::from_utf8_lossy(&out.bytes).into_owned();
        assert!(!raw.contains("SECRETSTART"));
        let b = read_back(out.bytes);
        assert_eq!(
            b.column(0).as_string::<i32>().value(0),
            "‹value not loaded in full: 5000000 bytes of text›"
        );
        assert_eq!(
            b.column(1).as_string::<i32>().value(0),
            "‹value not loaded in full: 9 bytes of binary data›"
        );
    }

    #[test]
    fn a_value_that_does_not_fit_makes_the_whole_column_text() {
        let columns = vec![
            col("n", "numeric"),
            col("ts", "timestamptz"),
            col("i", "int4"),
            col("big", "numeric"),
        ];
        let rows = vec![
            vec![
                json!("1.5"),
                json!("infinity"),
                json!(1),
                json!("1".repeat(39)),
            ],
            vec![
                json!("NaN"),
                json!("2024-01-01T00:00:00Z"),
                json!("x"),
                json!("2"),
            ],
        ];
        let out = encode(&columns, &rows).unwrap();
        assert!(
            out.columns
                .iter()
                .all(|c| c.as_text && c.arrow_type == "Utf8")
        );
        let b = read_back(out.bytes);
        assert_eq!(b.column(0).as_string::<i32>().value(0), "1.5");
        assert_eq!(b.column(0).as_string::<i32>().value(1), "NaN");
        assert_eq!(b.column(1).as_string::<i32>().value(0), "infinity");
        assert_eq!(b.column(2).as_string::<i32>().value(0), "1");
        assert_eq!(b.column(3).as_string::<i32>().value(0), "1".repeat(39));
    }

    #[test]
    fn decimals_keep_every_digit() {
        assert_eq!(decimal_shape("-0012.50"), Some((2, 2)));
        assert_eq!(decimal_shape("0"), Some((1, 0)));
        for bad in ["", "1.", ".5", "1e5", "NaN", "$1", "1,5", "--1"] {
            assert_eq!(decimal_shape(bad), None, "{bad}");
        }
        let max = "9".repeat(38);
        let rows = [vec![json!(max)], vec![json!("-0.000")]];
        // 38 digits before the point and 3 after would need 41.
        assert!(decimal_array(rows.iter().map(|r| &r[0])).is_none());
        let rows = [vec![json!(max)], vec![json!("-5")]];
        let a = decimal_array(rows.iter().map(|r| &r[0])).unwrap();
        assert_eq!(a.data_type(), &DataType::Decimal128(38, 0));
        assert_eq!(a.as_primitive::<Decimal128Type>().value(0).to_string(), max);
    }

    #[test]
    fn names_are_unique_and_an_empty_result_still_has_a_schema() {
        let columns = vec![col("id", "int4"), col("id", "text"), col("", "text")];
        let out = encode(&columns, &[]).unwrap();
        let names: Vec<&str> = out.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["id", "id_2", "column_3"]);
        let reader =
            ParquetRecordBatchReaderBuilder::try_new(bytes::Bytes::from(out.bytes)).unwrap();
        assert_eq!(reader.schema().fields().len(), 3);
        assert_eq!(reader.metadata().file_metadata().num_rows(), 0);
        // A short row reads as nulls rather than failing.
        let out = encode(&columns, &[vec![json!(1)]]).unwrap();
        assert!(read_back(out.bytes).column(1).is_null(0));
    }

    #[test]
    fn the_limits_are_enforced() {
        assert!(encode(&[], &[]).is_err());
        let many: Vec<ColumnMeta> = (0..=MAX_EXPORT_COLUMNS)
            .map(|i| col(&i.to_string(), "text"))
            .collect();
        assert!(encode(&many, &[]).is_err());
    }
}
