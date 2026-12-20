//! Reading a CSV or Parquet file picked for import: its columns, their types, and its rows.
//!
//! The file is untrusted. Its size, row count, column count and field size are bounded; it is
//! read as a stream, never loaded whole. Every value leaves here as text in the form
//! PostgreSQL reads (`None` is NULL), so the server, not this code, has the last word on
//! whether a value fits the column it is loaded into.
//!
//! CSV rules (RFC 4180, as the CSV export writes it):
//! * a UTF-8 byte-order mark is skipped; UTF-16 and other non-UTF-8 input is refused;
//! * fields may be quoted, a quote inside is doubled, and a quoted field may hold the
//!   delimiter, `\r` and `\n`; records end with `\n` or `\r\n`;
//! * **an empty field without quotes is NULL; `""` is an empty string**;
//! * every record must have as many fields as the first; lines that are completely empty are
//!   skipped.
//!
//! CSV types are inferred conservatively from **every** value in the file, not a sample: a
//! column is `boolean`, `bigint`, `numeric`, `date`, `timestamp` or `timestamptz` only when
//! each non-null value parses as that; anything else, and a column with no value at all, is
//! `text`. A number written with a leading zero (`007`, a postcode) is text, because loading
//! it as a number would change it.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use chrono::{DateTime, NaiveDate, NaiveDateTime};
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};

/// Largest file that is read.
pub const MAX_IMPORT_FILE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Most rows one import loads.
pub const MAX_IMPORT_ROWS: u64 = 50_000_000;
/// PostgreSQL's own limit for a table.
pub const MAX_IMPORT_COLUMNS: usize = 1600;
/// Largest single value.
pub const MAX_FIELD_BYTES: usize = 64 * 1024 * 1024;
/// Rows shown in the preview.
pub const PREVIEW_ROWS: usize = 50;

/// One row, each value in PostgreSQL's text form; `None` is NULL.
pub type TextRow = Vec<Option<String>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileFormat {
    Csv,
    Parquet,
}

/// How a CSV file is read. Ignored for Parquet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CsvOptions {
    /// `,` `;` tab or `|`; `None` picks the one the first line uses most.
    pub delimiter: Option<char>,
    /// The first record holds the column names.
    pub header: bool,
}

impl Default for CsvOptions {
    fn default() -> Self {
        CsvOptions {
            delimiter: None,
            header: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceColumn {
    pub name: String,
    /// The PostgreSQL type a new table would give this column (`bigint`, `numeric(12,2)`).
    pub pg_type: String,
    /// How many rows hold NULL here.
    pub nulls: u64,
}

/// What a file holds, for the preview step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub format: FileFormat,
    pub columns: Vec<SourceColumn>,
    /// The first [`PREVIEW_ROWS`] rows as text; `null` is NULL.
    pub preview: Vec<TextRow>,
    pub rows: u64,
    pub bytes: u64,
    /// CSV: the delimiter in use (chosen or detected).
    pub delimiter: Option<char>,
    /// CSV: whether the first record was read as column names.
    pub header: bool,
}

fn invalid(msg: impl Into<String>) -> CoreError {
    CoreError::Invalid(msg.into())
}

/// The format a file name asks for, by its extension.
pub fn format_of(path: &Path) -> Result<FileFormat> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "csv" | "tsv" | "txt" => Ok(FileFormat::Csv),
        "parquet" | "pq" => Ok(FileFormat::Parquet),
        _ => Err(invalid(
            "only .csv, .tsv, .txt and .parquet files can be imported",
        )),
    }
}

/// Opens a picked file for reading: a regular file (no symlink, device or pipe) within the
/// size limit. Returns it with its size.
pub(super) fn open(path: &Path) -> Result<(File, u64)> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never follow a link, and never block on a FIFO somebody left in place of the file.
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts
        .open(path)
        .map_err(|e| invalid(format!("cannot open the file: {e}")))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(invalid("that is not a regular file"));
    }
    if meta.len() > MAX_IMPORT_FILE_BYTES {
        return Err(invalid(format!(
            "the file is larger than {} GiB",
            MAX_IMPORT_FILE_BYTES >> 30
        )));
    }
    Ok((file, meta.len()))
}

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

