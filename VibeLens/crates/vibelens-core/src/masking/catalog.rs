//! Which statements read only identity and privilege catalogs, and so are not value-masked.
//!
//! The Roles & access tab lists roles, members and grants through the same execute commands as
//! user queries, then builds `GRANT`/`REVOKE` from the names it read. Role names are often
//! e-mail addresses (Microsoft Entra users: `AzureAD:ana@example.com`), so value masking would
//! hide them and break the tab. The webview cannot be trusted to say "this is internal", so
//! Rust decides from the statement text alone:
//!
//! * one statement, starting `SELECT` (MySQL also `SHOW GRANTS|DATABASES|SCHEMAS|TABLES|
//!   COLUMNS|INDEX|INDEXES|KEYS`);
//! * every relation after `FROM`, `JOIN` or a comma in a `FROM` list, at any depth, is on a
//!   short allow-list of role, privilege and structure catalogs (`pg_catalog.pg_roles`,
//!   `svv_user_grants`, `mysql.user`, …), never one that holds row data or statement text
//!   (`pg_stats`, `pg_stat_activity`, Redshift `stl_*`, `mysql.general_log`,
//!   `information_schema.processlist`);
//! * every function called is on a short allow-list (`count`, `aclexplode`, `current_user`, …);
//! * no `INTO`, no `WITH`, no variables; text that does not lex unambiguously fails;
//! * a statement with no relation at all may hold no string literal (so `SELECT 'x@y.z'` is
//!   still checked).
//!
//! Anything else is masked as usual. The exemption switches off value detection only: column
//! names that say "secret" (`authentication_string`, `rolpassword`) are still masked. The AI
//! agent's path never uses this exemption.

use crate::model::EngineKind;

/// A code token, from the engine's own lexer (`sql::name_tokens`, `mysql::lex::name_tokens`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NameTok {
    /// A keyword or identifier: lower-cased when bare, exact when quoted.
    Word(String),
    /// A string literal.
    Str,
    /// One punctuation byte.
    Punct(u8),
    /// A MySQL `@user` or `@@system` variable (allowed only in `SHOW GRANTS FOR 'u'@'h'`).
    Variable,
    /// Anything else (numbers, parameters).
    Other,
}

/// Catalog relations that hold role, privilege and structure metadata, read unqualified or
/// under `pg_catalog` (Postgres, Redshift).
const PG_CATALOGS: &[&str] = &[
    "pg_roles",
    "pg_user",
    "pg_group",
    "pg_auth_members",
    "pg_database",
    "pg_namespace",
    "pg_class",
    "pg_tables",
    "pg_views",
    "pg_indexes",
    "pg_attribute",
    "pg_type",
    "svv_roles",
    "svv_user_grants",
    "svv_role_grants",
    "svv_database_privileges",
    "svv_schema_privileges",
    "svv_relation_privileges",
    "svv_default_privileges",
];

/// `information_schema` views without row data or statement text.
const INFO_SCHEMA: &[&str] = &[
    "schemata",
    "tables",
    "views",
    "table_privileges",
    "column_privileges",
    "role_table_grants",
    "role_column_grants",
    "usage_privileges",
    "role_usage_grants",
    "routine_privileges",
    "role_routine_grants",
    "applicable_roles",
    "enabled_roles",
    "administrable_role_authorizations",
    "user_privileges",
    "schema_privileges",
];

/// MySQL's grant tables.
const MYSQL_TABLES: &[&str] = &[
    "user",
    "db",
    "tables_priv",
    "columns_priv",
    "procs_priv",
    "proxies_priv",
    "role_edges",
    "default_roles",
    "global_grants",
];

/// Functions a catalog read may call.
const FUNCTIONS: &[&str] = &[
    "count",
    "aclexplode",
    "current_user",
    "session_user",
    "user",
    "coalesce",
    "nullif",
    "lower",
    "upper",
    "array_agg",
    "string_agg",
    "pg_get_userbyid",
    "format_type",
    "has_table_privilege",
    "has_schema_privilege",
    "has_database_privilege",
];

/// Keywords that may be followed by `(` without being a function call.
const PAREN_KEYWORDS: &[&str] = &[
    "select", "from", "join", "lateral", "in", "exists", "any", "all", "some", "array", "cast",
    "over", "filter", "on", "using", "and", "or", "not", "as", "then", "else", "when", "where",
    "by", "distinct", "union", "values", "having", "case",
];

/// Keywords that end a `FROM` list at the current depth.
const CLAUSE_ENDS: &[&str] = &[
    "where",
    "group",
    "having",
    "order",
    "limit",
    "offset",
    "union",
    "intersect",
    "except",
    "window",
    "fetch",
    "for",
    "returning",
];

