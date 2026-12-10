//! Personal-data masking, applied in Rust before values cross IPC or reach the AI agent.
//!
//! On by default for every connection ([`PiiMasking`]); the decision is read from the stored
//! profile on every call, never from options the webview sends. This is a guard against
//! accidental exposure (on screen, in copies and exports, to the model), not access control:
//! the database still filters and joins on the real values, so a user's own SQL can reveal them.
//!
//! * [`names`] — what a column (or JSON key, or Valkey key segment) says it holds.
//! * [`detect`] — what a value proves it is (checksums, strict shapes).
//! * [`catalog`] — which statements read only role and privilege catalogs (not value-masked).
//! * [`audit`] — the record of masking being turned off or on.
//!
//! Detection only ever escalates towards masked: a column whose name says it holds personal
//! data has every non-null value masked; in every other column each value is checked on its
//! own, including string values inside JSON (to a depth of 32 and 100 000 nodes per cell; a
//! cell beyond that is masked whole). The decision for a column is taken from its name when its
//! `Columns` event arrives, so it never changes mid-stream.
//!
//! A masked value becomes a marker cell, modelled on `$truncated`:
//! `{"$masked": {"kind": "email", "hint": "…@example.com"}}`. `kind` is a short label
//! ([`Kind::as_str`]); `hint` is `null` or a partial that cannot rebuild the value (an e-mail
//! domain, the last four digits of a card or IBAN, or "in text" when the match was inside a
//! longer value). Like `$truncated`, **a marker is not the value**: nothing may write it back,
//! compare with it in SQL, or export it as data.

pub mod audit;
pub mod catalog;
pub mod detect;
pub mod names;

use std::collections::HashMap;

use serde_json::{Value, json};

pub use catalog::NameTok;
pub use detect::{Finding, Kind};

use crate::error::{CoreError, ErrorPayload};
use crate::model::{
    Cell, ColumnMeta, CommandOutcome, ConnectionProfile, EngineKind, PiiMasking, QueryEvent,
    QueryResult, ValkeyValue,
};

pub const MASKED_KEY: &str = "$masked";

/// Deepest JSON nesting inspected inside one cell; deeper cells are masked whole.
const MAX_JSON_DEPTH: usize = 32;
/// Most JSON nodes inspected inside one cell; larger cells are masked whole.
const MAX_JSON_NODES: usize = 100_000;

/// The marker that replaces a masked value.
pub fn masked_cell(kind: Kind, hint: Option<String>) -> Cell {
    json!({ MASKED_KEY: { "kind": kind.as_str(), "hint": hint } })
}

fn finding_cell(f: Finding) -> Cell {
    masked_cell(f.kind, f.hint)
}

/// Whether `cell` is a [`masked_cell`] marker.
pub fn is_masked_cell(cell: &Cell) -> bool {
    cell.as_object()
        .is_some_and(|m| m.len() == 1 && m.get(MASKED_KEY).is_some_and(|t| t.is_object()))
}

/// The kind and hint of a [`masked_cell`], for rendering it as words (the agent).
pub fn masked_label(cell: &Cell) -> Option<String> {
    let m = cell.get(MASKED_KEY)?;
    let kind = m.get("kind")?.as_str()?;
    Some(match m.get("hint").and_then(Value::as_str) {
        Some(h) => format!("[masked {kind} {h}]"),
        None => format!("[masked {kind}]"),
    })
}

/// How one result column is treated.
#[derive(Debug, Clone, Copy)]
struct ColumnPlan {
    /// The name says every value is this kind of personal data.
    name_kind: Option<Kind>,
    /// Digit-only patterns (card, ID number) are looked for (not in identifier columns).
    digits: bool,
    /// Values are checked one by one (off only for exempt catalog reads).
    values: bool,
}

impl ColumnPlan {
    const UNKNOWN: ColumnPlan = ColumnPlan {
        name_kind: None,
        digits: true,
        values: true,
    };

    fn new(c: &ColumnMeta, exempt: bool) -> Self {
        let name_kind = names::kind_from_name(&c.name, &c.type_name);
        if exempt {
            // A catalog read keeps its names (role names may be e-mail addresses) but never
            // shows a credential column.
            return ColumnPlan {
                name_kind: name_kind.filter(|k| *k == Kind::Secret),
                digits: false,
                values: false,
            };
        }
        ColumnPlan {
            name_kind,
            digits: !names::holds_identifiers(&c.name),
            values: true,
        }
    }

