//! The statements the Roles & access tab sends (`src/components/access`), run through each
//! engine's own checks. The fixture is written by the frontend test
//! `src/components/access/__tests__/statements.fixture.test.ts`, which fails when it is stale.
//!
//! * A catalog read must be accepted in read-only mode and must not trip the production write
//!   guard, or the tab would ask for confirmation just to list roles.
//! * A change must be split into exactly the statements that were written (names and passwords
//!   in the fixture contain quotes, semicolons and comment markers) and be seen as a write, so
//!   the production guard asks before it runs.

use serde::Deserialize;

use crate::sql::StatementClass;

#[derive(Deserialize)]
struct Engine {
    reads: Vec<String>,
    /// PostgreSQL only: the reads of the Permissions tab (`pgObjectAccess.ts`). They are kept
    /// apart from `reads` because they are not exempt from personal-data masking (see
    /// `masking/catalog.rs` and `permissions_masking_test.rs`); here they are reads like any other.
    #[serde(default, rename = "objectReads")]
    object_reads: Vec<String>,
    /// PostgreSQL only: the reads of the Compare schemas tab (`pgSchemaCompare.ts`), kept apart
    /// for the same reason (see `masking/catalog.rs` and `compare_masking_test.rs`).
    #[serde(default, rename = "compareReads")]
    compare_reads: Vec<String>,
    writes: Vec<Write>,
}

#[derive(Deserialize)]
struct Write {
    script: String,
    statements: usize,
}

#[derive(Deserialize)]
struct Fixture {
    postgres: Engine,
    mysql: Engine,
    redshift: Engine,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../tests/fixtures/access_statements.json")).unwrap()
}

#[test]
fn postgres_statements() {
    let f = fixture().postgres;
    assert!(!f.reads.is_empty() && !f.object_reads.is_empty() && !f.writes.is_empty());
    // The nine catalog reads of a schema and the two lists of the pickers.
    assert_eq!(f.compare_reads.len(), 11);
    for sql in f
        .reads
        .iter()
        .chain(&f.object_reads)
        .chain(&f.compare_reads)
    {
        let c = crate::sql::classify(sql);
        assert_eq!(c.overall, StatementClass::ReadOnly, "{sql}");
        assert_eq!(crate::sql::split_statements(sql).len(), 1, "{sql}");
    }
    for w in &f.writes {
        assert_eq!(
            crate::sql::split_statements(&w.script).len(),
            w.statements,
            "{}",
            w.script
        );
        let c = crate::sql::classify(&w.script);
        assert!(c.overall >= StatementClass::Write, "{}", w.script);
    }
}

#[test]
fn mysql_statements() {
    let f = fixture().mysql;
    assert!(
        f.object_reads.is_empty(),
        "only PostgreSQL has a Permissions tab"
    );
    assert!(!f.reads.is_empty() && !f.writes.is_empty());
    for sql in &f.reads {
        crate::mysql::check_read_only(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
        assert_eq!(crate::mysql::prod_guard_reason(sql, true), None, "{sql}");
        assert_eq!(crate::mysql::split_script(sql).len(), 1, "{sql}");
    }
    for w in &f.writes {
        assert_eq!(
            crate::mysql::split_script(&w.script).len(),
            w.statements,
            "{}",
            w.script
        );
        assert!(
            crate::mysql::prod_guard_reason(&w.script, false).is_some(),
            "{}",
            w.script
        );
    }
}

#[test]
fn redshift_statements() {
    let f = fixture().redshift;
    assert!(
        f.object_reads.is_empty(),
        "only PostgreSQL has a Permissions tab"
    );
    assert!(!f.reads.is_empty() && !f.writes.is_empty());
    for sql in &f.reads {
        assert_eq!(
            crate::redshift::prod_guard_reason(sql, true).unwrap_or_else(|e| panic!("{sql}: {e}")),
            None,
            "{sql}"
        );
        crate::redshift::read_only_check(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
    for w in &f.writes {
        assert_eq!(
            crate::sql::split_statements(&w.script).len(),
            w.statements,
            "{}",
            w.script
        );
        let guard = crate::redshift::prod_guard_reason(&w.script, false)
            .unwrap_or_else(|e| panic!("{}: {e}", w.script));
        assert!(guard.is_some(), "{}", w.script);
    }
}

/// The Compare schemas tab reads definitions it must be able to compare, so none of its result
/// columns may carry a name that masking would take for personal data and hide wholesale.
#[test]
fn compare_read_columns_are_not_masked_by_name() {
    let f = fixture().postgres;
    assert_eq!(f.compare_reads.len(), 11);
    let mut seen = 0;
    for sql in &f.compare_reads {
        for part in sql.split(" AS ").skip(1) {
            let alias: String = part
                .chars()
                .take_while(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
                .collect();
            if alias.is_empty() {
                continue;
            }
            seen += 1;
            assert_eq!(
                crate::masking::names::kind_from_name(&alias, "text"),
                None,
                "{alias}"
            );
        }
    }
    assert!(seen >= 30, "{seen}");
}
