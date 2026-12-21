//! Does personal-data masking break the Permissions tab (`src/components/access/pgObjectAccess.ts`)?
//!
//! Its reads are deliberately not exempt from masking (`masking/catalog.rs`,
//! `the_permissions_tab_reads_are_not_exempt`), so every row they return goes through the same
//! [`ResultMasker`] as a query typed in a SQL tab. These tests push rows as PostgreSQL 17 returns
//! them (and as `pg/codec.rs` decodes them: `text` → string, `bool` → boolean, `int4` → number,
//! `int8` → string) through that masker, built from the statements in the fixture, and through
//! [`mask_result`] (the agent's path, which never exempts anything).
//!
//! What must hold:
//!
//! * role oids, privilege names, booleans, `server_version_num`, object kinds and ordinary
//!   names and argument lists arrive untouched, and no column alias is masked by its name;
//! * a schema, object or argument name that itself looks like personal data **is** masked (that
//!   is masking working), as a marker cell and never as altered text, so `parseAcl` and
//!   `parseContained` can tell and leave the object out with a warning.

use serde_json::{Value, json};

use crate::masking::{self, MASKED_KEY, ResultMasker, is_masked_cell, names};
use crate::model::{Cell, ColumnMeta, EngineKind, QueryEvent, QueryResult};

/// `aclQuery`: names and types as `\gdesc` reports them on PostgreSQL 17.
const ACL_COLUMNS: &[(&str, &str)] = &[
    ("owner_oid", "text"),
    ("acl_default", "bool"),
    ("grantee_oid", "text"),
    ("grantor_oid", "text"),
    ("privilege", "text"),
    ("grantable", "bool"),
    ("version_num", "text"),
    ("column_acls", "int8"),
];

/// `containedQuery`.
const CONTAINED_COLUMNS: &[(&str, &str)] = &[
    ("obj_kind", "text"),
    ("obj_schema", "text"),
    ("obj_name", "text"),
    ("obj_args", "text"),
    ("owner_oid", "text"),
];

/// Every privilege `aclexplode` can report on a database, schema, relation, sequence or routine.
const PRIVILEGES: &[&str] = &[
    "CONNECT",
    "CREATE",
    "TEMPORARY",
    "USAGE",
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
    "MAINTAIN",
    "EXECUTE",
];

const KINDS: &[&str] = &[
    "schema",
    "table",
    "partitionedTable",
    "foreignTable",
    "view",
    "materializedView",
    "sequence",
    "function",
    "procedure",
];

fn columns(cols: &[(&str, &str)]) -> Vec<ColumnMeta> {
    cols.iter()
        .map(|(name, ty)| ColumnMeta {
            name: (*name).into(),
            type_name: (*ty).into(),
            type_oid: 0,
        })
        .collect()
}

