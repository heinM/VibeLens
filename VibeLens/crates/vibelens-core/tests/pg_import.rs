//! Integration tests for file import and Parquet export against PostgreSQL. Skipped unless
//! `VG_TEST_PG` is set (see `pg_engine.rs`).

mod services;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::FutureExt;
use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vibelens_core::CoreError;
use vibelens_core::model::*;
use vibelens_core::pg::{ImportColumn, ImportPlan, NewColumn, PgConnectParams, PgHandle};
use vibelens_core::ports::CredentialFn;
use vibelens_core::transfer::{self, CsvOptions};

/// A single-connection pool against `VG_TEST_PG`: every test also proves that the session an
/// import used (finished, failed or cancelled) is not handed on in a broken state.
async fn handle() -> Option<Arc<PgHandle>> {
    let Ok(raw) = std::env::var("VG_TEST_PG") else {
        services::skip("pg", "VG_TEST_PG is not set");
        return None;
    };
    let get = |key: &str, default: &str| {
        raw.split_whitespace()
            .find_map(|kv| kv.strip_prefix(&format!("{key}=")))
            .unwrap_or(default)
            .to_string()
    };
    let (user, password) = (get("user", "postgres"), get("password", ""));
    let creds: CredentialFn = Arc::new(move || {
        let c = ResolvedCredentials {
            username: Some(user.clone()),
            password: Some(SecretString::from(password.clone())),
            ..ResolvedCredentials::anonymous()
        };
        async move { Ok(c) }.boxed()
    });
    let host = get("host", "127.0.0.1");
    let params = PgConnectParams {
        host: host.clone(),
        port: get("port", "5432").parse().expect("port"),
        tls_server_name: host,
        database: get("dbname", "postgres"),
        tls: TlsConfig {
            mode: TlsMode::Require,
            ..Default::default()
        },
        options: PgOptions {
            max_pool_size: 1,
            ..Default::default()
        },
    };
    Some(PgHandle::connect(params, creds).await.expect("connect"))
}

