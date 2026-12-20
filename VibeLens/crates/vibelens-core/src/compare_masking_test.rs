//! Does personal-data masking break the Compare schemas tab (`src/components/compare`)?
//!
//! Its catalog reads are deliberately not exempt from masking (`masking/catalog.rs`,
//! `the_compare_tab_reads_are_not_exempt`), so the definitions they return go through the same
//! [`ResultMasker`] as a query typed in a SQL tab. These tests push rows as PostgreSQL 17
//! returns them through that masker, built from the statements in the fixture.
//!
//! What must hold:
//!
//! * ordinary names, types, defaults, constraint, index, view and routine definitions arrive
//!   untouched, and no column alias is masked by its name;
//! * a definition that holds personal data (an e-mail address in a default or in a check
//!   constraint) arrives as a marker cell and never as altered text, so `parseSnapshot` reports
//!   the object as "could not be read" instead of comparing or scripting half a definition.

use serde_json::{Value, json};

use crate::masking::{ResultMasker, is_masked_cell, names};
use crate::model::{Cell, ColumnMeta, EngineKind, QueryEvent};

/// The result columns of each read of `pgSchemaCompare.ts`, with the types PostgreSQL reports.
const READS: &[(&str, &[(&str, &str)])] = &[
    ("AS path_list", &[("path_list", "text")]),
    (
        "AS part_key",
        &[
            ("rel", "name"),
            ("part_key", "text"),
            ("trigger_count", "text"),
            ("policy_count", "text"),
            ("rls", "text"),
        ],
    ),
    (
        "AS col_type",
        &[
            ("rel", "name"),
            ("col", "name"),
            ("col_type", "text"),
            ("not_null", "text"),
            ("default_expr", "text"),
            ("ident", "text"),
            ("gen", "text"),
        ],
    ),
    (
        "AS con_type",
        &[
            ("rel", "name"),
            ("con", "name"),
            ("con_type", "text"),
            ("def", "text"),
        ],
    ),
    (
        "AS idx",
        &[("rel", "name"), ("idx", "name"), ("def", "text")],
    ),
    (
        "AS cols",
        &[
            ("rel", "name"),
            ("rel_kind", "text"),
            ("def", "text"),
            ("cols", "text"),
        ],
    ),
    (
        "AS seq_type",
        &[
            ("rel", "name"),
            ("seq_type", "text"),
            ("start_v", "text"),
            ("step_v", "text"),
            ("min_v", "text"),
            ("max_v", "text"),
            ("cache_v", "text"),
            ("cycles", "text"),
            ("owned_rel", "name"),
            ("owned_col", "name"),
        ],
    ),
    (
        "AS fn_kind",
        &[
            ("fn", "name"),
            ("fn_kind", "text"),
            ("args", "text"),
            ("result", "text"),
            ("def", "text"),
        ],
    ),
    ("AS enum_type", &[("enum_type", "name"), ("label", "name")]),
];

