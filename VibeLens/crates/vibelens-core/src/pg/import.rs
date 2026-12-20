//! Loading rows from a file into a table: `CREATE TABLE` (optional) and one `COPY ... FROM
//! STDIN`, in one transaction.
//!
//! An import is a write and takes no shortcut around the engine's rules:
//! * [`import_guard`] is the production write guard, the same decision and the same
//!   `confirm_required` error an `INSERT` typed into the editor gets, made from the SQL this
//!   module is about to run;
//! * a read-only run is refused before a connection is taken; so is a pg-proxy in shunt mode
//!   (no writes, no transactions); and inside the transaction the server is asked whether it
//!   accepts writes at all (a standby, `default_transaction_read_only`);
//! * the connection is a pooled one under the same guard as every other run: released only
//!   after a clean end, rolled back after a failure, discarded after a cancel.
//!
//! No value from the file is ever part of SQL text: values travel as `COPY` data, where the
//! server parses each one as the type of its column. Identifiers are quoted; the types of a
//! new table come from a fixed list.

use std::path::PathBuf;
use std::sync::Arc;

use bytes::{BufMut, BytesMut};
use futures_util::{SinkExt, pin_mut};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_postgres::Client;
use tokio_util::sync::CancellationToken;

use super::PgHandle;
use super::error::map_pg_error;
use super::exec::PooledConn;
use crate::error::{CoreError, ErrorPayload, Result};
use crate::model::Environment;
use crate::sql::StatementClass;
use crate::transfer::{CsvOptions, SourceColumn, TextRow};

/// Rows per `COPY` data message when the plan does not say.
pub const DEFAULT_BATCH_ROWS: usize = 5_000;
const MAX_BATCH_ROWS: usize = 50_000;
/// PostgreSQL truncates longer identifiers silently; refuse them instead.
const MAX_IDENT_BYTES: usize = 63;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewColumn {
    pub name: String,
    /// One of the types [`allowed_type`] accepts.
    pub pg_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportColumn {
    /// Index of the column in the file.
    pub source: usize,
    /// Name of the table column it is loaded into.
    pub target: String,
}

/// What to load where.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlan {
    pub schema: String,
    pub table: String,
    /// `Some`: create the table with these columns first, in the same transaction.
    #[serde(default)]
    pub create: Option<Vec<NewColumn>>,
    pub columns: Vec<ImportColumn>,
    #[serde(default)]
    pub batch_rows: Option<usize>,
}

impl ImportPlan {
    pub fn batch_rows(&self) -> usize {
        self.batch_rows
            .unwrap_or(DEFAULT_BATCH_ROWS)
            .clamp(1, MAX_BATCH_ROWS)
    }
}

/// The statements an import runs, exactly as they are sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSql {
    pub create: Option<String>,
    pub copy: String,
}

impl ImportSql {
    /// Both statements as one script (what the write guard classifies).
    pub fn script(&self) -> String {
        match &self.create {
            Some(c) => format!("{c};\n{};", self.copy),
            None => format!("{};", self.copy),
        }
    }
}

fn invalid(msg: impl Into<String>) -> CoreError {
    CoreError::Invalid(msg.into())
}

/// `name` as a quoted identifier (the rule `quoteIdent` in the table editor follows).
fn quote_ident(name: &str) -> Result<String> {
    if name.is_empty() {
        return Err(invalid("a table or column name is empty"));
    }
    if name.contains('\0') {
        return Err(invalid("a name holds a NUL character"));
    }
    if name.len() > MAX_IDENT_BYTES {
        return Err(invalid(format!(
            "the name {name:?} is longer than {MAX_IDENT_BYTES} bytes, PostgreSQL's limit"
        )));
    }
    Ok(format!("\"{}\"", name.replace('"', "\"\"")))
}

/// Whether `t` is a column type an import may create: the types inference and the Parquet
/// mapping produce, with optional `numeric(p[,s])` / `varchar(n)` sizes. Type text is the one
/// part of `CREATE TABLE` that cannot be quoted, so nothing outside this list gets in.
pub fn allowed_type(t: &str) -> bool {
    const PLAIN: [&str; 16] = [
        "boolean",
        "smallint",
        "integer",
        "bigint",
        "real",
        "double precision",
        "numeric",
        "text",
        "varchar",
        "date",
        "timestamp",
        "timestamptz",
        "bytea",
        "uuid",
        "json",
        "jsonb",
    ];
    if PLAIN.contains(&t) {
        return true;
    }
    let Some((base, rest)) = t.split_once('(') else {
        return false;
    };
    let Some(args) = rest.strip_suffix(')') else {
        return false;
    };
    let number = |s: &str| !s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit());
    match base {
        "numeric" => {
            let mut parts = args.split(',');
            let ok = parts.next().is_some_and(number) && parts.next().is_none_or(number);
            ok && parts.next().is_none()
        }
        "varchar" => number(args),
        _ => false,
    }
}