    fn apply(&self, cell: &mut Cell) {
        if cell.is_null() || is_masked_cell(cell) {
            return;
        }
        if let Some(kind) = self.name_kind {
            *cell = masked_cell(kind, hint_for(kind, cell));
        } else if self.values {
            mask_value(cell, self.digits);
        }
    }
}

/// The hint for a value masked because of its column name: only when the value itself proves
/// to be that kind (an e-mail address gives its domain, a valid card its last four digits).
fn hint_for(kind: Kind, cell: &Cell) -> Option<String> {
    let f = match cell {
        Value::String(s) => detect::scan_text(s, true),
        Value::Number(n) => detect::scan_integer(n, true),
        _ => None,
    }?;
    (f.kind == kind && f.hint.as_deref() != Some("in text"))
        .then_some(f.hint)
        .flatten()
}

/// Masks `cell` in place by value evidence: the whole cell when it is (or, for text, contains)
/// personal data; inside JSON, leaf by leaf, with object keys as name context.
pub fn mask_value(cell: &mut Cell, digits: bool) {
    let mut budget = MAX_JSON_NODES;
    match scan(cell, digits, 0, &mut budget) {
        Ok(Some(f)) => *cell = finding_cell(f),
        Ok(None) => {}
        Err(Overflow) => *cell = masked_cell(Kind::Json, None),
    }
}

/// Like [`mask_value`], with name context for the whole value (a Valkey key named
/// `user:42:email`): a value whose context names a kind is masked whole.
pub fn mask_value_in_context(cell: &mut Cell, context: Option<Kind>) {
    match context {
        Some(kind) if !cell.is_null() && !is_masked_cell(cell) => {
            *cell = masked_cell(kind, hint_for(kind, cell));
        }
        _ => mask_value(cell, true),
    }
}

struct Overflow;

/// Returns a finding when `v` as a whole must be replaced; masks inside arrays and objects in
/// place.
fn scan(
    v: &mut Value,
    digits: bool,
    depth: usize,
    budget: &mut usize,
) -> Result<Option<Finding>, Overflow> {
    if depth > MAX_JSON_DEPTH || *budget == 0 {
        return Err(Overflow);
    }
    *budget -= 1;
    if is_masked_cell(v) || v.get("$bytes").is_some() {
        return Ok(None);
    }
    if crate::model::is_truncated_cell(v) {
        // Only the start of a large value is here; check that start.
        return Ok(v["$truncated"]["preview"]
            .as_str()
            .and_then(|p| detect::scan_text(p, digits)));
    }
    Ok(match v {
        Value::Null | Value::Bool(_) => None,
        Value::Number(n) => detect::scan_integer(n, digits),
        Value::String(s) => detect::scan_text(s, digits),
        Value::Array(a) => {
            for x in a.iter_mut() {
                if let Some(f) = scan(x, digits, depth + 1, budget)? {
                    *x = finding_cell(f);
                }
            }
            None
        }
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                if let Some(kind) = names::kind_from_name(k, "") {
                    if !x.is_null() && !is_masked_cell(x) {
                        *x = masked_cell(kind, hint_for(kind, x));
                    }
                    continue;
                }
                let d = digits && !names::holds_identifiers(k);
                if let Some(f) = scan(x, d, depth + 1, budget)? {
                    *x = finding_cell(f);
                }
            }
            None
        }
    })
}

/// Masks the rows of one result stream as its events pass (`Columns` sets the plan for a
/// statement, `Rows` are rewritten, `Failed` has its message scrubbed).
#[derive(Debug, Default)]
pub struct ResultMasker {
    exempt: bool,
    plans: HashMap<usize, Vec<ColumnPlan>>,
}

impl ResultMasker {
    /// For a script typed by the user (the results grid). A single statement that only reads
    /// role and privilege catalogs is not value-masked (see [`catalog`]).
    pub fn for_script(engine: EngineKind, sql: &str) -> Self {
        let stmts = crate::sql::split_statements(sql);
        let exempt = stmts.len() == 1 && catalog::is_catalog_read(engine, &stmts[0]);
        Self {
            exempt,
            plans: HashMap::new(),
        }
    }

    /// Whether this script was judged a catalog read.
    pub fn is_exempt(&self) -> bool {
        self.exempt
    }