const MYSQL_SHOW: &[&str] = &[
    "grants",
    "databases",
    "schemas",
    "tables",
    "columns",
    "index",
    "indexes",
    "keys",
    "full",
];

/// Whether `sql`, run on a connection of `engine`, reads only identity and privilege catalogs.
pub fn is_catalog_read(engine: EngineKind, sql: &str) -> bool {
    let toks = match engine {
        EngineKind::Mysql => crate::mysql::lex::name_tokens(sql),
        EngineKind::Postgres | EngineKind::Redshift => crate::sql::name_tokens(sql),
        // Iceberg and Valkey have no roles tab; nothing there is exempt.
        EngineKind::Iceberg | EngineKind::Valkey => None,
    };
    toks.is_some_and(|t| tokens_are_catalog_read(engine, &t))
}

fn word(t: Option<&NameTok>) -> Option<&str> {
    match t {
        Some(NameTok::Word(w)) => Some(w),
        _ => None,
    }
}

fn is_punct(t: Option<&NameTok>, p: u8) -> bool {
    t == Some(&NameTok::Punct(p))
}

fn tokens_are_catalog_read(engine: EngineKind, toks: &[NameTok]) -> bool {
    match word(toks.first()) {
        Some("select") => {}
        Some("show") if engine == EngineKind::Mysql => {
            // `'user'@'host'` lexes as a string and a variable.
            return word(toks.get(1)).is_some_and(|w| MYSQL_SHOW.contains(&w))
                && !toks.iter().any(|t| is_punct(Some(t), b';'));
        }
        _ => return false,
    }
    let mut relations = 0usize;
    // Whether a `FROM` list is open at each parenthesis depth.
    let mut in_from: Vec<bool> = vec![false];
    let mut i = 0;
    while i < toks.len() {
        let t = &toks[i];
        match t {
            NameTok::Punct(b';') | NameTok::Variable => return false,
            NameTok::Punct(b'(') => in_from.push(false),
            NameTok::Punct(b')') => {
                in_from.pop();
                if in_from.is_empty() {
                    return false;
                }
            }
            NameTok::Punct(b',') if *in_from.last().unwrap_or(&false) => {
                match relation_at(engine, toks, i + 1) {
                    Some(n) => relations += n,
                    None => return false,
                }
            }
            NameTok::Word(w) => {
                let w = w.as_str();
                if matches!(w, "into" | "with") {
                    return false;
                }
                if is_punct(toks.get(i + 1), b'(')
                    && !FUNCTIONS.contains(&w)
                    && !PAREN_KEYWORDS.contains(&w)
                {
                    return false;
                }
                if matches!(w, "from" | "join") {
                    match relation_at(engine, toks, i + 1) {
                        Some(n) => relations += n,
                        None => return false,
                    }
                    if w == "from"
                        && let Some(open) = in_from.last_mut()
                    {
                        *open = true;
                    }
                } else if CLAUSE_ENDS.contains(&w)
                    && let Some(open) = in_from.last_mut()
                {
                    *open = false;
                }
            }
            _ => {}
        }
        i += 1;
    }
    relations > 0 || !toks.contains(&NameTok::Str)
}