/// Validates `plan` and builds its SQL. Pure: this is also what the review step shows.
pub fn import_sql(plan: &ImportPlan) -> Result<ImportSql> {
    let target = format!(
        "{}.{}",
        quote_ident(&plan.schema)?,
        quote_ident(&plan.table)?
    );
    if plan.columns.is_empty() {
        return Err(invalid("no column of the file is mapped to the table"));
    }
    let mut seen = std::collections::HashSet::new();
    for c in &plan.columns {
        if !seen.insert(c.target.as_str()) {
            return Err(invalid(format!(
                "two file columns are mapped to the table column {:?}",
                c.target
            )));
        }
    }
    let create = match &plan.create {
        None => None,
        Some(cols) => {
            let mut names = std::collections::HashSet::new();
            let mut defs = Vec::with_capacity(cols.len());
            for c in cols {
                if !allowed_type(&c.pg_type) {
                    return Err(invalid(format!(
                        "{:?} is not a column type an import can create",
                        c.pg_type
                    )));
                }
                if !names.insert(c.name.as_str()) {
                    return Err(invalid(format!("the column {:?} is named twice", c.name)));
                }
                defs.push(format!("  {} {}", quote_ident(&c.name)?, c.pg_type));
            }
            if let Some(c) = plan
                .columns
                .iter()
                .find(|c| !names.contains(c.target.as_str()))
            {
                return Err(invalid(format!(
                    "the new table has no column {:?}",
                    c.target
                )));
            }
            Some(format!("CREATE TABLE {target} (\n{}\n)", defs.join(",\n")))
        }
    };
    let cols = plan
        .columns
        .iter()
        .map(|c| quote_ident(&c.target))
        .collect::<Result<Vec<_>>>()?
        .join(", ");
    Ok(ImportSql {
        create,
        copy: format!("COPY {target} ({cols}) FROM STDIN"),
    })
}

/// Whether this import may start: never on a read-only run, and on a production connection
/// only once the user has typed the confirmation (`confirm_required`, as for any write).
pub fn import_guard(
    environment: Environment,
    sql: &ImportSql,
    read_only: bool,
    confirmed: bool,
) -> std::result::Result<(), ErrorPayload> {
    if read_only {
        return Err(ErrorPayload::from(&read_only_refusal()));
    }
    if environment == Environment::Prod && !confirmed {
        let c = crate::sql::classify(&sql.script());
        // An import writes whatever the classifier makes of its statements.
        let reason = if c.overall >= StatementClass::Write {
            c.summary
        } else {
            "an import writes rows to a table".to_string()
        };
        return Err(ErrorPayload::new(
            "confirm_required",
            format!("Production write guard: {reason}"),
        ));
    }
    Ok(())
}

fn read_only_refusal() -> CoreError {
    CoreError::PolicyDenied(
        "an import writes to the database, and this connection is being used read-only".into(),
    )
}

/// Appends `row`'s picked values as one line of `COPY` text format.
fn copy_line(buf: &mut BytesMut, row: &TextRow, picks: &[usize], row_number: u64) -> Result<()> {
    for (i, pick) in picks.iter().enumerate() {
        if i > 0 {
            buf.put_u8(b'\t');
        }
        match row.get(*pick).and_then(|v| v.as_deref()) {
            None => buf.put_slice(b"\\N"),
            Some(s) => {
                for b in s.bytes() {
                    match b {
                        0 => {
                            return Err(invalid(format!(
                                "row {row_number} holds a NUL character, which PostgreSQL text cannot store"
                            )));
                        }
                        b'\\' => buf.put_slice(b"\\\\"),
                        b'\t' => buf.put_slice(b"\\t"),
                        b'\n' => buf.put_slice(b"\\n"),
                        b'\r' => buf.put_slice(b"\\r"),
                        _ => buf.put_u8(b),
                    }
                }
            }
        }
    }
    buf.put_u8(b'\n');
    Ok(())
}

/// Batches of rows from the file reader; an `Err` ends the import and rolls it back.
pub type RowBatches = mpsc::Receiver<Result<Vec<TextRow>>>;

