//! Value evidence: patterns that identify personal data or secrets from the value alone.
//!
//! Only shapes that validate themselves are trusted without a column name: a checksum (payment
//! card: Luhn; IBAN: mod 97; South African ID number: birth date and Luhn), a strict structure
//! (email address, dashed US SSN with its reserved ranges excluded, JWT, vendor-prefixed secret
//! keys, private-key headers, password hashes), or a parse (IP address, `+`-prefixed phone
//! number). Phone numbers without `+`, names, street addresses and undashed digit runs are left
//! to column names: on their own they collide with ordinary data.
//!
//! Cost: regexes are compiled once; every scan starts with byte-level gates (`@`, digit count,
//! `eyJ`) so the common cell costs one or two passes over its bytes and no regex at all.

use std::net::IpAddr;
use std::sync::LazyLock;

use regex::Regex;

/// What kind of personal data a masked value was. The UI shows [`Kind::as_str`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Email,
    Phone,
    Name,
    IdNumber,
    BirthDate,
    Address,
    Account,
    Card,
    Ip,
    Device,
    Secret,
    /// A JSON value too large or deep to inspect: masked whole, failing closed.
    Json,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Email => "email",
            Kind::Phone => "phone",
            Kind::Name => "name",
            Kind::IdNumber => "id number",
            Kind::BirthDate => "birth date",
            Kind::Address => "address",
            Kind::Account => "account number",
            Kind::Card => "card number",
            Kind::Ip => "ip address",
            Kind::Device => "device id",
            Kind::Secret => "secret",
            Kind::Json => "json",
        }
    }
}

/// A value that should be masked: its kind and, when safe, a short hint (`…@example.com`,
/// `•••• 1111`). The hint never holds the whole value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub kind: Kind,
    pub hint: Option<String>,
}

impl Finding {
    fn new(kind: Kind, hint: Option<String>) -> Self {
        Self { kind, hint }
    }
}

static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    // Local part, `@`, dot-separated labels, alphabetic TLD. No `\b`: the character classes
    // already stop at anything that cannot belong to an address.
    Regex::new(
        r"(?i-u)[a-z0-9][a-z0-9._%+\-]{0,63}@[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}",
    )
    .expect("email regex")
});

static JWT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u)eyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]*").expect("jwt")
});

/// Vendor-prefixed keys and other secret shapes. One alternation so the regex engine's literal
/// prefilter skips text that holds none of the prefixes in a single pass.
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?-u)(?:",
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        r"|\bgh[pousr]_[A-Za-z0-9]{36,}",
        r"|\bgithub_pat_[A-Za-z0-9_]{22,}",
        r"|\bxox[abprs]-[A-Za-z0-9\-]{10,}",
        r"|\b[sr]k_live_[0-9A-Za-z]{24,}",
        r"|\bAIza[0-9A-Za-z_\-]{35}",
        r"|\bsk-ant-[A-Za-z0-9_\-]{20,}",
        r"|\bsk-(?:proj-)?[A-Za-z0-9_\-]{32,}",
        r"|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
        r"|\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}",
        r"|\$argon2(?:id|i|d)\$",
        r")"
    ))
    .expect("secret regex")
});

/// Runs of digits joined by at most one space or hyphen: card, ID and SSN candidates.
static DIGIT_RUN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u)\d(?:[ \-]?\d)+").expect("digit run"));

/// IBAN candidates: country, check digits, then letters and digits in groups of any size.
static IBAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u)\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,34}\b").expect("iban"));

/// Whether the text could hold a digit-based pattern (card, ID number, SSN, IBAN): at least nine
/// ASCII digits. Counted in one pass, stopping early.
fn enough_digits(s: &str) -> bool {
    let mut n = 0;
    for b in s.bytes() {
        if b.is_ascii_digit() {
            n += 1;
            if n >= 9 {
                return true;
            }
        }
    }
    false
}