    pub fn apply(&mut self, ev: QueryEvent) -> QueryEvent {
        match ev {
            QueryEvent::Columns {
                statement_index,
                columns,
            } => {
                let plans = columns
                    .iter()
                    .map(|c| ColumnPlan::new(c, self.exempt))
                    .collect();
                self.plans.insert(statement_index, plans);
                QueryEvent::Columns {
                    statement_index,
                    columns,
                }
            }
            QueryEvent::Rows {
                statement_index,
                mut rows,
            } => {
                let plans = self.plans.get(&statement_index);
                for row in &mut rows {
                    for (i, cell) in row.iter_mut().enumerate() {
                        plans
                            .and_then(|p| p.get(i))
                            .unwrap_or(&ColumnPlan::UNKNOWN)
                            .apply(cell);
                    }
                }
                QueryEvent::Rows {
                    statement_index,
                    rows,
                }
            }
            QueryEvent::Failed {
                statement_index,
                error,
            } => QueryEvent::Failed {
                statement_index,
                error: scrub_payload(error),
            },
            other => other,
        }
    }
}

/// Masks a collected result (the agent's `run_sql`). No catalog exemption: the model never
/// needs unmasked role names.
pub fn mask_result(res: &mut QueryResult) {
    let plans: Vec<ColumnPlan> = res
        .columns
        .iter()
        .map(|c| ColumnPlan::new(c, false))
        .collect();
    for row in &mut res.rows {
        for (i, cell) in row.iter_mut().enumerate() {
            plans.get(i).unwrap_or(&ColumnPlan::UNKNOWN).apply(cell);
        }
    }
}

/// Name context of a Valkey key: its last segment (`user:42:email` → e-mail).
fn key_context(key: &str, delimiter: &str) -> Option<Kind> {
    let last = if delimiter.is_empty() {
        key
    } else {
        key.rsplit(delimiter).next().unwrap_or(key)
    };
    names::kind_from_name(last, "")
}

/// Masks a Valkey value read for the key inspector or the agent. Values have no columns: the
/// key's last segment gives context, hash field names act as JSON keys, everything else is
/// value evidence.
pub fn mask_valkey_value(v: &mut ValkeyValue, delimiter: &str) {
    mask_value_in_context(&mut v.value, key_context(&v.key, delimiter));
}

/// Masks the result of a Valkey console or agent command. The key (`argv[1]`) gives context;
/// for `HGET key field` the field does, and for `HMGET key f1 f2 …` each field names its own
/// element of the reply.
pub fn mask_valkey_reply(argv: &[String], result: &mut Value, delimiter: &str) {
    let cmd = argv
        .first()
        .map(|c| c.to_ascii_uppercase())
        .unwrap_or_default();
    if cmd == "HMGET"
        && let Value::Array(items) = result
    {
        for (i, x) in items.iter_mut().enumerate() {
            let ctx = argv
                .get(2 + i)
                .and_then(|f| names::kind_from_name(f, ""))
                .or_else(|| argv.get(1).and_then(|k| key_context(k, delimiter)));
            mask_value_in_context(x, ctx);
        }
        return;
    }
    let ctx = match cmd.as_str() {
        "HGET" => argv.get(2).and_then(|f| names::kind_from_name(f, "")),
        _ => None,
    }
    .or_else(|| argv.get(1).and_then(|k| key_context(k, delimiter)));
    mask_value_in_context(result, ctx);
}

/// [`mask_valkey_reply`] for a command outcome; a confirmation request carries no data.
pub fn mask_valkey_outcome(
    argv: &[String],
    outcome: CommandOutcome,
    delimiter: &str,
) -> CommandOutcome {
    match outcome {
        CommandOutcome::Ok {
            mut result,
            elapsed_ms,
        } => {
            mask_valkey_reply(argv, &mut result, delimiter);
            CommandOutcome::Ok { result, elapsed_ms }
        }
        other => other,
    }
}

// ---------------------------------------------------------------------------------------------
// Error text
// ---------------------------------------------------------------------------------------------

const MASK: &str = "‹masked›";