/// Checks the relation starting at `i` (after `FROM`, `JOIN` or a `FROM`-list comma). Returns
/// how many catalog relations it named (0 for a subquery or an allowed function, whose insides
/// are checked as the scan goes on), or `None` when it is not allowed.
fn relation_at(engine: EngineKind, toks: &[NameTok], mut i: usize) -> Option<usize> {
    while matches!(word(toks.get(i)), Some("lateral" | "only")) {
        i += 1;
    }
    if is_punct(toks.get(i), b'(') {
        return Some(0);
    }
    let first = word(toks.get(i))?;
    let (schema, name, next) = if is_punct(toks.get(i + 1), b'.') {
        (Some(first), word(toks.get(i + 2))?, i + 3)
    } else {
        (None, first, i + 1)
    };
    if is_punct(toks.get(next), b'.') {
        // `db.schema.table`: a cross-database name is never a catalog read.
        return None;
    }
    if is_punct(toks.get(next), b'(') {
        // A table function; the function rule in the scan decides.
        return (schema.is_none() && FUNCTIONS.contains(&name)).then_some(0);
    }
    let allowed = match (engine, schema) {
        (EngineKind::Mysql, Some("mysql")) => MYSQL_TABLES.contains(&name),
        (EngineKind::Mysql, Some("information_schema")) => INFO_SCHEMA.contains(&name),
        (EngineKind::Mysql, _) => false,
        (_, None | Some("pg_catalog")) => PG_CATALOGS.contains(&name),
        (_, Some("information_schema")) => INFO_SCHEMA.contains(&name),
        _ => false,
    };
    allowed.then_some(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Engine {
        reads: Vec<String>,
        /// PostgreSQL only: the reads of the Permissions tab.
        #[serde(default, rename = "objectReads")]
        object_reads: Vec<String>,
        /// PostgreSQL only: the reads of the Compare schemas tab.
        #[serde(default, rename = "compareReads")]
        compare_reads: Vec<String>,
    }
    #[derive(serde::Deserialize)]
    struct Fixture {
        postgres: Engine,
        mysql: Engine,
        redshift: Engine,
    }

    /// Every read the Roles & access tab sends is exempt, so masking cannot break the tab. The
    /// fixture is written by the frontend test that builds those statements.
    #[test]
    fn the_roles_tab_reads_are_catalog_reads() {
        let f: Fixture =
            serde_json::from_str(include_str!("../../tests/fixtures/access_statements.json"))
                .unwrap();
        for (engine, reads) in [
            (EngineKind::Postgres, f.postgres.reads),
            (EngineKind::Mysql, f.mysql.reads),
            (EngineKind::Redshift, f.redshift.reads),
        ] {
            assert!(!reads.is_empty());
            for sql in reads {
                assert!(is_catalog_read(engine, &sql), "{engine:?}: {sql}");
            }
        }
    }

    /// What takes a Permissions tab read (`pgObjectAccess.ts`) off the allow-list.
    const NOT_LISTED: &[&str] = &[
        "pg_catalog.pg_proc",
        "pg_catalog.pg_inherits",
        "acldefault(",
        "current_setting(",
        "pg_get_function_identity_arguments(",
        "WITH RECURSIVE",
    ];

    /// The opposite fact, on purpose: the reads of the Permissions tab are NOT exempt, and
    /// must not be made so by adding to the lists above. `pg_proc` carries function source text
    /// (`prosrc`), `current_setting` reads any setting, and a `WITH` query is refused outright;
    /// an allow-list that decides what skips personal-data masking stays as short as it can.
    ///
    /// The tab does not need the exemption: these reads return role oids as text, fixed words
    /// and booleans under neutral aliases, and role names come from the exempt `pg_roles` read.
    /// `permissions_masking_test.rs` proves the rows stay readable under full masking. If this
    /// test fails because a read became exempt, look at what was added to the allow-list, not
    /// at this assertion.
    #[test]
    fn the_permissions_tab_reads_are_not_exempt() {
        let f: Fixture =
            serde_json::from_str(include_str!("../../tests/fixtures/access_statements.json"))
                .unwrap();
        assert!(f.mysql.object_reads.is_empty() && f.redshift.object_reads.is_empty());
        let mut acl_reads = 0;
        let mut not_exempt = 0;
        for sql in &f.postgres.object_reads {
            let acl = sql.contains(" AS grantee_oid");
            acl_reads += usize::from(acl);
            let unlisted = NOT_LISTED.iter().any(|n| sql.contains(n));
            // Every privilege read uses `acldefault` and `current_setting`.
            assert!(unlisted || !acl, "{sql}");
            if unlisted {
                not_exempt += 1;
                assert!(!is_catalog_read(EngineKind::Postgres, sql), "{sql}");
            }
        }
        // One privilege read per kind of object, and the lists of a schema and of a
        // partitioned table.
        assert!(acl_reads >= 5, "{acl_reads}");
        assert!(not_exempt >= acl_reads + 2, "{not_exempt}");
        // Exactly one read of the tab is a catalog read, by the rules as they already were:
        // the list of a database's schemas, which reads `pg_namespace` and nothing else. A
        // second one appearing here means a read or the allow-list changed; decide that on
        // purpose.
        let exempt: Vec<&String> = f
            .postgres
            .object_reads
            .iter()
            .filter(|sql| is_catalog_read(EngineKind::Postgres, sql))
            .collect();
        assert_eq!(exempt.len(), 1, "{exempt:?}");
        let sql = exempt[0];
        assert!(sql.starts_with("SELECT 'schema' AS obj_kind"), "{sql}");
        assert_eq!(sql.matches("pg_catalog.").count(), 1, "{sql}");
        assert!(
            sql.contains(" FROM pg_catalog.pg_namespace n WHERE "),
            "{sql}"
        );
        assert!(!sql.to_lowercase().contains(" join "), "{sql}");
    }

    /// The same fact for the Compare schemas tab (`pgSchemaCompare.ts`): its catalog reads of a
    /// schema are NOT exempt, and must not be made so. They return definitions (defaults, check
    /// constraints, view queries, function source) that can hold personal data as literals, so
    /// they are masked value by value like any query, and the tab treats a masked cell as
    /// "could not be read" (`compare_masking_test.rs` checks that with realistic rows).
    #[test]
    fn the_compare_tab_reads_are_not_exempt() {
        let f: Fixture =
            serde_json::from_str(include_str!("../../tests/fixtures/access_statements.json"))
                .unwrap();
        assert!(f.mysql.compare_reads.is_empty() && f.redshift.compare_reads.is_empty());
        let (schema_reads, lists): (Vec<&String>, Vec<&String>) = f
            .postgres
            .compare_reads
            .iter()
            .partition(|sql| sql.contains(" LIMIT 4001 OFFSET "));
        // Tables, columns, constraints, indexes, views, sequences, routines, enum types and the
        // search_path: every one of them is checked value by value.
        assert_eq!(schema_reads.len(), 9);
        for sql in schema_reads {
            assert!(!is_catalog_read(EngineKind::Postgres, sql), "{sql}");
        }
        // The two lists that fill the pickers.
        assert_eq!(lists.len(), 2, "{lists:?}");
        let exempt: Vec<&&String> = lists
            .iter()
            .filter(|sql| is_catalog_read(EngineKind::Postgres, sql))
            .collect();
        // Both are catalog reads by the rules as they already were: the names of the databases
        // (`pg_database` and nothing else) and of the schemas (`pg_namespace` and nothing else),
        // no joins. A third read becoming exempt, or one of these two reading more, means a read
        // or the allow-list changed; decide that on purpose.
        assert_eq!(exempt.len(), 2, "{exempt:?}");
        for sql in exempt {
            assert_eq!(sql.matches("pg_catalog.").count(), 1, "{sql}");
            assert!(
                sql.starts_with("SELECT d.datname AS db FROM pg_catalog.pg_database d WHERE ")
                    || sql.starts_with(
                        "SELECT n.nspname AS sch FROM pg_catalog.pg_namespace n WHERE "
                    ),
                "{sql}"
            );
            assert!(!sql.to_lowercase().contains(" join "), "{sql}");
        }
    }

    #[test]
    fn data_and_statement_text_are_never_exempt() {
        let pg = EngineKind::Postgres;
        for sql in [
            "SELECT * FROM users",
            "SELECT email FROM public.users",
            "SELECT rolname FROM pg_roles, users",
            "SELECT rolname FROM pg_roles JOIN users ON true",
            "SELECT rolname FROM pg_roles r JOIN pg_user u ON u.usename = r.rolname, users",
            "SELECT (SELECT email FROM users LIMIT 1) FROM pg_roles",
            "SELECT rolname FROM pg_roles WHERE rolname IN (SELECT email FROM users)",
            "SELECT * FROM pg_catalog.pg_stats",
            "SELECT query FROM pg_stat_activity",
            "SELECT * FROM pg_catalog.stl_query",
            "SELECT * FROM pg_authid",
            "SELECT query_to_xml('select * from users', true, true, '') FROM pg_roles",
            "SELECT rolname FROM pg_roles; SELECT * FROM users",
            "WITH u AS (SELECT * FROM users) SELECT * FROM pg_roles",
            "SELECT * INTO t FROM pg_roles",
            "SELECT * FROM other_db.pg_catalog.pg_roles",
            "SELECT * FROM \"PG_ROLES\"",
            "SELECT 'ana@example.com' AS e",
            "SELECT * FROM generate_series(1, 3)",
            "SELECT * FROM dblink('x', 'select 1') AS t(a int)",
            "TABLE users",
            "EXPLAIN SELECT * FROM pg_roles",
            "SHOW search_path",
        ] {
            assert!(!is_catalog_read(pg, sql), "{sql}");
        }
        let my = EngineKind::Mysql;
        for sql in [
            "SELECT * FROM users",
            "SELECT * FROM mysql.general_log",
            "SELECT INFO FROM information_schema.processlist",
            "SHOW PROCESSLIST",
            "SELECT @x := 1 FROM mysql.user",
            "SELECT /*! 1, */ User FROM mysql.user",
            "SELECT User FROM user",
            "SELECT 'it\\'s' FROM mysql.user, shop.customers",
        ] {
            assert!(!is_catalog_read(my, sql), "{sql}");
        }
        assert!(!is_catalog_read(
            EngineKind::Iceberg,
            "SELECT rolname FROM pg_roles"
        ));
    }

    #[test]
    fn catalog_shapes_that_are_exempt() {
        let pg = EngineKind::Postgres;
        for sql in [
            "SELECT rolname FROM pg_catalog.pg_roles ORDER BY 1",
            "select r.rolname from pg_roles r, pg_auth_members m where m.member = r.oid",
            "SELECT current_user",
            "SELECT grantee, privilege_type FROM information_schema.role_table_grants",
        ] {
            assert!(is_catalog_read(pg, sql), "{sql}");
        }
        assert!(is_catalog_read(
            EngineKind::Mysql,
            "SHOW GRANTS FOR CURRENT_USER"
        ));
        assert!(is_catalog_read(
            EngineKind::Mysql,
            "SELECT `User` FROM `mysql`.`user`"
        ));
    }
}