async fn sql(h: &PgHandle, sql: &str) -> QueryResult {
    h.execute_collect(sql, ExecOptions::default())
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

async fn exists(h: &PgHandle, table: &str) -> bool {
    let r = sql(
        h,
        &format!("SELECT to_regclass('public.{table}') IS NOT NULL"),
    )
    .await;
    r.rows[0][0] == json!(true)
}

fn new_table(table: &str, cols: &[(&str, &str)]) -> ImportPlan {
    ImportPlan {
        schema: "public".into(),
        table: table.into(),
        create: Some(
            cols.iter()
                .map(|(name, pg_type)| NewColumn {
                    name: (*name).into(),
                    pg_type: (*pg_type).into(),
                })
                .collect(),
        ),
        columns: cols
            .iter()
            .enumerate()
            .map(|(source, (name, _))| ImportColumn {
                source,
                target: (*name).into(),
            })
            .collect(),
        batch_rows: Some(2),
    }
}

async fn import(
    h: &PgHandle,
    path: &Path,
    plan: &ImportPlan,
    read_only: bool,
) -> Result<u64, CoreError> {
    let (tx, _rx) = mpsc::channel(64);
    h.import_file(
        path.to_path_buf(),
        CsvOptions::default(),
        plan,
        read_only,
        &CancellationToken::new(),
        &tx,
    )
    .await
}

fn write(dir: &tempfile::TempDir, name: &str, contents: &[u8]) -> PathBuf {
    let path = dir.path().join(name);
    std::fs::write(&path, contents).unwrap();
    path
}

#[tokio::test]
async fn a_csv_with_tricky_values_lands_exactly() {
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    let csv = "\u{FEFF}id,big,amount,note,born,seen,ok,blank\r\n\
1,9223372036854775807,-12345.678900,\"He said \"\"hi\"\", then left\",1969-12-31,2024-02-29T23:59:59.123456Z,true,\r\n\
2,-9223372036854775808,0.1,\"line one\nline two\ttab \\N back\\slash\",2024-02-29,2024-02-29 10:00:00+02:00,F,\"\"\r\n\
3,0,1e3,Zoë ✓ 日本語 🙂,0001-01-01,1970-01-01T00:00:00Z,t,x\r\n";
    let path = write(&dir, "tricky.csv", csv.as_bytes());

    // The preview is what the user reviews: inferred types, and null versus empty string.
    let seen = transfer::inspect(&path, &CsvOptions::default()).unwrap();
    let types: Vec<(&str, &str)> = seen
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.pg_type.as_str()))
        .collect();
    assert_eq!(
        types,
        [
            ("id", "bigint"),
            ("big", "bigint"),
            ("amount", "numeric"),
            ("note", "text"),
            ("born", "date"),
            ("seen", "timestamptz"),
            ("ok", "boolean"),
            ("blank", "text"),
        ]
    );
    assert_eq!(seen.rows, 3);
    assert_eq!(seen.preview[0][7], None);
    assert_eq!(seen.preview[1][7], Some(String::new()));

    let table = "imp_csv_tricky";
    sql(&h, &format!("DROP TABLE IF EXISTS {table}")).await;
    let plan = new_table(table, &types);
    assert_eq!(import(&h, &path, &plan, false).await.unwrap(), 3);

    let r = sql(
        &h,
        &format!(
            "SELECT id, big, amount::text, note, born::text, seen AT TIME ZONE 'UTC', ok, blank, blank IS NULL FROM {table} ORDER BY id"
        ),
    )
    .await;
    assert_eq!(
        r.rows,
        vec![
            vec![
                json!("1"),
                json!("9223372036854775807"),
                json!("-12345.678900"),
                json!("He said \"hi\", then left"),
                json!("1969-12-31"),
                json!("2024-02-29T23:59:59.123456"),
                json!(true),
                Value::Null,
                json!(true),
            ],
            vec![
                json!("2"),
                json!("-9223372036854775808"),
                json!("0.1"),
                json!("line one\nline two\ttab \\N back\\slash"),
                json!("2024-02-29"),
                json!("2024-02-29T08:00:00"),
                json!(false),
                json!(""),
                json!(false),
            ],
            vec![
                json!("3"),
                json!("0"),
                json!("1000"),
                json!("Zoë ✓ 日本語 🙂"),
                json!("0001-01-01"),
                json!("1970-01-01T00:00:00"),
                json!(true),
                json!("x"),
                json!(false),
            ],
        ]
    );

    // Into the existing table, by name, in another order and with a column left out.
    let more = write(&dir, "more.csv", b"note,id\n\"x,y\",10\n,11\n");
    let plan = ImportPlan {
        schema: "public".into(),
        table: table.into(),
        create: None,
        columns: vec![
            ImportColumn {
                source: 1,
                target: "id".into(),
            },
            ImportColumn {
                source: 0,
                target: "note".into(),
            },
        ],
        batch_rows: None,
    };
    assert_eq!(import(&h, &more, &plan, false).await.unwrap(), 2);
    let r = sql(
        &h,
        &format!("SELECT note, big FROM {table} WHERE id >= 10 ORDER BY id"),
    )
    .await;
    assert_eq!(
        r.rows,
        vec![
            vec![json!("x,y"), Value::Null],
            vec![Value::Null, Value::Null]
        ]
    );
    sql(&h, &format!("DROP TABLE {table}")).await;
}