fn object_reads() -> Vec<String> {
    let f: Value =
        serde_json::from_str(include_str!("../tests/fixtures/access_statements.json")).unwrap();
    let reads: Vec<String> = f["postgres"]["objectReads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect();
    assert!(!reads.is_empty());
    reads
}

fn is_acl_read(sql: &str) -> bool {
    sql.contains(" AS grantee_oid")
}

/// The rows as the webview receives them for `sql` (the streaming path of every SQL command).
fn through_the_stream(sql: &str, cols: &[(&str, &str)], rows: &[Vec<Cell>]) -> Vec<Vec<Cell>> {
    let mut masker = ResultMasker::for_script(EngineKind::Postgres, sql);
    masker.apply(QueryEvent::Columns {
        statement_index: 0,
        columns: columns(cols),
    });
    match masker.apply(QueryEvent::Rows {
        statement_index: 0,
        rows: rows.to_vec(),
    }) {
        QueryEvent::Rows { rows, .. } => rows,
        other => panic!("{other:?}"),
    }
}

/// The rows as a collected result is masked (no exemption, whatever the statement).
fn through_the_collected_result(cols: &[(&str, &str)], rows: &[Vec<Cell>]) -> Vec<Vec<Cell>> {
    let mut res = QueryResult {
        columns: columns(cols),
        rows: rows.to_vec(),
        row_count: rows.len(),
        truncated: false,
        command_tag: None,
        rows_affected: None,
        elapsed_ms: 0,
    };
    masking::mask_result(&mut res);
    res.rows
}

/// Every way `rows` of one kind of read can be masked, each with whether values were checked
/// (`true`) or the statement was judged a catalog read (`false`): as a collected result, and by
/// each read of that kind in the fixture. Every privilege read is fully masked; of the
/// contained reads only the list of a database's schemas (`pg_namespace` alone) is a catalog
/// read by the existing rules.
fn every_masking(acl: bool, rows: &[Vec<Cell>]) -> Vec<(bool, Vec<Vec<Cell>>)> {
    let cols = if acl { ACL_COLUMNS } else { CONTAINED_COLUMNS };
    let mut out = vec![(true, through_the_collected_result(cols, rows))];
    let mut full = 0;
    for sql in object_reads().iter().filter(|s| is_acl_read(s) == acl) {
        let checked = !ResultMasker::for_script(EngineKind::Postgres, sql).is_exempt();
        assert!(checked || !acl, "{sql}");
        full += usize::from(checked);
        out.push((checked, through_the_stream(sql, cols, rows)));
    }
    // Without a fully masked stream the tests below would prove nothing.
    assert!(full >= 2);
    out
}

fn acl_row(
    owner: &str,
    grantee: &str,
    grantor: &str,
    privilege: &str,
    grantable: bool,
) -> Vec<Cell> {
    vec![
        json!(owner),
        json!(false),
        json!(grantee),
        json!(grantor),
        json!(privilege),
        json!(grantable),
        json!("170011"),
        json!("1"),
    ]
}

/// Oids worth trying: the edges of every length from 1 to 10 digits, the ones named in the
/// task, some that pass the Luhn check, and a sweep across the whole 32-bit range.
fn oids() -> Vec<u32> {
    let mut v: Vec<u32> = vec![0, 10, 16384, 16385, 32861, u32::MAX];
    for len in 1..=10u32 {
        let low = 10u64.pow(len - 1);
        let high = (10u64.pow(len) - 1).min(u64::from(u32::MAX));
        for x in [low, low + 1, (low + high) / 2, high - 1, high] {
            v.push(u32::try_from(x).unwrap());
        }
    }
    // Nine and ten digits are where digit patterns start being looked for at all.
    v.extend([
        123_456_789,
        219_099_999,
        78_051_120,
        999_999_999,
        1_000_000_008,
        1_234_567_897,
        4_111_111_111,
        4_242_424_242,
        4_000_000_002,
    ]);
    let mut x: u64 = 0;
    while x <= u64::from(u32::MAX) {
        v.push(u32::try_from(x).unwrap());
        x += 104_729;
    }
    v
}

#[test]
fn rows_of_the_privileges_read_arrive_as_they_were_sent() {
    // An object with an empty access list gives one row without a grantee.
    let mut rows = vec![vec![
        json!("10"),
        json!(true),
        Value::Null,
        Value::Null,
        Value::Null,
        Value::Null,
        json!("170011"),
        json!(0),
    ]];
    for p in PRIVILEGES {
        rows.push(acl_row("10", "0", "10", p, false));
        rows.push(acl_row("10", "32861", "16384", p, true));
        rows.push(acl_row("4294967295", "4294967295", "1000000008", p, true));
    }
    // Servers from 9.6 to 18, and a table with many columns that have grants of their own.
    for (version, column_acls) in [
        ("90624", json!(0)),
        ("100023", json!("3")),
        ("160004", json!("1600")),
        ("170011", json!("12")),
        ("180001", json!(0)),
    ] {
        let mut r = acl_row("10", "16385", "10", "SELECT", false);
        r[6] = json!(version);
        r[7] = column_acls;
        rows.push(r);
    }
    for (_, masked) in every_masking(true, &rows) {
        assert_eq!(masked, rows);
    }
}

#[test]
fn no_role_oid_is_taken_for_personal_data() {
    let oids = oids();
    assert!(oids.len() > 40_000);
    let rows: Vec<Vec<Cell>> = oids
        .iter()
        .map(|o| {
            let o = o.to_string();
            acl_row(&o, &o, &o, "SELECT", false)
        })
        .collect();
    for (_, masked) in every_masking(true, &rows) {
        assert_eq!(masked, rows);
    }
    let contained: Vec<Vec<Cell>> = oids
        .iter()
        .map(|o| {
            vec![
                json!("table"),
                json!("sales"),
                json!("orders"),
                json!(""),
                json!(o.to_string()),
            ]
        })
        .collect();
    for (_, masked) in every_masking(false, &contained) {
        assert_eq!(masked, contained);
    }
    // Not because of the alias: `*_oid` columns skip digit patterns, but an oid survives with
    // them switched on too, as text and as a number. No detector matches a bare run of ten
    // digits or fewer (a card needs 13, an ID number 13, an SSN its dashes, a phone its `+`).
    for o in &oids {
        for mut cell in [json!(o.to_string()), json!(o)] {
            let before = cell.clone();
            masking::mask_value(&mut cell, true);
            assert_eq!(cell, before);
        }
    }
}

#[test]
fn rows_of_the_contained_read_arrive_as_they_were_sent() {
    let row = |kind: &str, schema: &str, name: &str, args: &str, owner: &str| -> Vec<Cell> {
        vec![
            json!(kind),
            json!(schema),
            json!(name),
            json!(args),
            json!(owner),
        ]
    };
    let mut rows = vec![
        // As PostgreSQL 17 returned them for a test schema.
        row(
            "function",
            "perm_t",
            "f",
            "a integer, VARIADIC b text[]",
            "10",
        ),
        row("partitionedTable", "perm_t", "parted", "", "10"),
        row("procedure", "perm_t", "p", "INOUT \"we ird\" integer", "10"),
        row("sequence", "perm_t", "s", "", "32861"),
        row("table", "perm_t", "orders", "", "10"),
        row("view", "perm_t", "v", "", "16384"),
        row("schema", "", "public", "", "6171"),
        // Names that are about personal data without being it.
        row("table", "crm", "customer_emails", "", "10"),
        row("table", "crm", "phone_numbers", "", "10"),
        row("table", "hr", "passwords", "", "10"),
        row("sequence", "sales", "orders_2024_12_20_id_seq", "", "10"),
        row("table", "sales", "orders_p2024_12", "", "10"),
        row("table", "audit", "log_20241220093000", "", "10"),
        row("function", "crm", "notify", "email text, phone text", "10"),
        row(
            "function",
            "crm",
            "find_customer",
            "first_name text, last_name character varying, dob date, ssn text, ip inet, card_number numeric",
            "10",
        ),
        row(
            "function",
            "public",
            "uuid_generate_v5",
            "namespace uuid, name text",
            "10",
        ),
        row(
            "procedure",
            "ops",
            "rotate",
            "OUT token text, VARIADIC ids bigint[]",
            "10",
        ),
        row(
            "function",
            "geo",
            "st_distance",
            "geom1 public.geometry, geom2 public.geometry, \"1.5\" double precision",
            "10",
        ),
    ];
    for k in KINDS {
        rows.push(row(k, "sales", "orders", "", "10"));
    }
    for (_, masked) in every_masking(false, &rows) {
        assert_eq!(masked, rows);
    }
}

#[test]
fn no_column_alias_is_masked_by_its_name() {
    for (name, ty) in ACL_COLUMNS.iter().chain(CONTAINED_COLUMNS) {
        assert_eq!(names::kind_from_name(name, ty), None, "{name}");
        // As a JSON key or with no declared type, too.
        assert_eq!(names::kind_from_name(name, ""), None, "{name}");
    }
    // A value in such a column that does look like personal data is masked whatever the type
    // says, so the aliases cannot be used to smuggle a value past masking either.
    let rows = vec![vec![
        json!("ana@example.com"),
        json!(false),
        json!("16385"),
        json!("10"),
        json!("SELECT"),
        json!(false),
        json!("170011"),
        json!("0"),
    ]];
    for (_, masked) in every_masking(true, &rows) {
        assert!(is_masked_cell(&masked[0][0]));
        assert_eq!(masked[0][1..], rows[0][1..]);
    }
}

/// The marker a masked cell becomes, as the webview sees it; `pgObjectAccess.test.ts` feeds the
/// parsers this exact shape.
#[test]
fn a_name_that_looks_like_personal_data_becomes_a_marker_and_never_altered_text() {
    let cell = |schema: &str, name: &str, args: &str| -> Vec<Cell> {
        vec![
            json!("function"),
            json!(schema),
            json!(name),
            json!(args),
            json!("10"),
        ]
    };
    // (row, index of the cell that must be masked, kind)
    let cases: Vec<(Vec<Cell>, usize, &str)> = vec![
        // A schema per user, named after an e-mail role.
        (cell("ana@example.com", "orders", ""), 1, "email"),
        (cell("sales", "ana@example.com", ""), 2, "email"),
        (cell("sales", "export for ana@example.com", ""), 2, "email"),
        (cell("sales", "10.20.30.40", ""), 2, "ip address"),
        (cell("sales", "+27 82 555 0100", ""), 2, "phone"),
        (cell("sales", "4111111111111111", ""), 2, "card number"),
        (
            cell("sales", "notify", "\"ana@example.com\" inet"),
            3,
            "email",
        ),
        (
            cell("sales", "notify", "email text, \"ana@example.com\" text"),
            3,
            "email",
        ),
    ];
    for (row, at, kind) in cases {
        for (checked, masked) in every_masking(false, std::slice::from_ref(&row)) {
            let m = &masked[0];
            if !checked {
                // The list of a database's schemas: a catalog read, so the name arrives whole
                // and the schema can be granted on.
                assert_eq!(m, &row);
                continue;
            }
            for (i, c) in m.iter().enumerate() {
                if i != at {
                    assert_eq!(c, &row[i], "{row:?}");
                    continue;
                }
                // An object with one key, never a string: a parser that asks for text sees
                // nothing it could put into a statement.
                assert!(is_masked_cell(c), "{row:?}");
                assert!(!c.is_string());
                assert_eq!(c[MASKED_KEY]["kind"], kind, "{row:?}");
                let hint = &c[MASKED_KEY]["hint"];
                assert!(hint.is_null() || hint.is_string());
                assert_eq!(c.as_object().unwrap().len(), 1);
            }
        }
    }
}
