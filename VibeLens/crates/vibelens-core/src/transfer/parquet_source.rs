//! A Parquet file as rows of PostgreSQL text values, and its Arrow schema as PostgreSQL types.

use std::path::Path;

use datafusion::arrow::array::{Array, ArrayRef, AsArray};
use datafusion::arrow::datatypes::{DataType, Float32Type, Float64Type};
use datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

use super::source::{MAX_IMPORT_COLUMNS, MAX_IMPORT_ROWS, SourceColumn, TextRow, open};
use crate::error::{CoreError, Result};

/// The PostgreSQL type a new table gives a column of this Arrow type. Types PostgreSQL has no
/// direct match for (lists, structs, maps, intervals, times with odd units) load as their
/// text form into `text`.
pub(super) fn pg_type(t: &DataType) -> String {
    match t {
        DataType::Boolean => "boolean".into(),
        DataType::Int8 | DataType::Int16 | DataType::UInt8 => "smallint".into(),
        DataType::Int32 | DataType::UInt16 => "integer".into(),
        DataType::Int64 | DataType::UInt32 => "bigint".into(),
        // Past bigint: 2^64 - 1 has 20 digits.
        DataType::UInt64 => "numeric(20,0)".into(),
        DataType::Float16 | DataType::Float32 => "real".into(),
        DataType::Float64 => "double precision".into(),
        DataType::Decimal128(p, s) | DataType::Decimal256(p, s)
            if *s >= 0 && i16::from(*p) >= i16::from(*s) && *p <= 76 =>
        {
            format!("numeric({p},{s})")
        }
        DataType::Decimal128(..) | DataType::Decimal256(..) => "numeric".into(),
        DataType::Date32 | DataType::Date64 => "date".into(),
        DataType::Timestamp(_, None) => "timestamp".into(),
        DataType::Timestamp(_, Some(_)) => "timestamptz".into(),
        DataType::Binary
        | DataType::LargeBinary
        | DataType::BinaryView
        | DataType::FixedSizeBinary(_) => "bytea".into(),
        DataType::Dictionary(_, value) => pg_type(value),
        _ => "text".into(),
    }
}

fn arrow_err(e: impl std::fmt::Display) -> CoreError {
    CoreError::Invalid(format!("cannot read the Parquet file: {e}"))
}