#[tokio::test]
async fn a_failed_import_leaves_nothing_behind() {
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    // The last row does not fit the column: the server refuses it after two rows were sent.
    let path = write(&dir, "bad.csv", b"id,n\n1,1\n2,2\n3,4\n4,not a number\n");
    let table = "imp_failed";
    sql(&h, &format!("DROP TABLE IF EXISTS {table}")).await;
    let plan = new_table(table, &[("id", "bigint"), ("n", "integer")]);
    let e = import(&h, &path, &plan, false).await.unwrap_err();
    assert!(matches!(e, CoreError::Database(_)), "{e:?}");
    // Not even the table: CREATE TABLE was part of the same transaction.
    assert!(!exists(&h, table).await);

    // The same into an existing table: its rows are untouched.
    sql(
        &h,
        &format!("CREATE TABLE {table} (id bigint, n integer); INSERT INTO {table} VALUES (0, 0)"),
    )
    .await;
    let mut existing = plan.clone();
    existing.create = None;
    assert!(import(&h, &path, &existing, false).await.is_err());
    // A file that breaks half way (a record with too few fields) is a reader error.
    let torn = write(&dir, "torn.csv", b"id,n\n1,1\n2,2\n3,3\n4\n");
    let e = import(&h, &torn, &existing, false).await.unwrap_err();
    assert!(e.to_string().contains("record 5 has 1 fields"), "{e}");
    // A table that already exists is not replaced.
    assert!(import(&h, &path, &plan, false).await.is_err());
    let r = sql(&h, &format!("SELECT count(*) FROM {table}")).await;
    assert_eq!(r.rows[0][0], json!("1"));
    sql(&h, &format!("DROP TABLE {table}")).await;
}

/// An import holds a session for as long as the file takes, so it is counted with the tabs'
/// queries: when a tab keeps the only session for its open transaction, the import is refused
/// at once with the reason instead of waiting in the pool's queue.
#[tokio::test]
async fn an_import_is_refused_at_once_while_tabs_use_every_session() {
    use vibelens_core::pg::PgTab;
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    let path = write(&dir, "two.csv", b"id\n1\n2\n");
    let table = "imp_capped";
    sql(&h, &format!("DROP TABLE IF EXISTS {table}")).await;
    let plan = new_table(table, &[("id", "bigint")]);

    // A manual-commit tab runs a statement: its transaction stays open on the one session.
    let tab = PgTab {
        key: "t".into(),
        manual: true,
        expect_open: false,
        alongside: false,
    };
    let (tx, mut rx) = mpsc::channel(64);
    let unsent = h
        .execute_stream_unsent(
            "q".into(),
            "SELECT 1",
            &ExecOptions::default(),
            &CancellationToken::new(),
            &tx,
            true,
            Some(&tab),
        )
        .await;
    assert!(unsent.is_none(), "{unsent:?}");
    drop(tx);
    while rx.recv().await.is_some() {}
    assert_eq!(h.kept_sessions(), 1);

    let started = std::time::Instant::now();
    let e = import(&h, &path, &plan, false).await.unwrap_err();
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    assert!(e.to_string().contains("1 of its 1 sessions"), "{e}");

    // The transaction ended, the session went back (reset), and the import runs on it.
    h.tab_end("t", false).await.expect("rollback");
    assert_eq!(import(&h, &path, &plan, false).await.unwrap(), 2);
    sql(&h, &format!("DROP TABLE {table}")).await;
}

#[tokio::test]
async fn a_read_only_import_is_refused_before_anything_runs() {
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    let path = write(&dir, "ro.csv", b"id\n1\n");
    let table = "imp_read_only";
    sql(&h, &format!("DROP TABLE IF EXISTS {table}")).await;
    let plan = new_table(table, &[("id", "bigint")]);
    let e = import(&h, &path, &plan, true).await.unwrap_err();
    assert!(matches!(e, CoreError::PolicyDenied(_)), "{e:?}");
    assert!(!exists(&h, table).await);
}