/// The first piece of personal data or secret found in `s`, scanning the whole text. A finding
/// whose match is the whole (trimmed) value carries a hint; one inside longer text says so.
///
/// `digits` is false for columns whose name says they hold identifiers (`id`, `*_id`, `version`
/// …): long surrogate keys pass the Luhn check one time in ten, so digit-only shapes (card, ID
/// number) are not looked for there. Every other pattern still is.
pub fn scan_text(s: &str, digits: bool) -> Option<Finding> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(f) = whole_value(t) {
        return Some(f);
    }
    let whole = |m: regex::Match<'_>| m.start() == 0 && m.end() == t.len();
    if t.contains('@')
        && let Some(m) = EMAIL.find(t)
    {
        let hint = if whole(m) {
            email_hint(m.as_str())
        } else {
            in_text()
        };
        return Some(Finding::new(Kind::Email, hint));
    }
    if t.contains("eyJ") && JWT.is_match(t) {
        return Some(Finding::new(Kind::Secret, None));
    }
    if SECRET.is_match(t) {
        return Some(Finding::new(Kind::Secret, None));
    }
    if enough_digits(t) {
        if let Some(f) = digit_runs(t, digits) {
            return Some(f);
        }
        for m in IBAN.find_iter(t) {
            if let Some(iban) = valid_iban(m.as_str()) {
                let hint = if whole(m) {
                    Some(format!("{} •••• {}", &iban[..2], last4(&iban)))
                } else {
                    in_text()
                };
                return Some(Finding::new(Kind::Account, hint));
            }
        }
    }
    None
}

/// A number cell (JSON number) holding a card or ID number. Small numbers are skipped at once.
pub fn scan_integer(n: &serde_json::Number, digits: bool) -> Option<Finding> {
    if !digits || n.is_f64() {
        return None;
    }
    let s = n.to_string();
    if s.len() < 12 {
        return None;
    }
    digit_runs(&s, true)
}

fn in_text() -> Option<String> {
    Some("in text".into())
}

/// Shapes that only count when they are the whole value: a plain IP address, a `+`-prefixed
/// phone number. Inside text these collide with versions, ranges and arithmetic.
fn whole_value(t: &str) -> Option<Finding> {
    if t.len() > 64 {
        return None;
    }
    let first = t.as_bytes()[0];
    if first == b'+' {
        let mut n = 0;
        for b in t[1..].bytes() {
            match b {
                b'0'..=b'9' => n += 1,
                b' ' | b'-' | b'(' | b')' | b'.' => {}
                _ => return None,
            }
        }
        return (8..=15)
            .contains(&n)
            .then(|| Finding::new(Kind::Phone, None));
    }
    if (first.is_ascii_hexdigit() || first == b':') && (t.contains('.') || t.contains(':')) {
        // `inet` and `cidr` values carry a prefix length.
        let addr = t.split_once('/').map_or(t, |(a, _)| a);
        if let Ok(ip) = addr.parse::<IpAddr>() {
            // Loopback and unspecified addresses name no one.
            return (!ip.is_loopback() && !ip.is_unspecified())
                .then(|| Finding::new(Kind::Ip, None));
        }
    }
    None
}

fn email_hint(email: &str) -> Option<String> {
    email
        .rsplit_once('@')
        .map(|(_, domain)| format!("…@{}", domain.to_ascii_lowercase()))
}

fn last4(s: &str) -> &str {
    &s[s.len().saturating_sub(4)..]
}