async fn load(
    client: &Client,
    plan: &ImportPlan,
    sql: &ImportSql,
    mut batches: RowBatches,
    progress: &mpsc::Sender<u64>,
) -> Result<u64> {
    let pg = |e: tokio_postgres::Error| map_pg_error(&e);
    client.batch_execute("BEGIN").await.map_err(pg)?;
    let row = client
        .query_one(
            "SELECT pg_catalog.current_setting('transaction_read_only')",
            &[],
        )
        .await
        .map_err(pg)?;
    if row.try_get::<_, String>(0).map_err(pg)? != "off" {
        return Err(CoreError::PolicyDenied(
            "this server accepts only reads here (a standby, or default_transaction_read_only is on), so nothing can be imported".into(),
        ));
    }
    if let Some(create) = &sql.create {
        client.batch_execute(create).await.map_err(pg)?;
    }
    let picks: Vec<usize> = plan.columns.iter().map(|c| c.source).collect();
    let sink = client
        .copy_in::<_, bytes::Bytes>(&sql.copy)
        .await
        .map_err(pg)?;
    pin_mut!(sink);
    let mut sent = 0u64;
    while let Some(batch) = batches.recv().await {
        // A reader error drops the sink unfinished, which makes the server fail the COPY.
        let rows = batch?;
        let mut buf = BytesMut::new();
        for row in &rows {
            sent += 1;
            copy_line(&mut buf, row, &picks, sent)?;
        }
        sink.send(buf.freeze()).await.map_err(pg)?;
        // Progress is best effort: nobody listening does not stop the load.
        let _ = progress.try_send(sent);
    }
    let loaded = sink.finish().await.map_err(pg)?;
    if loaded != sent {
        return Err(CoreError::Other(format!(
            "the server loaded {loaded} rows but {sent} were sent; nothing was kept"
        )));
    }
    client.batch_execute("COMMIT").await.map_err(pg)?;
    Ok(loaded)
}