#[tokio::test]
async fn a_cancelled_import_is_rolled_back() {
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    let mut csv = String::from("id,pad\n");
    for i in 0..200_000 {
        csv.push_str(&format!("{i},{}\n", "x".repeat(40)));
    }
    let path = write(&dir, "large.csv", csv.as_bytes());
    let table = "imp_cancelled";
    sql(&h, &format!("DROP TABLE IF EXISTS {table}")).await;
    let mut plan = new_table(table, &[("id", "bigint"), ("pad", "text")]);
    plan.batch_rows = Some(1_000);

    let cancel = CancellationToken::new();
    let (tx, mut rx) = mpsc::channel(4096);
    let stop = cancel.clone();
    // Cancel once rows are demonstrably flowing.
    let watcher = tokio::spawn(async move {
        while let Some(n) = rx.recv().await {
            if n >= 20_000 {
                stop.cancel();
                return n;
            }
        }
        0
    });
    let out = h
        .import_file(
            path.clone(),
            CsvOptions::default(),
            &plan,
            false,
            &cancel,
            &tx,
        )
        .await;
    assert!(matches!(out, Err(CoreError::Cancelled)), "{out:?}");
    assert!(watcher.await.unwrap() >= 20_000);
    assert!(!exists(&h, table).await);

    // Already cancelled: nothing starts. And the pool still works afterwards.
    let out = h
        .import_file(
            path.clone(),
            CsvOptions::default(),
            &plan,
            false,
            &cancel,
            &tx,
        )
        .await;
    assert!(matches!(out, Err(CoreError::Cancelled)));
    drop(tx);
    assert_eq!(import(&h, &path, &plan, false).await.unwrap(), 200_000);
    let r = sql(&h, &format!("SELECT count(*), sum(id) FROM {table}")).await;
    assert_eq!(r.rows[0], vec![json!("200000"), json!("19999900000")]);
    sql(&h, &format!("DROP TABLE {table}")).await;
}