fn compare_reads() -> Vec<String> {
    let f: Value =
        serde_json::from_str(include_str!("../tests/fixtures/access_statements.json")).unwrap();
    f["postgres"]["compareReads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect()
}

/// The fixture's statement of the read that has `marker` among its result columns.
fn read_of(marker: &str) -> (String, &'static [(&'static str, &'static str)]) {
    let cols = READS.iter().find(|(m, _)| *m == marker).unwrap().1;
    let reads = compare_reads();
    let found: Vec<&String> = reads
        .iter()
        .filter(|s| s.contains(&format!(" {marker}")))
        .collect();
    assert_eq!(found.len(), 1, "{marker}");
    (found[0].clone(), cols)
}

/// The rows as the webview receives them (the streaming path of every SQL command).
fn through(marker: &str, rows: &[Vec<Cell>]) -> Vec<Vec<Cell>> {
    let (sql, cols) = read_of(marker);
    let mut masker = ResultMasker::for_script(EngineKind::Postgres, &sql);
    // These reads are checked value by value: that is the point of the tests below.
    assert!(!masker.is_exempt(), "{sql}");
    masker.apply(QueryEvent::Columns {
        statement_index: 0,
        columns: cols
            .iter()
            .map(|(name, ty)| ColumnMeta {
                name: (*name).into(),
                type_name: (*ty).into(),
                type_oid: 0,
            })
            .collect(),
    });
    for row in rows {
        assert_eq!(row.len(), cols.len(), "{marker}");
    }
    match masker.apply(QueryEvent::Rows {
        statement_index: 0,
        rows: rows.to_vec(),
    }) {
        QueryEvent::Rows { rows, .. } => rows,
        other => panic!("{other:?}"),
    }
}

fn strings(row: &[&str]) -> Vec<Cell> {
    row.iter().map(|s| json!(s)).collect()
}

#[test]
fn every_read_is_described_and_no_column_is_masked_by_its_name() {
    // The nine schema reads; the two picker lists are covered in `masking/catalog.rs`.
    assert_eq!(READS.len(), 9);
    for (marker, cols) in READS {
        read_of(marker);
        for (name, ty) in *cols {
            assert_eq!(names::kind_from_name(name, ty), None, "{name}");
        }
    }
}

#[test]
fn ordinary_definitions_arrive_untouched() {
    let cases: Vec<(&str, Vec<Vec<Cell>>)> = vec![
        ("AS path_list", vec![strings(&["sales\npublic"])]),
        (
            "AS part_key",
            vec![
                vec![
                    json!("orders"),
                    Value::Null,
                    json!("2"),
                    json!("0"),
                    json!("false"),
                ],
                strings(&["events", "RANGE (created_at)", "0", "1", "true"]),
            ],
        ),
        (
            "AS col_type",
            vec![
                vec![
                    json!("customers"),
                    json!("id"),
                    json!("bigint"),
                    json!("true"),
                    Value::Null,
                    json!("a"),
                    json!(""),
                ],
                strings(&[
                    "customers",
                    "email",
                    "character varying(320)",
                    "true",
                    "''::character varying",
                    "",
                    "",
                ]),
                strings(&[
                    "customers",
                    "first_name",
                    "text",
                    "false",
                    "'unknown'::text",
                    "",
                    "",
                ]),
                strings(&[
                    "orders",
                    "id",
                    "integer",
                    "true",
                    "nextval('sales.orders_id_seq'::regclass)",
                    "",
                    "",
                ]),
                strings(&[
                    "orders",
                    "created_at",
                    "timestamp with time zone",
                    "true",
                    "now()",
                    "",
                    "",
                ]),
                strings(&["orders", "ref", "uuid", "true", "gen_random_uuid()", "", ""]),
                strings(&[
                    "orders",
                    "total",
                    "numeric(12,2)",
                    "false",
                    "((quantity)::numeric * price)",
                    "",
                    "s",
                ]),
                strings(&[
                    "orders",
                    "valid_from",
                    "date",
                    "false",
                    "'2020-01-01'::date",
                    "",
                    "",
                ]),
            ],
        ),
        (
            "AS con_type",
            vec![
                strings(&["orders", "orders_pkey", "p", "PRIMARY KEY (id)"]),
                strings(&[
                    "orders",
                    "orders_customer_id_fkey",
                    "f",
                    "FOREIGN KEY (customer_id) REFERENCES sales.customers(id) ON DELETE CASCADE",
                ]),
                strings(&["customers", "customers_email_key", "u", "UNIQUE (email)"]),
                strings(&[
                    "orders",
                    "amount_ok",
                    "c",
                    "CHECK (((amount >= (0)::numeric) AND (amount < (1000000)::numeric)))",
                ]),
                strings(&[
                    "customers",
                    "phone_len",
                    "c",
                    "CHECK ((char_length(phone) >= 7))",
                ]),
            ],
        ),
        (
            "AS idx",
            vec![strings(&[
                "customers",
                "customers_email_idx",
                "CREATE UNIQUE INDEX customers_email_idx ON sales.customers USING btree (lower((email)::text)) WHERE (deleted_at IS NULL)",
            ])],
        ),
        (
            "AS cols",
            vec![strings(&[
                "active_customers",
                "v",
                " SELECT id,\n    email,\n    first_name\n   FROM sales.customers\n  WHERE deleted_at IS NULL;",
                "id bigint\nemail character varying(320)\nfirst_name text",
            ])],
        ),
        (
            "AS seq_type",
            vec![
                vec![
                    json!("orders_id_seq"),
                    json!("integer"),
                    json!("1"),
                    json!("1"),
                    Value::Null,
                    Value::Null,
                    json!("1"),
                    json!("false"),
                    json!("orders"),
                    json!("id"),
                ],
                vec![
                    json!("ticket_seq"),
                    json!("bigint"),
                    json!("100000"),
                    json!("-5"),
                    json!("-500"),
                    json!("100000"),
                    json!("20"),
                    json!("true"),
                    Value::Null,
                    Value::Null,
                ],
            ],
        ),
        (
            "AS fn_kind",
            vec![
                strings(&[
                    "order_total",
                    "f",
                    "p_order integer, VARIADIC extras numeric[]",
                    "numeric",
                    "CREATE OR REPLACE FUNCTION sales.order_total(p_order integer, VARIADIC extras numeric[])\n RETURNS numeric\n LANGUAGE plpgsql\nAS $function$ BEGIN RETURN (SELECT sum(amount) FROM sales.orders WHERE id = p_order); END; $function$\n",
                ]),
                vec![
                    json!("archive"),
                    json!("p"),
                    json!("INOUT n integer"),
                    Value::Null,
                    json!(
                        "CREATE OR REPLACE PROCEDURE sales.archive(INOUT n integer)\n LANGUAGE plpgsql\nAS $procedure$ BEGIN n := n + 1; END; $procedure$\n"
                    ),
                ],
            ],
        ),
        (
            "AS enum_type",
            vec![
                strings(&["mood", "sad"]),
                strings(&["mood", "ok"]),
                strings(&["order_state", "shipped"]),
            ],
        ),
    ];
    assert_eq!(cases.len(), READS.len());
    for (marker, rows) in cases {
        assert_eq!(through(marker, &rows), rows, "{marker}");
    }
}

/// Which cells of a row came back as a marker.
fn masked(marker: &str, row: &[&str]) -> Vec<usize> {
    let out = through(marker, &[strings(row)]);
    let mut at = Vec::new();
    for (i, (before, after)) in row.iter().zip(&out[0]).enumerate() {
        if is_masked_cell(after) {
            at.push(i);
        } else {
            // Never altered text: a cell is the value the server sent, or a marker.
            assert_eq!(after, &json!(before), "{marker}");
        }
    }
    at
}

#[test]
fn a_definition_holding_personal_data_arrives_as_a_marker() {
    // An e-mail address as a column default: the default is masked, the names are not.
    assert_eq!(
        masked(
            "AS col_type",
            &[
                "customers",
                "contact",
                "text",
                "false",
                "'jane.doe@example.com'::text",
                "",
                ""
            ]
        ),
        [4]
    );
    // …and in a check constraint.
    assert_eq!(
        masked(
            "AS con_type",
            &[
                "customers",
                "not_the_admin",
                "c",
                "CHECK ((email <> 'admin@example.com'::text))"
            ]
        ),
        [3]
    );
    // …in a view, and in the body of a function.
    assert_eq!(
        masked(
            "AS cols",
            &[
                "staff",
                "v",
                " SELECT id FROM sales.customers WHERE email = 'jane.doe@example.com'::text;",
                "id bigint"
            ]
        ),
        [2]
    );
    assert_eq!(
        masked(
            "AS fn_kind",
            &[
                "notify",
                "f",
                "",
                "void",
                "CREATE OR REPLACE FUNCTION sales.notify()\n RETURNS void\n LANGUAGE plpgsql\nAS $function$ BEGIN PERFORM mail('ops@example.com'); END; $function$\n"
            ]
        ),
        [4]
    );
}

/// How often does this get in the way? The literals that schemas really carry in constraints
/// (patterns for an e-mail address or a phone number, dates, uuids, country codes, hosts, the
/// bounds of a bigint) are not personal data and arrive untouched; only an actual address or
/// number does not.
#[test]
fn patterns_and_ordinary_literals_in_a_constraint_are_not_masked() {
    for def in [
        "CHECK ((email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$'::text))",
        "CHECK ((email ~~ '%@%'::text))",
        "CHECK ((email ~~ '%_@_%._%'::text))",
        "CHECK ((phone ~ '^\\+?[0-9]{7,15}$'::text))",
        "CHECK ((n < '9223372036854775807'::bigint))",
        "CHECK ((born > '1900-01-01'::date))",
        "CHECK ((id <> 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid))",
        "CHECK ((country = ANY (ARRAY['ZA'::text, 'GB'::text])))",
        "CHECK ((domain = 'example.com'::text))",
        "CHECK ((url ~~ 'https://%'::text))",
    ] {
        assert!(
            masked("AS con_type", &["t", "c", "c", def]).is_empty(),
            "{def}"
        );
    }
    // The bounds of a sequence, as text: the limits of the integer types are not card numbers.
    for v in [
        "9223372036854775807",
        "2147483647",
        "1000000000",
        "99999999999",
    ] {
        let row = ["s", "bigint", v, "1", "1", v, "1", "false", "t", "id"];
        assert!(masked("AS seq_type", &row).is_empty(), "{v}");
    }
    // A number that passes for a payment card is masked wherever it stands, also as the start
    // of a sequence: that sequence is then reported as "could not be read".
    let card = "4111111111111111";
    assert_eq!(
        masked(
            "AS con_type",
            &["t", "c", "c", "CHECK ((code <> '4111111111111111'::text))"]
        ),
        [3]
    );
    let row = ["s", "bigint", card, "1", "1", card, "1", "false", "t", "id"];
    assert_eq!(masked("AS seq_type", &row), [2, 5]);
}