/// Card numbers, South African ID numbers and dashed US SSNs among the digit runs of `t`.
fn digit_runs(t: &str, digits: bool) -> Option<Finding> {
    for m in DIGIT_RUN.find_iter(t) {
        let run = m.as_str();
        // Glued to letters on either side (`AB1234…`, `…123x`) it is part of a code, not a number.
        let glued = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric());
        let bytes = t.as_bytes();
        if glued(bytes.get(m.end())) || (m.start() > 0 && glued(bytes.get(m.start() - 1))) {
            continue;
        }
        let whole = m.start() == 0 && m.end() == t.len();
        if is_ssn(run) {
            return Some(Finding::new(
                Kind::IdNumber,
                if whole { None } else { in_text() },
            ));
        }
        if !digits {
            continue;
        }
        let ds: Vec<u8> = run
            .bytes()
            .filter(u8::is_ascii_digit)
            .map(|b| b - b'0')
            .collect();
        if ds.len() == 13 && is_za_id(&ds) {
            return Some(Finding::new(
                Kind::IdNumber,
                if whole { None } else { in_text() },
            ));
        }
        if let Some(card) = card_in(run, &ds) {
            let hint = if whole {
                Some(format!("•••• {}", last4(&card)))
            } else {
                in_text()
            };
            return Some(Finding::new(Kind::Card, hint));
        }
    }
    None
}

/// The card number in a digit run: the whole run, or (when the run is longer, as in a card
/// number followed by an expiry year) a window of its separator-delimited groups. A window of
/// several groups must be grouped like a card (no group over six digits); a window of one long
/// group must not be joined by hyphens, as file names are (`snap-<16 digits>-1-<uuid>.avro`).
fn card_in(run: &str, ds: &[u8]) -> Option<String> {
    let as_text = |d: &[u8]| d.iter().map(|d| (d + b'0') as char).collect::<String>();
    let groups: Vec<&str> = run.split([' ', '-']).collect();
    // The separator after each group (`None` after the last).
    let seps: Vec<Option<u8>> = {
        let b = run.as_bytes();
        let mut v = Vec::new();
        let mut at = 0;
        for g in &groups {
            at += g.len();
            v.push(b.get(at).copied());
            at += 1;
        }
        v
    };
    if (groups.len() == 1 || groups.iter().all(|g| g.len() <= 6)) && is_card(ds) {
        return Some(as_text(ds));
    }
    if groups.len() < 2 || groups.len() > 12 {
        return None;
    }
    for i in 0..groups.len() {
        let mut acc: Vec<u8> = Vec::new();
        for j in i..groups.len() {
            acc.extend(groups[j].bytes().map(|b| b - b'0'));
            if acc.len() > 19 {
                break;
            }
            let shaped = if i == j {
                let before = if i == 0 { None } else { seps[i - 1] };
                before != Some(b'-') && seps[j] != Some(b'-')
            } else {
                groups[i..=j].iter().all(|g| g.len() <= 6)
            };
            if shaped && acc.len() >= 13 && is_card(&acc) {
                return Some(as_text(&acc));
            }
        }
    }
    None
}