/// A streaming RFC 4180 reader. Yields records as [`TextRow`]s.
pub(super) struct CsvReader<R: Read> {
    src: R,
    buf: Vec<u8>,
    pos: usize,
    len: usize,
    delimiter: u8,
    /// 1-based number of the record being read, for error messages.
    record: u64,
    eof: bool,
}

impl<R: Read> CsvReader<R> {
    /// `delimiter: None` detects it from the first line. Skips a UTF-8 byte-order mark.
    pub(super) fn new(mut src: R, delimiter: Option<char>) -> Result<Self> {
        let mut buf = vec![0u8; 64 * 1024];
        // Fill the first buffer (short reads are normal) so detection sees a whole line.
        let mut len = 0;
        while len < buf.len() {
            match src.read(&mut buf[len..])? {
                0 => break,
                n => len += n,
            }
        }
        let head = &buf[..len];
        if head.starts_with(&[0xFF, 0xFE]) || head.starts_with(&[0xFE, 0xFF]) {
            return Err(invalid(
                "the file is UTF-16. Save it as UTF-8 and import it again",
            ));
        }
        let pos = if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
            3
        } else {
            0
        };
        let delimiter = match delimiter {
            Some(c @ (',' | ';' | '\t' | '|')) => c as u8,
            Some(_) => {
                return Err(invalid(
                    "the delimiter must be a comma, semicolon, tab or |",
                ));
            }
            None => detect_delimiter(&buf[pos..len]),
        };
        Ok(CsvReader {
            src,
            buf,
            pos,
            len,
            delimiter,
            record: 0,
            eof: false,
        })
    }

    pub(super) fn delimiter(&self) -> char {
        self.delimiter as char
    }

    fn next_byte(&mut self) -> Result<Option<u8>> {
        if self.pos == self.len {
            if self.eof {
                return Ok(None);
            }
            self.len = self.src.read(&mut self.buf)?;
            self.pos = 0;
            if self.len == 0 {
                self.eof = true;
                return Ok(None);
            }
        }
        let b = self.buf[self.pos];
        self.pos += 1;
        Ok(Some(b))
    }

    fn peek_byte(&mut self) -> Result<Option<u8>> {
        let b = self.next_byte()?;
        if b.is_some() {
            self.pos -= 1;
        }
        Ok(b)
    }

    fn field(&self, bytes: Vec<u8>, quoted: bool, index: usize) -> Result<Option<String>> {
        if bytes.is_empty() && !quoted {
            return Ok(None);
        }
        String::from_utf8(bytes).map(Some).map_err(|_| {
            invalid(format!(
                "record {}, field {}: the text is not valid UTF-8. Save the file as UTF-8 and import it again",
                self.record,
                index + 1
            ))
        })
    }

    /// The next record, or `None` at the end of the file. Completely empty lines are skipped.
    pub(super) fn next_record(&mut self) -> Result<Option<TextRow>> {
        loop {
            self.record += 1;
            let mut row: TextRow = Vec::new();
            let mut cur: Vec<u8> = Vec::new();
            let (mut quoted, mut in_quotes, mut any) = (false, false, false);
            let ended = loop {
                let Some(b) = self.next_byte()? else {
                    if in_quotes {
                        return Err(invalid(format!(
                            "record {}: a quoted field is never closed",
                            self.record
                        )));
                    }
                    break true;
                };
                any = true;
                if in_quotes {
                    if b == b'"' {
                        if self.peek_byte()? == Some(b'"') {
                            self.pos += 1;
                            cur.push(b'"');
                        } else {
                            in_quotes = false;
                        }
                    } else {
                        cur.push(b);
                    }
                } else if b == b'"' && cur.is_empty() && !quoted {
                    quoted = true;
                    in_quotes = true;
                } else if b == self.delimiter {
                    let f = self.field(std::mem::take(&mut cur), quoted, row.len())?;
                    row.push(f);
                    quoted = false;
                    if row.len() > MAX_IMPORT_COLUMNS {
                        return Err(invalid(format!(
                            "record {} has more than {MAX_IMPORT_COLUMNS} fields. Is the delimiter right?",
                            self.record
                        )));
                    }
                } else if b == b'\n' || (b == b'\r' && self.peek_byte()? == Some(b'\n')) {
                    if b == b'\r' {
                        self.pos += 1;
                    }
                    break false;
                } else {
                    cur.push(b);
                }
                if cur.len() > MAX_FIELD_BYTES {
                    return Err(invalid(format!(
                        "record {}: a value is larger than {} MiB",
                        self.record,
                        MAX_FIELD_BYTES >> 20
                    )));
                }
            };
            if !any && ended {
                return Ok(None);
            }
            // A line with nothing on it (also the last line break of the file) is not a record.
            if row.is_empty() && cur.is_empty() && !quoted {
                if ended {
                    return Ok(None);
                }
                self.record -= 1;
                continue;
            }
            let f = self.field(cur, quoted, row.len())?;
            row.push(f);
            return Ok(Some(row));
        }
    }
}