fn float_text(f: f64, short: String) -> String {
    if f.is_nan() {
        "NaN".into()
    } else if f.is_infinite() {
        if f > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else {
        short
    }
}

/// One column of a batch as PostgreSQL text values.
fn column_text(array: &ArrayRef) -> Result<Vec<Option<String>>> {
    let n = array.len();
    let value = |i: usize, f: &dyn Fn(usize) -> String| (!array.is_null(i)).then(|| f(i));
    Ok(match array.data_type() {
        // bytea's hex input form.
        DataType::Binary => {
            let a = array.as_binary::<i32>();
            (0..n)
                .map(|i| value(i, &|i| format!("\\x{}", hex::encode(a.value(i)))))
                .collect()
        }
        DataType::LargeBinary => {
            let a = array.as_binary::<i64>();
            (0..n)
                .map(|i| value(i, &|i| format!("\\x{}", hex::encode(a.value(i)))))
                .collect()
        }
        DataType::BinaryView => {
            let a = array.as_binary_view();
            (0..n)
                .map(|i| value(i, &|i| format!("\\x{}", hex::encode(a.value(i)))))
                .collect()
        }
        DataType::FixedSizeBinary(_) => {
            let a = array.as_fixed_size_binary();
            (0..n)
                .map(|i| value(i, &|i| format!("\\x{}", hex::encode(a.value(i)))))
                .collect()
        }
        // Rust prints the shortest text that reads back as the same float; PostgreSQL spells
        // the special values differently from Arrow.
        DataType::Float32 => {
            let a = array.as_primitive::<Float32Type>();
            (0..n)
                .map(|i| {
                    value(i, &|i| {
                        float_text(a.value(i).into(), a.value(i).to_string())
                    })
                })
                .collect()
        }
        DataType::Float64 => {
            let a = array.as_primitive::<Float64Type>();
            (0..n)
                .map(|i| value(i, &|i| float_text(a.value(i), a.value(i).to_string())))
                .collect()
        }
        // Integers, decimals, booleans, text, dates and timestamps (ISO 8601, with the offset
        // when the column has a zone) print in a form PostgreSQL reads.
        _ => {
            let options = FormatOptions::default();
            let f = ArrayFormatter::try_new(array.as_ref(), &options).map_err(arrow_err)?;
            (0..n)
                .map(|i| {
                    if array.is_null(i) {
                        return Ok(None);
                    }
                    f.value(i).try_to_string().map(Some).map_err(arrow_err)
                })
                .collect::<Result<_>>()?
        }
    })
}

pub(super) fn read(
    path: &Path,
    on_columns: &mut dyn FnMut(&[SourceColumn]) -> Result<()>,
    on_row: &mut dyn FnMut(TextRow) -> Result<()>,
) -> Result<()> {
    let (file, _) = open(path)?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file).map_err(arrow_err)?;
    let schema = builder.schema().clone();
    if schema.fields().is_empty() {
        return Err(CoreError::Invalid("the Parquet file has no columns".into()));
    }
    if schema.fields().len() > MAX_IMPORT_COLUMNS {
        return Err(CoreError::Invalid(format!(
            "the file has more than {MAX_IMPORT_COLUMNS} columns"
        )));
    }
    // The footer says how many rows there are: refuse before reading any.
    let total = builder.metadata().file_metadata().num_rows();
    if u64::try_from(total).unwrap_or(u64::MAX) > MAX_IMPORT_ROWS {
        return Err(CoreError::Invalid(format!(
            "the file holds more than {MAX_IMPORT_ROWS} rows"
        )));
    }
    let columns: Vec<SourceColumn> = schema
        .fields()
        .iter()
        .map(|f| SourceColumn {
            name: f.name().clone(),
            pg_type: pg_type(f.data_type()),
            nulls: 0,
        })
        .collect();
    on_columns(&columns)?;
    let reader = builder.with_batch_size(8192).build().map_err(arrow_err)?;
    let mut rows = 0u64;
    for batch in reader {
        let batch = batch.map_err(arrow_err)?;
        // The footer is not trusted to have told the truth.
        rows += batch.num_rows() as u64;
        if rows > MAX_IMPORT_ROWS {
            return Err(CoreError::Invalid(format!(
                "the file holds more than {MAX_IMPORT_ROWS} rows"
            )));
        }
        let mut cols = batch
            .columns()
            .iter()
            .map(|c| column_text(c).map(Vec::into_iter))
            .collect::<Result<Vec<_>>>()?;
        for _ in 0..batch.num_rows() {
            on_row(cols.iter_mut().map(|c| c.next().flatten()).collect())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use datafusion::arrow::datatypes::{Field, TimeUnit};

    use super::*;

    #[test]
    fn arrow_types_map_to_postgres_types() {
        let list = DataType::List(std::sync::Arc::new(Field::new(
            "item",
            DataType::Int32,
            true,
        )));
        for (arrow, pg) in [
            (DataType::Boolean, "boolean"),
            (DataType::Int8, "smallint"),
            (DataType::Int16, "smallint"),
            (DataType::UInt8, "smallint"),
            (DataType::Int32, "integer"),
            (DataType::UInt16, "integer"),
            (DataType::Int64, "bigint"),
            (DataType::UInt32, "bigint"),
            (DataType::UInt64, "numeric(20,0)"),
            (DataType::Float32, "real"),
            (DataType::Float64, "double precision"),
            (DataType::Decimal128(12, 2), "numeric(12,2)"),
            (DataType::Decimal128(5, -2), "numeric"),
            (DataType::Date32, "date"),
            (
                DataType::Timestamp(TimeUnit::Microsecond, None),
                "timestamp",
            ),
            (
                DataType::Timestamp(TimeUnit::Nanosecond, Some("UTC".into())),
                "timestamptz",
            ),
            (DataType::Utf8, "text"),
            (DataType::LargeUtf8, "text"),
            (DataType::Binary, "bytea"),
            (list, "text"),
        ] {
            assert_eq!(pg_type(&arrow), pg, "{arrow}");
        }
    }
}