/// Luhn checksum over digits (each 0–9).
pub fn luhn(ds: &[u8]) -> bool {
    let mut sum = 0u32;
    for (i, &d) in ds.iter().rev().enumerate() {
        let mut v = u32::from(d);
        if i % 2 == 1 {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
    }
    sum.is_multiple_of(10)
}

/// A payment card number: an issuer prefix with a length that issuer uses, and a valid Luhn
/// check digit. Runs of one repeated digit are refused (test patterns, padding).
pub fn is_card(ds: &[u8]) -> bool {
    let n = ds.len();
    if !(13..=19).contains(&n) || ds.iter().all(|&d| d == ds[0]) {
        return false;
    }
    let p = |k: usize| ds[..k].iter().fold(0u32, |a, &d| a * 10 + u32::from(d));
    let issuer = match ds[0] {
        4 => matches!(n, 13 | 16 | 19),                // Visa
        5 => (51..=55).contains(&p(2)) && n == 16,     // Mastercard
        2 => (2221..=2720).contains(&p(4)) && n == 16, // Mastercard 2-series
        3 => {
            (matches!(p(2), 34 | 37) && n == 15)                          // Amex
                || ((3528..=3589).contains(&p(4)) && (16..=19).contains(&n)) // JCB
                || ((matches!(p(2), 36 | 38) || (300..=305).contains(&p(3))) && (14..=19).contains(&n)) // Diners
        }
        6 => {
            (p(4) == 6011 || p(2) == 65 || (644..=649).contains(&p(3)) || p(2) == 62)
                && (16..=19).contains(&n) // Discover, UnionPay
        }
        _ => false,
    };
    issuer && luhn(ds)
}

/// A South African ID number: `YYMMDD SSSS C A Z`, a real calendar day (the century is not in
/// the number, so 29 February is accepted in any year divisible by four), citizenship 0, 1 or 2,
/// and a Luhn check digit.
pub fn is_za_id(ds: &[u8]) -> bool {
    if ds.len() != 13 {
        return false;
    }
    let num = |a: usize| u32::from(ds[a]) * 10 + u32::from(ds[a + 1]);
    let (yy, mm, dd) = (num(0), num(2), num(4));
    let days = match mm {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if yy % 4 == 0 => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&dd) && ds[10] <= 2 && luhn(ds)
}

/// A US social security number written `AAA-GG-SSSS`, outside the ranges never issued (area 000,
/// 666 and 900–999, group 00, serial 0000). The undashed form is only masked by column name.
pub fn is_ssn(run: &str) -> bool {
    let b = run.as_bytes();
    if b.len() != 11 || b[3] != b'-' || b[6] != b'-' {
        return false;
    }
    let digits = |r: std::ops::Range<usize>| -> Option<u32> {
        b[r].iter().try_fold(0u32, |a, &c| {
            c.is_ascii_digit().then(|| a * 10 + u32::from(c - b'0'))
        })
    };
    let (Some(area), Some(group), Some(serial)) = (digits(0..3), digits(4..6), digits(7..11))
    else {
        return false;
    };
    area != 0 && area != 666 && area < 900 && group != 0 && serial != 0
}

/// IBAN lengths by country (SWIFT IBAN registry).
#[rustfmt::skip]
const IBAN_LENGTHS: &[(&str, usize)] = &[
    ("AD", 24), ("AE", 23), ("AL", 28), ("AT", 20), ("AZ", 28), ("BA", 20), ("BE", 16),
    ("BG", 22), ("BH", 22), ("BR", 29), ("BY", 28), ("CH", 21), ("CR", 22), ("CY", 28),
    ("CZ", 24), ("DE", 22), ("DK", 18), ("DO", 28), ("EE", 20), ("EG", 29), ("ES", 24),
    ("FI", 18), ("FO", 18), ("FR", 27), ("GB", 22), ("GE", 22), ("GI", 23), ("GL", 18),
    ("GR", 27), ("GT", 28), ("HR", 21), ("HU", 28), ("IE", 22), ("IL", 23), ("IQ", 23),
    ("IS", 26), ("IT", 27), ("JO", 30), ("KW", 30), ("KZ", 20), ("LB", 28), ("LC", 32),
    ("LI", 21), ("LT", 20), ("LU", 20), ("LV", 21), ("LY", 25), ("MC", 27), ("MD", 24),
    ("ME", 22), ("MK", 19), ("MR", 27), ("MT", 31), ("MU", 30), ("NL", 18), ("NO", 15),
    ("PK", 24), ("PL", 28), ("PS", 29), ("PT", 25), ("QA", 29), ("RO", 24), ("RS", 22),
    ("SA", 24), ("SC", 31), ("SD", 18), ("SE", 24), ("SI", 19), ("SK", 24), ("SM", 27),
    ("ST", 25), ("SV", 28), ("TL", 23), ("TN", 24), ("TR", 26), ("UA", 29), ("VA", 22),
    ("VG", 24), ("XK", 20),
];

/// The IBAN in a candidate (spaces removed), when its country, length and mod-97 check agree.
/// A candidate longer than its country's IBAN (the next word ran on) is cut to that length.
pub fn valid_iban(candidate: &str) -> Option<String> {
    let s: String = candidate.chars().filter(|c| *c != ' ').collect();
    let len = IBAN_LENGTHS
        .iter()
        .find(|(cc, _)| s.starts_with(cc))
        .map(|(_, n)| *n)?;
    if s.len() < len {
        return None;
    }
    let s = &s[..len];
    // Move the first four characters to the end; letters count as 10–35.
    let mut rem: u32 = 0;
    for c in s[4..].chars().chain(s[..4].chars()) {
        let v = c.to_digit(36)?;
        rem = if v < 10 {
            (rem * 10 + v) % 97
        } else {
            (rem * 100 + v) % 97
        };
    }
    (rem == 1).then(|| s.to_string())
}

/// Text with every strong pattern in it replaced by `‹masked kind›`: for error messages, which
/// quote values (`Key (email)=(…)`, `invalid input syntax for type integer: "…"`).
pub fn scrub_text(s: &str) -> String {
    fn replace(text: String, re: &Regex, kind_of: &dyn Fn(&str) -> Option<Kind>) -> String {
        if !re.is_match(&text) {
            return text;
        }
        re.replace_all(&text, |c: &regex::Captures<'_>| match kind_of(&c[0]) {
            Some(k) => format!("‹masked {}›", k.as_str()),
            None => c[0].to_string(),
        })
        .into_owned()
    }
    let mut out = s.to_string();
    if out.contains('@') {
        out = replace(out, &EMAIL, &|_| Some(Kind::Email));
    }
    out = replace(out, &JWT, &|_| Some(Kind::Secret));
    out = replace(out, &SECRET, &|_| Some(Kind::Secret));
    if enough_digits(&out) {
        out = replace(out, &IBAN, &|m| valid_iban(m).map(|_| Kind::Account));
        out = replace(out, &DIGIT_RUN, &|m| {
            let ds: Vec<u8> = m
                .bytes()
                .filter(u8::is_ascii_digit)
                .map(|b| b - b'0')
                .collect();
            if is_ssn(m) || is_za_id(&ds) {
                Some(Kind::IdNumber)
            } else {
                card_in(m, &ds).map(|_| Kind::Card)
            }
        });
    }
    out
}