/// Error text with the values it quotes masked: Postgres `Key (…)=(…)` and `Failing row
/// contains (…)` details, the value in `invalid input syntax for type …: "…"`, MySQL
/// `Duplicate entry '…'` and `Incorrect … value: '…'`, DataFusion `Cannot cast string '…'`,
/// then every strong value pattern anywhere ([`detect::scrub_text`]).
pub fn scrub_message(msg: &str) -> String {
    let lines: Vec<String> = msg.lines().map(scrub_line).collect();
    let mut out = lines.join("\n");
    if msg.ends_with('\n') {
        out.push('\n');
    }
    detect::scrub_text(&out)
}

fn scrub_line(line: &str) -> String {
    // `Key (email)=(ana@example.com) already exists.`: the value runs to the last `)`.
    for marker in [")=(", "Failing row contains ("] {
        if let Some(at) = line.find(marker)
            && let Some(close) = line.rfind(')')
            && close >= at + marker.len()
        {
            let start = at + marker.len();
            return format!("{}{MASK}{}", &line[..start], &line[close..]);
        }
    }
    // `invalid input syntax for type integer: "Ana"`, `invalid input value for enum mood: "x"`.
    if line.contains("invalid input")
        && let Some(at) = line.find(": \"")
        && line.ends_with('"')
        && line.len() > at + 3
    {
        return format!("{}: \"{MASK}\"", &line[..at]);
    }
    // MySQL and DataFusion quote the offending value in single quotes after a fixed phrase.
    // The value ends at the phrase that follows it, or failing that at the last quote.
    for (phrase, until) in [
        ("Duplicate entry '", "' for key"),
        ("value: '", "' for column"),
        ("Cannot cast string '", "' to"),
        ("Cannot cast value '", "' to"),
    ] {
        if let Some(at) = line.find(phrase) {
            let start = at + phrase.len();
            let end = line[start..]
                .rfind(until)
                .map(|e| start + e)
                .or_else(|| line.rfind('\'').filter(|e| *e >= start));
            if let Some(end) = end {
                return format!("{}{MASK}{}", &line[..start], &line[end..]);
            }
        }
    }
    line.to_string()
}

/// [`scrub_message`] for an IPC error.
pub fn scrub_payload(mut e: ErrorPayload) -> ErrorPayload {
    e.message = scrub_message(&e.message);
    e
}

/// [`scrub_message`] for a core error, keeping its variant (the agent's error handling
/// depends on it).
pub fn scrub_error(e: CoreError) -> CoreError {
    use CoreError::*;
    match e {
        Database(m) => Database(scrub_message(&m)),
        Valkey(m) => Valkey(scrub_message(&m)),
        Invalid(m) => Invalid(scrub_message(&m)),
        Other(m) => Other(scrub_message(&m)),
        PolicyDenied(m) => PolicyDenied(scrub_message(&m)),
        Timeout(m) => Timeout(scrub_message(&m)),
        NotFound(m) => NotFound(scrub_message(&m)),
        other => other,
    }
}

// ---------------------------------------------------------------------------------------------
// Turning masking off
// ---------------------------------------------------------------------------------------------