/// The candidate that splits the first line into the most fields (outside quotes); a comma
/// when none appears.
fn detect_delimiter(head: &[u8]) -> u8 {
    let mut counts = [0usize; 4];
    const CANDIDATES: [u8; 4] = *b",;\t|";
    let mut in_quotes = false;
    for &b in head {
        match b {
            b'"' => in_quotes = !in_quotes,
            b'\n' if !in_quotes => break,
            _ if !in_quotes => {
                if let Some(i) = CANDIDATES.iter().position(|c| *c == b) {
                    counts[i] += 1;
                }
            }
            _ => {}
        }
    }
    // The first of the highest counts, so a tie goes to the comma.
    let best = counts.iter().copied().max().unwrap_or(0);
    CANDIDATES[counts.iter().position(|c| *c == best).unwrap_or(0)]
}

/// Column names from a header record: empty ones get a name, repeated ones a suffix.
fn header_names(row: TextRow) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    row.into_iter()
        .enumerate()
        .map(|(i, f)| {
            let base = match f.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => s.to_string(),
                _ => format!("column_{}", i + 1),
            };
            let mut name = base.clone();
            let mut n = 2;
            while !seen.insert(name.to_lowercase()) {
                name = format!("{base}_{n}");
                n += 1;
            }
            name
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Type inference
// ---------------------------------------------------------------------------------------------

/// Which types every value of a column seen so far parses as.
#[derive(Debug, Clone, Copy)]
pub(super) struct Inferred {
    boolean: bool,
    bigint: bool,
    numeric: bool,
    date: bool,
    timestamp: bool,
    timestamptz: bool,
    values: u64,
    pub(super) nulls: u64,
}

impl Default for Inferred {
    fn default() -> Self {
        Inferred {
            boolean: true,
            bigint: true,
            numeric: true,
            date: true,
            timestamp: true,
            timestamptz: true,
            values: 0,
            nulls: 0,
        }
    }
}

fn is_plain_number(s: &str) -> bool {
    let body = s.strip_prefix(['-', '+']).unwrap_or(s);
    let (mantissa, exp) = match body.split_once(['e', 'E']) {
        Some((m, e)) => (m, Some(e)),
        None => (body, None),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |p: &str| p.bytes().all(|b| b.is_ascii_digit());
    let exp_ok = exp.is_none_or(|e| {
        let e = e.strip_prefix(['-', '+']).unwrap_or(e);
        !e.is_empty() && e.len() <= 4 && digits(e)
    });
    // `007` would load as 7: not the same value, so not a number.
    let leading_zero = int.len() > 1 && int.starts_with('0');
    digits(int) && digits(frac) && !(int.is_empty() && frac.is_empty()) && exp_ok && !leading_zero
}

impl Inferred {
    pub(super) fn see(&mut self, value: Option<&str>) {
        let Some(s) = value else {
            self.nulls += 1;
            return;
        };
        self.values += 1;
        let number = is_plain_number(s);
        self.boolean &= matches!(
            s.to_ascii_lowercase().as_str(),
            "true" | "false" | "t" | "f"
        );
        self.bigint &= number && s.parse::<i64>().is_ok();
        self.numeric &= number;
        self.date &= s.len() == 10 && NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok();
        self.timestamp &= ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
            .iter()
            .any(|f| NaiveDateTime::parse_from_str(s, f).is_ok());
        self.timestamptz &= DateTime::parse_from_rfc3339(s).is_ok()
            || DateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f%:z").is_ok();
    }

    /// The narrowest type every value parsed as; `text` otherwise and for a column of NULLs.
    pub(super) fn pg_type(&self) -> &'static str {
        match self {
            Inferred { values: 0, .. } => "text",
            Inferred { boolean: true, .. } => "boolean",
            Inferred { bigint: true, .. } => "bigint",
            Inferred { numeric: true, .. } => "numeric",
            Inferred { date: true, .. } => "date",
            Inferred {
                timestamp: true, ..
            } => "timestamp",
            Inferred {
                timestamptz: true, ..
            } => "timestamptz",
            _ => "text",
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

/// Calls `on_row` for every data row of the file, in order, and returns the column names.
/// Stops with the error `on_row` returns. `on_columns` is called once, before the first row.
pub fn read_rows(
    path: &Path,
    csv: &CsvOptions,
    on_columns: &mut dyn FnMut(&[SourceColumn]) -> Result<()>,
    on_row: &mut dyn FnMut(TextRow) -> Result<()>,
) -> Result<(FileFormat, Option<char>)> {
    let format = format_of(path)?;
    if format == FileFormat::Parquet {
        #[cfg(feature = "iceberg")]
        {
            super::parquet_source::read(path, on_columns, on_row)?;
            return Ok((format, None));
        }
        #[cfg(not(feature = "iceberg"))]
        return Err(CoreError::NotImplemented(
            "this build of VibeLens cannot read Parquet files",
        ));
    }
    let (file, _) = open(path)?;
    let mut reader = CsvReader::new(file, csv.delimiter)?;
    let first = reader.next_record()?;
    let Some(first) = first else {
        return Err(invalid("the file is empty"));
    };
    let width = first.len();
    let (names, mut pending) = if csv.header {
        (header_names(first), None)
    } else {
        (
            (1..=width).map(|i| format!("column_{i}")).collect(),
            Some(first),
        )
    };
    let columns: Vec<SourceColumn> = names
        .into_iter()
        .map(|name| SourceColumn {
            name,
            // Not known until every row has been read; `inspect` fills it in.
            pg_type: "text".into(),
            nulls: 0,
        })
        .collect();
    on_columns(&columns)?;
    let mut rows = 0u64;
    loop {
        let row = match pending.take() {
            Some(r) => r,
            None => match reader.next_record()? {
                Some(r) => r,
                None => break,
            },
        };
        if row.len() != width {
            return Err(invalid(format!(
                "record {} has {} fields, but the first record has {width}",
                reader.record,
                row.len()
            )));
        }
        rows += 1;
        if rows > MAX_IMPORT_ROWS {
            return Err(invalid(format!(
                "the file holds more than {MAX_IMPORT_ROWS} rows"
            )));
        }
        on_row(row)?;
    }
    Ok((format, Some(reader.delimiter())))
}

/// Reads the whole file once: columns with their types, the first rows, and the row count.
pub fn inspect(path: &Path, csv: &CsvOptions) -> Result<Inspection> {
    let bytes = open(path)?.1;
    let mut columns: Vec<SourceColumn> = Vec::new();
    let mut inferred: Vec<Inferred> = Vec::new();
    let mut preview = Vec::new();
    let mut rows = 0u64;
    let (format, delimiter) = read_rows(
        path,
        csv,
        &mut |cols| {
            columns = cols.to_vec();
            Ok(())
        },
        &mut |row| {
            if inferred.is_empty() {
                inferred = vec![Inferred::default(); row.len()];
            }
            for (i, v) in inferred.iter_mut().zip(&row) {
                i.see(v.as_deref());
            }
            rows += 1;
            if preview.len() < PREVIEW_ROWS {
                preview.push(row);
            }
            Ok(())
        },
    )?;
    for (c, i) in columns.iter_mut().zip(&inferred) {
        c.nulls = i.nulls;
        // A Parquet file says what its columns are; CSV types come from the values.
        if format == FileFormat::Csv {
            c.pg_type = i.pg_type().into();
        }
    }
    Ok(Inspection {
        format,
        columns,
        preview,
        rows,
        bytes,
        delimiter,
        header: format == FileFormat::Csv && csv.header,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn records(text: &[u8], delimiter: Option<char>) -> Result<Vec<TextRow>> {
        let mut r = CsvReader::new(text, delimiter)?;
        let mut out = Vec::new();
        while let Some(rec) = r.next_record()? {
            out.push(rec);
        }
        Ok(out)
    }

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    #[test]
    fn quotes_newlines_and_crlf_are_read_as_rfc_4180() {
        let text = b"\xEF\xBB\xBFid,note\r\n1,\"a \"\"quoted\"\", value\"\r\n2,\"line one\r\nline two\"\n3,plain\"quote\n";
        assert_eq!(
            records(text, None).unwrap(),
            vec![
                vec![s("id"), s("note")],
                vec![s("1"), s("a \"quoted\", value")],
                vec![s("2"), s("line one\r\nline two")],
                // A quote that does not open the field is an ordinary character.
                vec![s("3"), s("plain\"quote")],
            ]
        );
    }

    #[test]
    fn an_empty_field_is_null_and_a_quoted_empty_field_is_an_empty_string() {
        assert_eq!(
            records(b"a,,\"\"\n,\n\n\"\"\n", Some(',')).unwrap(),
            vec![
                vec![s("a"), None, s("")],
                vec![None, None],
                // The blank line is skipped; a lone "" is a record with one empty string.
                vec![s("")],
            ]
        );
        // No line break at the end, and a lone \r is data.
        assert_eq!(
            records(b"x\ry,z", None).unwrap(),
            vec![vec![s("x\ry"), s("z")]]
        );
        assert!(records(b"", None).unwrap().is_empty());
    }

    #[test]
    fn the_delimiter_is_detected_from_the_first_line() {
        assert_eq!(detect_delimiter(b"a;b;c\n1,5;2;3"), b';');
        assert_eq!(detect_delimiter(b"a\tb\n"), b'\t');
        assert_eq!(detect_delimiter(b"a|b|c\n"), b'|');
        assert_eq!(detect_delimiter(b"\"x;y;z\",b\n"), b',');
        assert_eq!(detect_delimiter(b"single\n"), b',');
        assert!(records(b"a", Some('x')).is_err());
    }

    #[test]
    fn bad_input_is_refused_with_a_clear_reason() {
        let e = |t: &[u8]| records(t, None).unwrap_err().to_string();
        assert!(e(b"a,b\n1,\"open").contains("never closed"));
        assert!(e(b"a,b\n1,caf\xE9\n").contains("not valid UTF-8"));
        assert!(e(b"\xFF\xFEa\x00").contains("UTF-16"));
        let wide = vec![b','; MAX_IMPORT_COLUMNS + 1];
        assert!(e(&wide).contains("Is the delimiter right"));
    }

    fn type_of(values: &[Option<&str>]) -> &'static str {
        let mut i = Inferred::default();
        for v in values {
            i.see(*v);
        }
        i.pg_type()
    }

    #[test]
    fn a_type_is_inferred_only_when_every_value_parses() {
        assert_eq!(
            type_of(&[Some("1"), None, Some("-9223372036854775808")]),
            "bigint"
        );
        // One past bigint: still a number, no longer a bigint.
        assert_eq!(
            type_of(&[Some("1"), Some("9223372036854775808")]),
            "numeric"
        );
        assert_eq!(
            type_of(&[Some("1.50"), Some("-2e10"), Some(".5")]),
            "numeric"
        );
        assert_eq!(type_of(&[Some("true"), Some("F")]), "boolean");
        assert_eq!(type_of(&[Some("2024-02-29"), None]), "date");
        assert_eq!(
            type_of(&[Some("2024-02-29 10:00:00"), Some("2024-02-29T10:00:00.25")]),
            "timestamp"
        );
        assert_eq!(
            type_of(&[
                Some("2024-02-29T10:00:00Z"),
                Some("2024-02-29 10:00:00+02:00")
            ]),
            "timestamptz"
        );
        // One value that does not parse makes the column text.
        for mixed in [
            &[Some("1"), Some("x")][..],
            &[Some("1"), Some("")],
            &[Some("1"), Some(" 2")],
            &[Some("007")],
            &[Some("2023-02-29")],
            &[Some("2024-01-01"), Some("2024-01-01 10:00:00")],
            &[Some("true"), Some("1")],
            &[Some("NaN")],
            &[Some("1,5")],
            &[Some("0x10")],
            &[None, None],
            &[],
        ] {
            assert_eq!(type_of(mixed), "text", "{mixed:?}");
        }
        assert_eq!(type_of(&[Some("0"), Some("0.5"), Some("-0")]), "numeric");
    }

    #[test]
    fn a_csv_file_is_inspected_whole() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("people.csv");
        let mut f = File::create(&path).unwrap();
        writeln!(f, "id;name;joined;;name").unwrap();
        for i in 0..(PREVIEW_ROWS + 10) {
            writeln!(f, "{i};\"N {i}\";2024-01-01;;x").unwrap();
        }
        // The last row is what makes `id` text: it is past the preview.
        writeln!(f, "n/a;;2024-01-02;;x").unwrap();
        drop(f);
        let i = inspect(&path, &CsvOptions::default()).unwrap();
        assert_eq!(
            (i.format, i.delimiter, i.header),
            (FileFormat::Csv, Some(';'), true)
        );
        assert_eq!(i.rows, PREVIEW_ROWS as u64 + 11);
        assert_eq!(i.preview.len(), PREVIEW_ROWS);
        let cols: Vec<(&str, &str, u64)> = i
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.pg_type.as_str(), c.nulls))
            .collect();
        assert_eq!(
            cols,
            [
                ("id", "text", 0),
                ("name", "text", 1),
                ("joined", "date", 0),
                ("column_4", "text", i.rows),
                ("name_2", "text", 0),
            ]
        );

        // Without a header the first record is data.
        let i = inspect(
            &path,
            &CsvOptions {
                delimiter: Some(';'),
                header: false,
            },
        )
        .unwrap();
        assert_eq!(i.rows, PREVIEW_ROWS as u64 + 12);
        assert_eq!(i.columns[0].name, "column_1");

        std::fs::write(&path, "a,b\n1,2\n3\n").unwrap();
        let e = inspect(&path, &CsvOptions::default()).unwrap_err();
        assert!(e.to_string().contains("record 3 has 1 fields"), "{e}");
        assert!(inspect(&dir.path().join("x.xlsx"), &CsvOptions::default()).is_err());
        std::fs::write(&path, "").unwrap();
        assert!(inspect(&path, &CsvOptions::default()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.csv");
        std::fs::write(&real, "a\n1\n").unwrap();
        let link = dir.path().join("link.csv");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(inspect(&link, &CsvOptions::default()).is_err());
        assert!(inspect(dir.path(), &CsvOptions::default()).is_err());
    }
}