/// Builds a South African ID number that passes the checks: the given birth date, a
/// sequence, citizenship and the `8` digit, then the Luhn check digit computed here. No real
/// person's number appears in this repository.
#[cfg(test)]
pub(crate) fn synthetic_za_id(yymmdd: &str, seq: &str, citizen: u8) -> String {
    let body = format!("{yymmdd}{seq}{citizen}8");
    let ds: Vec<u8> = body.bytes().map(|b| b - b'0').collect();
    let check = (0..10)
        .find(|c| {
            let mut v = ds.clone();
            v.push(*c);
            luhn(&v)
        })
        .unwrap();
    format!("{body}{check}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(s: &str) -> Option<Kind> {
        scan_text(s, true).map(|f| f.kind)
    }

    #[test]
    fn emails_are_found_whole_and_in_text() {
        let f = scan_text("ana@example.com", true).unwrap();
        assert_eq!(f.kind, Kind::Email);
        assert_eq!(f.hint.as_deref(), Some("…@example.com"));
        let f = scan_text("  Ana.Silva+test@Mail.Example.ORG ", true).unwrap();
        assert_eq!(f.hint.as_deref(), Some("…@mail.example.org"));
        let f = scan_text("please contact ana@example.com today", true).unwrap();
        assert_eq!((f.kind, f.hint.as_deref()), (Kind::Email, Some("in text")));
        // Not addresses: no TLD, MySQL account syntax, a bare `@`.
        for s in [
            "root@localhost",
            "`app`@`%`",
            "'app'@'10.%'",
            "a @ b",
            "@handle",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn luhn_and_card_numbers() {
        assert!(luhn(&[7, 9, 9, 2, 7, 3, 9, 8, 7, 1, 3]));
        for c in [
            "4111 1111 1111 1111",
            "4111-1111-1111-1111",
            "4111111111111111",
            "5555555555554444",
            "378282246310005",
            "6011111111111117",
            "2223000048400011",
        ] {
            let f = scan_text(c, true).unwrap();
            assert_eq!(f.kind, Kind::Card, "{c}");
            assert!(
                f.hint.as_deref().unwrap().ends_with(&c[c.len() - 4..]),
                "{c}"
            );
        }
        // A card followed by an expiry year in the same run.
        assert_eq!(kind("4111 1111 1111 1111 2031"), Some(Kind::Card));
        assert_eq!(kind("card 4111111111111111 on file"), Some(Kind::Card));
        // Luhn fails, wrong issuer prefix, wrong length, repeated digit.
        for s in [
            "4111 1111 1111 1112",
            "1234567812345670",
            "41111111111111",
            "4444444444444444",
            "9111111111111111",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn id_columns_skip_digit_only_patterns_but_nothing_else() {
        assert_eq!(scan_text("4111111111111111", false), None);
        assert_eq!(
            scan_text("ana@example.com", false).map(|f| f.kind),
            Some(Kind::Email)
        );
        let n: serde_json::Number = 4111111111111111u64.into();
        assert_eq!(scan_integer(&n, true).map(|f| f.kind), Some(Kind::Card));
        assert_eq!(scan_integer(&n, false), None);
        assert_eq!(scan_integer(&42u64.into(), true), None);
    }

    #[test]
    fn south_african_id_numbers() {
        let id = synthetic_za_id("800101", "5009", 0);
        assert_eq!(id.len(), 13);
        assert_eq!(kind(&id), Some(Kind::IdNumber));
        assert_eq!(
            scan_text(&id, true).unwrap().hint,
            None,
            "no hint: it holds the birth date"
        );
        assert_eq!(kind(&format!("ID {id}.")), Some(Kind::IdNumber));
        // Leap day: only in years divisible by four.
        assert!(scan_text(&synthetic_za_id("040229", "0123", 1), true).is_some());
        let feb29 = synthetic_za_id("030229", "0123", 1);
        assert_eq!(kind(&feb29), None);
        // Bad month, bad day, citizenship digit 3, broken check digit.
        for bad in [
            synthetic_za_id("801301", "5009", 0),
            synthetic_za_id("800132", "5009", 0),
            synthetic_za_id("800101", "5009", 3),
        ] {
            assert_eq!(kind(&bad), None, "{bad}");
        }
        let mut broken = id.clone().into_bytes();
        broken[12] = if broken[12] == b'9' {
            b'0'
        } else {
            broken[12] + 1
        };
        assert_eq!(kind(&String::from_utf8(broken).unwrap()), None);
        // Glued to letters it is a code.
        assert_eq!(kind(&format!("X{id}")), None);
    }

    #[test]
    fn us_ssn_dashed_only_outside_reserved_ranges() {
        assert_eq!(kind("123-45-6789"), Some(Kind::IdNumber));
        assert_eq!(kind("ssn on file: 123-45-6789"), Some(Kind::IdNumber));
        for s in [
            "000-12-3456",
            "666-12-3456",
            "912-34-5678",
            "123-00-4567",
            "123-45-0000",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
        assert_eq!(kind("123456789"), None, "undashed needs a column name");
        // Phone- and date-shaped runs are not SSNs.
        assert_eq!(kind("2026-12-10"), None);
    }

    #[test]
    fn ibans_by_mod_97() {
        for s in [
            "GB82WEST12345698765432",
            "GB82 WEST 1234 5698 7654 32",
            "DE89370400440532013000",
            "NL91ABNA0417164300",
        ] {
            let f = scan_text(s, true).unwrap();
            assert_eq!(f.kind, Kind::Account, "{s}");
            assert!(f.hint.unwrap().ends_with(&s[s.len() - 2..]), "{s}");
        }
        assert_eq!(kind("pay GB82WEST12345698765432 now"), Some(Kind::Account));
        assert_eq!(kind("GB82WEST12345698765433"), None, "check digits");
        assert_eq!(kind("ZZ82WEST12345698765432"), None, "country");
    }

    #[test]
    fn ip_addresses_whole_value_only() {
        for s in [
            "192.0.2.10",
            "198.51.100.7/32",
            "2001:db8::1",
            "2001:db8:0:0:0:0:0:2",
        ] {
            assert_eq!(kind(s), Some(Kind::Ip), "{s}");
        }
        for s in [
            "127.0.0.1",
            "::1",
            "0.0.0.0",
            "8.0.36",
            "12:30:00",
            "1.2.3",
            "v192.0.2.10",
            "PostgreSQL 16.4 on 192.0.2.1",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn phones_need_a_plus_or_a_column_name() {
        for s in ["+27 82 555 0100", "+1 (202) 555-0143", "+442079460000"] {
            assert_eq!(kind(s), Some(Kind::Phone), "{s}");
        }
        for s in [
            "082 555 0100",
            "+12",
            "+1 202 555 01 43 99 88 77",
            "+27 82 abc",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn secrets_and_tokens() {
        // Put together here so that no key-shaped text sits in the source: secret scanners
        // would report it, and nobody should have to check that a "key" in a repo is a fake.
        let jwt = [
            "eyJ",
            "hbGciOiJIUzI1NiJ9",
            ".",
            "eyJ",
            "zdWIiOiJmYWtlIn0",
            ".c2lnbmF0dXJl",
        ]
        .concat();
        assert_eq!(kind(&jwt), Some(Kind::Secret));
        assert_eq!(kind(&format!("Bearer {jwt}")), Some(Kind::Secret));
        let zeros = "0".repeat(24);
        let dashes = "-".repeat(5);
        for s in [
            format!("AK{}{}", "IA", "X".repeat(16)),
            format!("gh{}{}", "p_", "a1B2".repeat(9)),
            format!("xo{}-0000-fake-token-value", "xb"),
            format!("sk_{}_{zeros}", "live"),
            format!("{dashes}BEGIN RSA {} KEY{dashes}\nMIIB...", "PRIVATE"),
            format!(
                "$2b$12${}",
                "abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234"
            ),
            "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA".to_owned(),
        ] {
            assert_eq!(kind(&s), Some(Kind::Secret), "{s}");
        }
        for s in ["eyJ alone", "AKIA", "sk-short", "BEGIN PUBLIC KEY"] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn ordinary_values_stay() {
        for s in [
            "",
            "Widget",
            "Seq Scan on users  (cost=0.00..35.50 rows=2550 width=4)",
            "2026-12-10T08:30:00Z",
            "550e8400-e29b-41d4-a716-446655440000",
            "1234567890",
            "SELECT 1",
            "s3://bucket/warehouse/db/table/metadata/00001-abc.metadata.json",
            "INV-2026-000123",
        ] {
            assert_eq!(kind(s), None, "{s}");
        }
    }

    #[test]
    fn scrubbing_replaces_only_the_values() {
        let id = synthetic_za_id("900215", "0001", 0);
        let msg = format!(
            "duplicate key value violates unique constraint \"users_email_key\"\nDETAIL: Key (email)=(ana@example.com) already exists. card 4111 1111 1111 1111, id {id}"
        );
        let s = scrub_text(&msg);
        assert!(
            !s.contains("ana@example.com") && !s.contains("4111") && !s.contains(&id),
            "{s}"
        );
        assert!(
            s.contains("users_email_key") && s.contains("‹masked email›"),
            "{s}"
        );
        assert_eq!(
            scrub_text("relation \"users\" does not exist"),
            "relation \"users\" does not exist"
        );
        // A long number that validates nothing is kept (it may be an id in the message).
        assert_eq!(
            scrub_text("row 12345678901 not found"),
            "row 12345678901 not found"
        );
    }
}