#[cfg(feature = "iceberg")]
#[tokio::test]
async fn a_result_exported_to_parquet_imports_back_the_same() {
    let Some(h) = handle().await else { return };
    let dir = tempfile::tempdir().unwrap();
    let source = "imp_pq_source";
    let copy = "imp_pq_copy";
    sql(
        &h,
        &format!("DROP TABLE IF EXISTS {source}; DROP TABLE IF EXISTS {copy}"),
    )
    .await;
    sql(
        &h,
        &format!(
            "CREATE TABLE {source} (i2 smallint, i4 integer, i8 bigint, f4 real, f8 double precision, b boolean, \
             t text, n numeric(20,6), ts timestamp, tz timestamptz, d date, raw bytea, j jsonb); \
             INSERT INTO {source} VALUES \
             (-7, 2000000000, 9223372036854775807, 1.5, 0.1, true, E'quote \" tab\\t nl\\n back\\\\ Zoë 🙂', \
              -12345678901234.567890, '2024-02-29 23:59:59.123456', '2024-02-29 23:59:59.5+02', '1969-12-31', \
              '\\xdeadbeef00', '{{\"a\": [1, \"x\"]}}'), \
             (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
             (0, 0, -9223372036854775808, 'NaN', '-Infinity', false, '', 0.000001, '0001-01-01 00:00:00', \
              '1970-01-01 00:00:00+00', '9999-12-31', '\\x', '[]')"
        ),
    )
    .await;

    // Export: the result as the grid would hold it.
    let result = sql(
        &h,
        &format!("SELECT * FROM {source} ORDER BY i2 NULLS LAST"),
    )
    .await;
    let out = transfer::result_to_parquet(&result.columns, &result.rows).unwrap();
    assert_eq!(out.rows, 3);
    let types: Vec<&str> = out.columns.iter().map(|c| c.arrow_type.as_str()).collect();
    assert_eq!(
        &types[..7],
        [
            "Int16", "Int32", "Int64", "Float32", "Float64", "Boolean", "Utf8"
        ]
    );
    assert_eq!(types[7], "Decimal128(20, 6)");
    assert_eq!(
        (types[10], types[11], types[12]),
        ("Date32", "Binary", "Utf8")
    );
    assert!(out.columns.iter().all(|c| !c.as_text), "{:?}", out.columns);
    let path = write(&dir, "export.parquet", &out.bytes);

    // Import: the file's own types become the new table's.
    let seen = transfer::inspect(&path, &CsvOptions::default()).unwrap();
    assert_eq!(seen.rows, 3);
    let cols: Vec<(&str, &str)> = seen
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.pg_type.as_str()))
        .collect();
    assert_eq!(
        cols,
        [
            ("i2", "smallint"),
            ("i4", "integer"),
            ("i8", "bigint"),
            ("f4", "real"),
            ("f8", "double precision"),
            ("b", "boolean"),
            ("t", "text"),
            ("n", "numeric(20,6)"),
            ("ts", "timestamp"),
            ("tz", "timestamptz"),
            ("d", "date"),
            ("raw", "bytea"),
            ("j", "text"),
        ]
    );
    assert_eq!(
        import(&h, &path, &new_table(copy, &cols), false)
            .await
            .unwrap(),
        3
    );

    // Compared in the database, so nothing is lost to formatting. json came back as text.
    // (A JSON `null` is not in the data: a cell cannot tell it from SQL NULL, in any export.)
    let diff = sql(
        &h,
        &format!(
            "SELECT count(*) FROM (\
               (SELECT i2, i4, i8, f4, f8, b, t, n, ts, tz, d, raw, j::text FROM {source} \
                EXCEPT ALL SELECT i2, i4, i8, f4, f8, b, t, n, ts, tz, d, raw, j::jsonb::text FROM {copy}) \
               UNION ALL \
               (SELECT i2, i4, i8, f4, f8, b, t, n, ts, tz, d, raw, j::jsonb::text FROM {copy} \
                EXCEPT ALL SELECT i2, i4, i8, f4, f8, b, t, n, ts, tz, d, raw, j::text FROM {source})) x"
        ),
    )
    .await;
    assert_eq!(diff.rows[0][0], json!("0"));
    let n = sql(&h, &format!("SELECT count(*) FROM {copy}")).await;
    assert_eq!(n.rows[0][0], json!("3"));
    sql(&h, &format!("DROP TABLE {source}; DROP TABLE {copy}")).await;
}

#[cfg(feature = "iceberg")]
#[tokio::test]
async fn a_masked_result_exported_to_parquet_holds_no_real_value() {
    let Some(h) = handle().await else { return };
    // What the app does on a masking connection: the result is masked in Rust, the webview
    // holds only that, and the export is made from what the webview holds.
    let mut result = sql(
        &h,
        "SELECT 1 AS id, 'ada.lovelace@corp-mail.test' AS email, 4111111111111111 AS card_number, \
         'write to grace.hopper@corp-mail.test today' AS note, 12.5::numeric AS amount",
    )
    .await;
    vibelens_core::masking::mask_result(&mut result);
    assert!(vibelens_core::masking::is_masked_cell(&result.rows[0][1]));

    let out = transfer::result_to_parquet(&result.columns, &result.rows).unwrap();
    let file = String::from_utf8_lossy(&out.bytes);
    for real in [
        "ada.lovelace",
        "grace.hopper",
        "corp-mail.test",
        "4111111111111111",
        "$masked",
    ] {
        assert!(!file.contains(real), "the Parquet file contains {real:?}");
    }
    assert!(file.contains(transfer::MASKED_PLACEHOLDER));
    // The masked columns became text; the others kept their types.
    let by_name = |n: &str| out.columns.iter().find(|c| c.name == n).unwrap();
    assert_eq!(by_name("id").arrow_type, "Int32");
    assert_eq!(by_name("email").arrow_type, "Utf8");
    assert!(by_name("card_number").as_text);
    assert_eq!(by_name("amount").arrow_type, "Decimal128(3, 1)");
}