impl PgHandle {
    /// Runs `plan` with rows from `batches`, in one transaction: either every row is loaded
    /// (and the table created, when the plan says so) or nothing changes. Returns the number
    /// of rows loaded. `progress` receives the running total after each batch.
    pub async fn import_rows(
        &self,
        plan: &ImportPlan,
        read_only: bool,
        batches: RowBatches,
        cancel: &CancellationToken,
        progress: &mpsc::Sender<u64>,
    ) -> Result<u64> {
        if read_only {
            return Err(read_only_refusal());
        }
        if self.shared.no_transactions() {
            return Err(CoreError::PolicyDenied(
                "this connection goes through pg-proxy in shunt mode, which refuses writes and transactions, so nothing can be imported".into(),
            ));
        }
        let sql = import_sql(plan)?;
        let _guard = self.activity();
        // Counted with the tabs' queries (see `tab_slot`): refused at once, with the reason,
        // when they already use every session but the one kept for browsing.
        let _slot = self.tab_slot()?;
        let obj = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(CoreError::Cancelled),
            r = self.checkout() => r?,
        };
        let conn = PooledConn::new(obj, Arc::clone(&self.shared));
        let outcome = {
            let Some(client) = conn.client() else {
                return Err(CoreError::Other("pooled connection unavailable".into()));
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => None,
                r = load(client, plan, &sql, batches, progress) => Some(r),
            }
        };
        match outcome {
            None => {
                // Stopped mid-COPY: ask the server to stop, then close the session, which
                // aborts its transaction. It never goes back to the pool.
                self.shared.cancel_backend(conn.token.clone()).await;
                conn.discard();
                Err(CoreError::Cancelled)
            }
            Some(Ok(n)) => {
                conn.release();
                Ok(n)
            }
            Some(Err(e)) => {
                if conn.rollback().await {
                    conn.release();
                } else {
                    conn.discard();
                }
                Err(e)
            }
        }
    }

    /// [`import_rows`](Self::import_rows) with the rows of `path`, read on a blocking thread
    /// while they are sent. The file is read again here; what was previewed is not trusted
    /// to be what is loaded, the server checks every value.
    pub async fn import_file(
        &self,
        path: PathBuf,
        csv: CsvOptions,
        plan: &ImportPlan,
        read_only: bool,
        cancel: &CancellationToken,
        progress: &mpsc::Sender<u64>,
    ) -> Result<u64> {
        let (tx, rx) = mpsc::channel::<Result<Vec<TextRow>>>(2);
        let batch_rows = plan.batch_rows();
        let needed = plan.columns.iter().map(|c| c.source).max().unwrap_or(0);
        let reader = tokio::task::spawn_blocking(move || {
            let mut batch = Vec::with_capacity(batch_rows);
            // The receiver is gone when the load has ended (failed or cancelled): stop reading.
            let gone = || CoreError::Cancelled;
            let read = crate::transfer::read_rows(
                &path,
                &csv,
                &mut |cols: &[SourceColumn]| {
                    if needed >= cols.len() {
                        return Err(invalid(
                            "the file no longer has the columns that were previewed",
                        ));
                    }
                    Ok(())
                },
                &mut |row| {
                    batch.push(row);
                    if batch.len() >= batch_rows {
                        let full = std::mem::replace(&mut batch, Vec::with_capacity(batch_rows));
                        tx.blocking_send(Ok(full)).map_err(|_| gone())?;
                    }
                    Ok(())
                },
            );
            let last = match read {
                Ok(_) if batch.is_empty() => return,
                Ok(_) => Ok(batch),
                Err(e) => Err(e),
            };
            let _ = tx.blocking_send(last);
        });
        let out = self
            .import_rows(plan, read_only, rx, cancel, progress)
            .await;
        // The receiver is dropped by now, so the reader ends at its next send.
        let _ = reader.await;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> ImportPlan {
        ImportPlan {
            schema: "public".into(),
            table: "we\"ird".into(),
            create: Some(vec![
                NewColumn {
                    name: "id".into(),
                    pg_type: "bigint".into(),
                },
                NewColumn {
                    name: "Na me".into(),
                    pg_type: "numeric(12,2)".into(),
                },
            ]),
            columns: vec![
                ImportColumn {
                    source: 1,
                    target: "Na me".into(),
                },
                ImportColumn {
                    source: 0,
                    target: "id".into(),
                },
            ],
            batch_rows: None,
        }
    }

    #[test]
    fn the_sql_quotes_every_identifier() {
        let sql = import_sql(&plan()).unwrap();
        assert_eq!(
            sql.create.as_deref(),
            Some(
                "CREATE TABLE \"public\".\"we\"\"ird\" (\n  \"id\" bigint,\n  \"Na me\" numeric(12,2)\n)"
            )
        );
        assert_eq!(
            sql.copy,
            "COPY \"public\".\"we\"\"ird\" (\"Na me\", \"id\") FROM STDIN"
        );
        let mut existing = plan();
        existing.create = None;
        assert_eq!(import_sql(&existing).unwrap().create, None);
    }

    #[test]
    fn a_bad_plan_is_refused() {
        let broken: [fn(&mut ImportPlan); 8] = [
            |p| p.columns.clear(),
            |p| p.table.clear(),
            |p| p.schema = "a\0b".into(),
            |p| p.table = "x".repeat(64),
            |p| p.columns[1].target = "Na me".into(),
            |p| p.columns[1].target = "missing".into(),
            |p| p.create.as_mut().unwrap()[0].pg_type = "int); DROP TABLE x; --".into(),
            |p| p.create.as_mut().unwrap()[1].name = "id".into(),
        ];
        for (i, f) in broken.iter().enumerate() {
            let mut p = plan();
            f(&mut p);
            assert!(import_sql(&p).is_err(), "case {i}");
        }
    }

    #[test]
    fn only_listed_types_can_be_created() {
        for ok in [
            "text",
            "double precision",
            "numeric(20,0)",
            "numeric(5)",
            "varchar(40)",
            "timestamptz",
        ] {
            assert!(allowed_type(ok), "{ok}");
        }
        for bad in [
            "",
            "TEXT",
            "text; drop table x",
            "numeric(1,2,3)",
            "numeric(a)",
            "numeric()",
            "numeric(1,2) ",
            "varchar(1,2)",
            "text(5)",
            "int[]",
            "serial",
        ] {
            assert!(!allowed_type(bad), "{bad}");
        }
    }

    #[test]
    fn copy_text_escapes_what_the_format_reserves() {
        let row: TextRow = vec![
            Some("a\tb\\c\nd\re".into()),
            None,
            Some(String::new()),
            Some("\\N".into()),
        ];
        let mut buf = BytesMut::new();
        copy_line(&mut buf, &row, &[3, 0, 1, 2, 9], 1).unwrap();
        // A literal backslash-N is escaped, so only a real NULL is \N; a missing column is NULL.
        assert_eq!(&buf[..], b"\\\\N\ta\\tb\\\\c\\nd\\re\t\\N\t\t\\N\n");
        let e = copy_line(&mut buf, &vec![Some("a\0b".into())], &[0], 7).unwrap_err();
        assert!(e.to_string().contains("row 7"));
    }

    #[test]
    fn an_import_is_refused_read_only_and_needs_confirmation_on_production() {
        let sql = import_sql(&plan()).unwrap();
        // Read-only wins everywhere, confirmed or not.
        for env in [Environment::Dev, Environment::Prod] {
            let e = import_guard(env, &sql, true, true).unwrap_err();
            assert_eq!(e.code, "policy_denied");
        }
        let e = import_guard(Environment::Prod, &sql, false, false).unwrap_err();
        assert_eq!(e.code, "confirm_required");
        assert!(
            e.message.starts_with("Production write guard: "),
            "{}",
            e.message
        );
        // Loading into an existing table needs it just the same.
        let mut existing = plan();
        existing.create = None;
        let only_copy = import_sql(&existing).unwrap();
        let e = import_guard(Environment::Prod, &only_copy, false, false).unwrap_err();
        assert_eq!(e.code, "confirm_required");
        assert!(import_guard(Environment::Prod, &sql, false, true).is_ok());
        assert!(import_guard(Environment::Dev, &sql, false, false).is_ok());
    }
}