/// What saving `new` over `stored` (`None` for a new connection) does to masking. Turning it off
/// needs `confirmed` (the user typed the connection name); otherwise the save is refused with
/// `confirm_required`. Returns the audit action to record, if the setting changes.
pub fn check_masking_change(
    stored: Option<&ConnectionProfile>,
    new: &ConnectionProfile,
    confirmed: bool,
) -> Result<Option<audit::AuditAction>, ErrorPayload> {
    let was = stored.map(|p| p.pii_masking).unwrap_or_default();
    match (was, new.pii_masking) {
        (PiiMasking::Mask, PiiMasking::Off) if !confirmed => Err(ErrorPayload::new(
            "confirm_required",
            format!(
                "Turning off personal-data masking shows every value on \"{}\" as it is stored: on screen, in copies and exports, and to the AI assistant.",
                new.name
            ),
        )),
        (PiiMasking::Mask, PiiMasking::Off) => Ok(Some(audit::AuditAction::PiiMaskingOff)),
        (PiiMasking::Off, PiiMasking::Mask) => Ok(Some(audit::AuditAction::PiiMaskingOn)),
        _ => Ok(None),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::model::{AuthMethod, KeyType};

    pub(crate) fn profile() -> ConnectionProfile {
        serde_json::from_value(json!({
            "id": "p1", "name": "orders", "engine": "postgres", "host": "db.example.test",
            "port": 5432, "database": "shop", "auth": {"kind": "none"}, "tunnel": null,
            "color": null, "createdAt": null, "updatedAt": null
        }))
        .unwrap()
    }

    fn col(name: &str, ty: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.into(),
            type_name: ty.into(),
            type_oid: 0,
        }
    }

    fn is_masked_as(c: &Cell, kind: Kind) -> bool {
        is_masked_cell(c) && c[MASKED_KEY]["kind"] == kind.as_str()
    }

    fn za_id() -> String {
        detect::synthetic_za_id("850607", "0123", 0)
    }

    #[test]
    fn a_profile_saved_before_the_field_existed_loads_masked() {
        let p = profile();
        assert_eq!(p.pii_masking, PiiMasking::Mask);
        assert!(matches!(p.auth, AuthMethod::None));
        // Round trip, and an unknown future value fails closed.
        let mut v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["piiMasking"], "mask");
        v["piiMasking"] = json!("off");
        let off: ConnectionProfile = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(off.pii_masking, PiiMasking::Off);
        v["piiMasking"] = json!("aiOnly");
        let unknown: ConnectionProfile = serde_json::from_value(v).unwrap();
        assert_eq!(unknown.pii_masking, PiiMasking::Mask);
    }

    #[test]
    fn the_profile_store_loads_an_old_file_as_masked() {
        use crate::ports::ProfileStore;
        let dir = tempfile::tempdir().unwrap();
        let mut old = serde_json::to_value(profile()).unwrap();
        old.as_object_mut().unwrap().remove("piiMasking");
        std::fs::write(
            dir.path().join("profiles.json"),
            serde_json::to_vec(&json!({"version": 1, "profiles": [old]})).unwrap(),
        )
        .unwrap();
        let store = crate::profiles::JsonProfileStore::new(dir.path().to_path_buf()).unwrap();
        assert_eq!(store.get("p1").unwrap().pii_masking, PiiMasking::Mask);
    }

    #[test]
    fn turning_masking_off_needs_confirmation_and_is_audited() {
        let masked = profile();
        let mut off = profile();
        off.pii_masking = PiiMasking::Off;

        let e = check_masking_change(Some(&masked), &off, false).unwrap_err();
        assert_eq!(e.code, "confirm_required");
        assert!(e.message.contains("\"orders\""));
        assert_eq!(
            check_masking_change(Some(&masked), &off, true).unwrap(),
            Some(audit::AuditAction::PiiMaskingOff)
        );
        // A new connection saved unmasked is the same decision.
        assert!(check_masking_change(None, &off, false).is_err());
        // Turning it back on needs nothing, and is recorded.
        assert_eq!(
            check_masking_change(Some(&off), &masked, false).unwrap(),
            Some(audit::AuditAction::PiiMaskingOn)
        );
        // No change, no record.
        assert_eq!(
            check_masking_change(Some(&masked), &masked, false).unwrap(),
            None
        );
        assert_eq!(check_masking_change(Some(&off), &off, false).unwrap(), None);
        assert_eq!(check_masking_change(None, &masked, false).unwrap(), None);
    }

    #[test]
    fn a_stream_is_masked_by_column_name_and_by_value() {
        let mut m = ResultMasker::for_script(EngineKind::Postgres, "SELECT * FROM users");
        assert!(!m.is_exempt());
        let cols = vec![
            col("id", "int8"),
            col("email", "text"),
            col("display", "text"),
            col("notes", "text"),
            col("first_name", "text"),
            col("product_name", "text"),
            col("is_email_verified", "bool"),
            col("snapshot_id", "int8"),
            col("profile", "jsonb"),
        ];
        let ev = m.apply(QueryEvent::Columns {
            statement_index: 0,
            columns: cols.clone(),
        });
        assert!(matches!(ev, QueryEvent::Columns { ref columns, .. } if *columns == cols));
        let row = vec![
            json!("4111111111111111"),
            json!("not-an-address"),
            json!("ana@example.com"),
            json!(format!("call about ID {}", za_id())),
            json!("Ana"),
            json!("Widget"),
            json!(true),
            json!(4111111111111111u64),
            json!({"contact": {"phone": "082 555 0100", "email": "ana@example.com", "tags": ["vip", "4111 1111 1111 1111"]}, "id": 7}),
        ];
        let QueryEvent::Rows { rows, .. } = m.apply(QueryEvent::Rows {
            statement_index: 0,
            rows: vec![row, vec![Value::Null; 9]],
        }) else {
            panic!()
        };
        let r = &rows[0];
        assert_eq!(
            r[0],
            json!("4111111111111111"),
            "an id column skips digit patterns"
        );
        assert!(
            is_masked_as(&r[1], Kind::Email),
            "masked by name, whatever the value"
        );
        assert_eq!(
            r[1][MASKED_KEY]["hint"],
            Value::Null,
            "no hint from a value that is not an address"
        );
        assert!(
            is_masked_as(&r[2], Kind::Email),
            "an innocent name, an address value"
        );
        assert_eq!(r[2][MASKED_KEY]["hint"], "…@example.com");
        assert!(is_masked_as(&r[3], Kind::IdNumber));
        assert_eq!(r[3][MASKED_KEY]["hint"], "in text");
        assert!(is_masked_as(&r[4], Kind::Name));
        assert_eq!(r[5], json!("Widget"));
        assert_eq!(r[6], json!(true));
        assert_eq!(r[7], json!(4111111111111111u64));
        let j = &r[8];
        assert!(is_masked_as(&j["contact"]["phone"], Kind::Phone), "{j}");
        assert!(is_masked_as(&j["contact"]["email"], Kind::Email));
        assert_eq!(j["contact"]["tags"][0], "vip");
        assert!(is_masked_as(&j["contact"]["tags"][1], Kind::Card));
        assert_eq!(j["id"], 7);
        assert!(rows[1].iter().all(Value::is_null), "NULL stays NULL");
        // Never the original anywhere in the output.
        let text = serde_json::to_string(&rows).unwrap();
        assert!(
            !text.contains("ana@example.com")
                && !text.contains("4111 1111")
                && !text.contains("Ana\""),
            "{text}"
        );
    }

    #[test]
    fn rows_without_columns_are_still_value_checked() {
        let mut m = ResultMasker::default();
        let QueryEvent::Rows { rows, .. } = m.apply(QueryEvent::Rows {
            statement_index: 3,
            rows: vec![vec![json!("ana@example.com"), json!(12)]],
        }) else {
            panic!()
        };
        assert!(is_masked_as(&rows[0][0], Kind::Email));
        assert_eq!(rows[0][1], json!(12));
    }

    #[test]
    fn markers_are_left_alone_or_checked_by_their_start() {
        let mut bytes = json!({"$bytes": "YW5hQGV4YW1wbGUuY29t", "len": 15});
        mask_value(&mut bytes, true);
        assert!(bytes.get("$bytes").is_some(), "binary is not text");
        let mut cut = crate::model::truncated_cell(
            crate::model::TruncatedKind::Text,
            5_000_000,
            b"From: ana@example.com\n...",
        );
        mask_value(&mut cut, true);
        assert!(is_masked_as(&cut, Kind::Email));
        let mut plain_cut =
            crate::model::truncated_cell(crate::model::TruncatedKind::Text, 5_000_000, b"lorem");
        let before = plain_cut.clone();
        mask_value(&mut plain_cut, true);
        assert_eq!(plain_cut, before);
        // An already-masked cell is not masked again.
        let mut twice = masked_cell(Kind::Card, Some("•••• 1111".into()));
        ColumnPlan {
            name_kind: Some(Kind::Email),
            digits: true,
            values: true,
        }
        .apply(&mut twice);
        assert!(is_masked_as(&twice, Kind::Card));
    }

    #[test]
    fn json_too_deep_or_too_large_is_masked_whole() {
        let mut deep = json!("ana");
        for _ in 0..(MAX_JSON_DEPTH + 2) {
            deep = json!([deep]);
        }
        mask_value(&mut deep, true);
        assert!(is_masked_as(&deep, Kind::Json));

        let mut wide = Value::Array(vec![json!(1); MAX_JSON_NODES + 1]);
        mask_value(&mut wide, true);
        assert!(is_masked_as(&wide, Kind::Json));

        let mut fine = Value::Array(vec![json!("x"); 1000]);
        mask_value(&mut fine, true);
        assert!(fine.is_array());
    }

    #[test]
    fn catalog_reads_keep_role_names_but_not_credentials() {
        let sql = "SELECT rolname, rolpassword FROM pg_catalog.pg_roles ORDER BY 1";
        let mut m = ResultMasker::for_script(EngineKind::Postgres, sql);
        assert!(m.is_exempt());
        m.apply(QueryEvent::Columns {
            statement_index: 0,
            columns: vec![col("rolname", "name"), col("rolpassword", "text")],
        });
        let QueryEvent::Rows { rows, .. } = m.apply(QueryEvent::Rows {
            statement_index: 0,
            rows: vec![vec![json!("AzureAD:ana@example.com"), json!("********")]],
        }) else {
            panic!()
        };
        assert_eq!(rows[0][0], json!("AzureAD:ana@example.com"));
        assert!(is_masked_as(&rows[0][1], Kind::Secret));

        // Two statements are never a catalog read, even if both are.
        let two = format!("{sql}; {sql}");
        assert!(!ResultMasker::for_script(EngineKind::Postgres, &two).is_exempt());
    }

    #[test]
    fn counts_explain_and_metadata_survive() {
        // Table count, EXPLAIN (JSON and text), an Iceberg snapshot listing.
        let mut res = QueryResult {
            columns: vec![col("count", "int8")],
            rows: vec![vec![json!("1234567")]],
            ..Default::default()
        };
        mask_result(&mut res);
        assert_eq!(res.rows[0][0], json!("1234567"));

        let plan = json!([{"Plan": {"Node Type": "Seq Scan", "Relation Name": "users", "Alias": "u",
            "Startup Cost": 0.0, "Total Cost": 35.5, "Plan Rows": 2550, "Plan Width": 36,
            "Output": ["u.id", "u.email"], "Filter": "(u.email ~~ '%@example.com'::text)"}}]);
        let mut cell = plan.clone();
        mask_value(&mut cell, true);
        assert_eq!(cell, plan, "no address in a pattern with no local part");

        let mut text = json!("Seq Scan on users u  (cost=0.00..35.50 rows=2550 width=36)");
        let before = text.clone();
        mask_value(&mut text, true);
        assert_eq!(text, before);

        let mut snaps = QueryResult {
            columns: vec![
                col("snapshot_id", "Int64"),
                col("parent_id", "Int64"),
                col("manifest_list", "Utf8"),
                col("committed_at", "Timestamp"),
            ],
            rows: vec![vec![
                json!("4111111111111111111"),
                json!(6011111111111117u64),
                json!("s3://warehouse/db/t/metadata/snap-4111111111111111-1-abc.avro"),
                json!("2026-12-10T08:00:00Z"),
            ]],
            ..Default::default()
        };
        let before = snaps.rows.clone();
        mask_result(&mut snaps);
        assert_eq!(snaps.rows, before);
    }

    #[test]
    fn valkey_values_use_key_and_field_context() {
        let mut v = ValkeyValue {
            key: "user:42:email".into(),
            key_type: KeyType::String,
            ttl_ms: -1,
            size: Some(5),
            value: json!("ana@example.com"),
            truncated: false,
        };
        mask_valkey_value(&mut v, ":");
        assert!(is_masked_as(&v.value, Kind::Email));
        assert_eq!(v.value[MASKED_KEY]["hint"], "…@example.com");

        let mut h = ValkeyValue {
            key: "user:42".into(),
            key_type: KeyType::Hash,
            ttl_ms: -1,
            size: Some(3),
            value: json!({"first_name": "Ana", "plan": "gold", "contact": "+27 82 555 0100"}),
            truncated: false,
        };
        mask_valkey_value(&mut h, ":");
        assert!(is_masked_as(&h.value["first_name"], Kind::Name));
        assert_eq!(h.value["plan"], "gold");
        assert!(is_masked_as(&h.value["contact"], Kind::Phone));

        let argv = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let mut r = json!("Ana");
        mask_valkey_reply(&argv(&["HGET", "user:42", "surname"]), &mut r, ":");
        assert!(is_masked_as(&r, Kind::Name));
        let mut r = json!(["gold", "Ana", null]);
        mask_valkey_reply(
            &argv(&["hmget", "user:42", "plan", "first_name", "phone"]),
            &mut r,
            ":",
        );
        assert_eq!(r[0], "gold");
        assert!(is_masked_as(&r[1], Kind::Name));
        assert!(r[2].is_null());
        let mut r = json!(["session:1", "ana@example.com"]);
        mask_valkey_reply(&argv(&["LRANGE", "recent", "0", "-1"]), &mut r, ":");
        assert_eq!(r[0], "session:1");
        assert!(is_masked_as(&r[1], Kind::Email));
        let mut r = json!(7);
        mask_valkey_reply(&argv(&["DBSIZE"]), &mut r, ":");
        assert_eq!(r, json!(7));
    }

    #[test]
    fn error_text_loses_the_values_it_quotes() {
        let cases = [
            (
                "duplicate key value violates unique constraint \"users_email_key\"\nDETAIL:  Key (email)=(ana@example.com) already exists.",
                "DETAIL:  Key (email)=(‹masked›) already exists.",
            ),
            (
                "insert or update on table \"orders\" violates foreign key constraint \"fk\"\nDETAIL:  Key (customer_name)=(Ana Silva) is not present in table \"customers\".",
                "Key (customer_name)=(‹masked›) is not present",
            ),
            (
                "null value in column \"x\" violates not-null constraint\nDETAIL:  Failing row contains (1, Ana Silva, null).",
                "Failing row contains (‹masked›).",
            ),
            (
                "invalid input syntax for type integer: \"Ana Silva\"",
                "invalid input syntax for type integer: \"‹masked›\"",
            ),
            (
                "Duplicate entry 'ana@example.com' for key 'users.email'",
                "Duplicate entry '‹masked›' for key 'users.email'",
            ),
            (
                "Incorrect integer value: 'Ana Silva' for column 'age' at row 1",
                "Incorrect integer value: '‹masked›' for column 'age' at row 1",
            ),
            (
                "Cast error: Cannot cast string 'Ana Silva' to value of Int64 type",
                "Cannot cast string '‹masked›' to value",
            ),
        ];
        for (msg, want) in cases {
            let got = scrub_message(msg);
            assert!(got.contains(want), "{msg}\n=> {got}");
            assert!(!got.contains("Ana") && !got.contains("ana@"), "{got}");
        }
        assert_eq!(
            scrub_message("relation \"users\" does not exist"),
            "relation \"users\" does not exist"
        );
        // Variants are kept; untouched variants pass through.
        assert!(matches!(
            scrub_error(CoreError::Database("x ana@example.com".into())),
            CoreError::Database(m) if m == "x ‹masked email›"
        ));
        assert!(matches!(
            scrub_error(CoreError::Cancelled),
            CoreError::Cancelled
        ));
        let p = scrub_payload(ErrorPayload::new("database", "ana@example.com"));
        assert_eq!(
            (p.code.as_str(), p.message.as_str()),
            ("database", "‹masked email›")
        );
    }

    /// Throughput of the stream masker over a realistic mix of columns. Run with
    /// `cargo test -p vibelens-core --release masking_throughput -- --ignored --nocapture`.
    #[test]
    #[ignore = "benchmark; run on demand in release mode"]
    fn masking_throughput() {
        let cols = vec![
            col("id", "int8"),
            col("email", "text"),
            col("display", "text"),
            col("notes", "text"),
            col("amount", "numeric"),
            col("created_at", "timestamptz"),
            col("status", "text"),
            col("meta", "jsonb"),
        ];
        let row = |i: usize| {
            vec![
                json!(i.to_string()),
                json!(format!("user{i}@example.com")),
                json!(if i.is_multiple_of(10) {
                    format!("user{i}@example.com")
                } else {
                    format!("Customer {i}")
                }),
                json!("Called about the order; asked for a refund to the card on file."),
                json!("1234.50"),
                json!("2026-12-10T08:00:00Z"),
                json!("active"),
                json!({"plan": "gold", "seats": 4, "tags": ["a", "b"]}),
            ]
        };
        let n = 100_000;
        let rows: Vec<Vec<Cell>> = (0..n).map(row).collect();
        let mut m = ResultMasker::default();
        m.apply(QueryEvent::Columns {
            statement_index: 0,
            columns: cols.clone(),
        });
        let started = std::time::Instant::now();
        for page in rows.chunks(500) {
            let _ = m.apply(QueryEvent::Rows {
                statement_index: 0,
                rows: page.to_vec(),
            });
        }
        let secs = started.elapsed().as_secs_f64();
        let cells = n * cols.len();
        println!(
            "masked {n} rows × {} columns in {secs:.3} s: {:.0} rows/s, {:.1} M cells/s",
            cols.len(),
            n as f64 / secs,
            cells as f64 / secs / 1e6
        );
    }
}
