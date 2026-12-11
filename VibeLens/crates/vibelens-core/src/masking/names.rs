//! Column-name context: what a column (or a JSON key, or a Valkey key segment) says it holds.
//!
//! Names are split into lower-case word tokens on `_`, `-`, `.`, spaces, `:`, camelCase and
//! digit boundaries (`billingEmailAddress2` → `billing email address`), and matched as whole
//! tokens, never as substrings, so `passenger` is not a password and `mailbox` not an email.
//!
//! Rules (decided here, tested below):
//!
//! * **The personal-data word must be the head of the name**: the last token, after dropping
//!   trailing qualifiers (`home`, `primary`, `line`, `raw` …; for secrets also `hash`, `digest`,
//!   `encrypted`). `email`, `customer_email`, `phone_home` and `password_hash` are personal
//!   data; `address_id`, `email_sent_at`, `email_count`, `phone_verified`, `token_type` and
//!   `card_brand` are *about* it and stay visible.
//! * **A flag prefix vetoes**: `is_`, `has_`, `no_`, `can_`, `num_`, `count_` … (`no_password`).
//! * **Ambiguous words need a qualifier**: a bare `name` is a product, table or role name as
//!   often as a person's, so only `first_name`, `customer_name`, `surname` and the like count.
//!   Bare `id` is a surrogate key and never counts; `id_number`, `national_id`, `passport`,
//!   `ssn` do. `mail`, `number`, `code`, `state`, `country`, `city` alone never count.
//! * **The declared type can veto**: a boolean column holds no personal data, and a date or
//!   time column only counts as a birth date.
//!
//! A name hit masks every non-null value in the column; values are still checked one by one
//! everywhere else (see `detect`), so a missed name loses only the weak shapes (names, street
//! addresses, undashed numbers).

use super::detect::Kind;

/// Lower-case word tokens of an identifier. Digits split words and are dropped.
pub fn tokens(name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = name.chars().collect();
    for (i, &c) in chars.iter().enumerate() {
        if c.is_alphabetic() {
            // camelCase: a lower→Upper step, or the last capital of an acronym before a lower
            // (`IPAddress` → `ip address`).
            let boundary = c.is_uppercase()
                && !cur.is_empty()
                && (chars[i - 1].is_lowercase()
                    || chars.get(i + 1).is_some_and(|n| n.is_lowercase()));
            if boundary {
                out.push(std::mem::take(&mut cur));
            }
            cur.extend(c.to_lowercase());
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Leading tokens that make the column a flag or a statistic about personal data.
const FLAG_PREFIXES: &[&str] = &[
    "is", "has", "no", "can", "should", "needs", "need", "use", "uses", "allow", "allows",
    "require", "requires", "num", "count", "total", "n", "max", "min", "avg", "sum", "len",
    "length",
];

/// Trailing tokens that qualify the head without changing what it is.
const QUALIFIERS: &[&str] = &[
    "line",
    "home",
    "work",
    "office",
    "mobile",
    "personal",
    "private",
    "business",
    "primary",
    "secondary",
    "alt",
    "alternate",
    "other",
    "raw",
    "plain",
    "value",
    "text",
    "full",
    "main",
    "current",
    "old",
    "new",
    "normalized",
    "normalised",
    "clean",
];

/// Extra trailing qualifiers for secrets: a hashed or encrypted password is still sensitive.
const SECRET_QUALIFIERS: &[&str] = &[
    "hash",
    "hashed",
    "digest",
    "encrypted",
    "enc",
    "cipher",
    "ciphertext",
];

/// Words before `name` that make it a person's name.
const PERSON_QUALIFIERS: &[&str] = &[
    "first",
    "last",
    "full",
    "given",
    "family",
    "middle",
    "maiden",
    "nick",
    "sur",
    "legal",
    "customer",
    "client",
    "person",
    "contact",
    "employee",
    "member",
    "patient",
    "holder",
    "cardholder",
    "applicant",
    "beneficiary",
    "recipient",
    "sender",
    "spouse",
    "guardian",
    "parent",
    "student",
    "passenger",
    "guest",
    "buyer",
    "driver",
    "subscriber",
    "billing",
    "shipping",
];

/// Single words that are personal data on their own when they are the head.
fn head_word(w: &str) -> Option<Kind> {
    Some(match w {
        "email" | "emailaddress" => Kind::Email,
        "phone" | "telephone" | "tel" | "cell" | "cellphone" | "msisdn" | "fax" | "whatsapp"
        | "phonenumber" | "mobilenumber" | "cellnumber" | "telephonenumber" => Kind::Phone,
        "surname" | "forename" | "firstname" | "lastname" | "fullname" | "givenname"
        | "familyname" | "middlename" | "maidenname" | "initials" => Kind::Name,
        "ssn" | "nino" | "nric" | "aadhaar" | "pesel" | "passport" | "passportnumber"
        | "idnumber" | "identity" => Kind::IdNumber,
        "dob" | "birthdate" | "birthday" | "dateofbirth" | "birth" => Kind::BirthDate,
        "address" | "addr" | "street" | "streetaddress" | "postcode" | "postalcode" | "zip"
        | "zipcode" | "suburb" => Kind::Address,
        "iban" | "accountnumber" => Kind::Account,
        "pan" | "cardnumber" | "creditcard" | "cvv" | "cvc" => Kind::Card,
        "ip" | "ipv4" | "ipv6" | "ipaddress" => Kind::Ip,
        "imei" | "imsi" => Kind::Device,
        "password" | "passwd" | "pwd" | "passphrase" | "secret" | "token" | "apikey"
        | "accesskey" | "secretkey" | "privatekey" | "accesstoken" | "refreshtoken"
        | "credential" | "credentials" | "otp" => Kind::Secret,
        _ => return None,
    })
}

/// Two-word heads (`prev last`).
fn head_pair(prev: &str, last: &str) -> Option<Kind> {
    let number = matches!(last, "number" | "no" | "num" | "nr");
    Some(match (prev, last) {
        ("e", "mail") | ("mail", "address") => Kind::Email,
        ("phone" | "telephone" | "tel" | "mobile" | "cell" | "fax" | "contact", _) if number => {
            Kind::Phone
        }
        (p, "name") if PERSON_QUALIFIERS.contains(&p) => Kind::Name,
        ("id" | "identity" | "passport" | "national" | "social" | "insurance", _) if number => {
            Kind::IdNumber
        }
        ("national", "id" | "identity") | ("security", "number") => Kind::IdNumber,
        ("drivers" | "driver", "license" | "licence") => Kind::IdNumber,
        ("date", "birth") | ("birth", "date" | "day") => Kind::BirthDate,
        ("account" | "acct" | "bank", _) if number => Kind::Account,
        ("bank", "account") => Kind::Account,
        ("card" | "cc", _) if number => Kind::Card,
        ("credit", "card") => Kind::Card,
        ("ip" | "remote" | "client" | "server" | "host" | "inet", "address" | "addr") => Kind::Ip,
        ("client", "ip") => Kind::Ip,
        ("mac", "address" | "addr") | ("device", "id") => Kind::Device,
        ("post" | "postal" | "zip", "code") => Kind::Address,
        ("email", "address") => Kind::Email,
        (_, "key") if matches!(prev, "api" | "access" | "secret" | "private" | "signing") => {
            Kind::Secret
        }
        ("client", "secret") | ("authentication", "string") => Kind::Secret,
        _ => return None,
    })
}

/// What a column, key or key segment named `name` holds, when its name says it is personal
/// data. `type_name` (may be empty) is the declared type, used for the type veto.
pub fn kind_from_name(name: &str, type_name: &str) -> Option<Kind> {
    let toks = tokens(name);
    let kind = kind_from_tokens(&toks)?;
    let ty = type_name.to_ascii_lowercase();
    if ty.contains("bool") {
        return None;
    }
    let temporal = ty.starts_with("date")
        || ty.starts_with("time")
        || ty.starts_with("interval")
        || ty.starts_with("abstime");
    if temporal && kind != Kind::BirthDate {
        return None;
    }
    Some(kind)
}

fn kind_from_tokens(toks: &[String]) -> Option<Kind> {
    let first = toks.first()?;
    if toks.len() > 1 && FLAG_PREFIXES.contains(&first.as_str()) {
        return None;
    }
    // Strip trailing qualifiers; secrets may also end in `hash` and the like.
    let mut end = toks.len();
    while end > 1 && QUALIFIERS.contains(&toks[end - 1].as_str()) {
        end -= 1;
    }
    let secret_end = {
        let mut e = end;
        while e > 1 && SECRET_QUALIFIERS.contains(&toks[e - 1].as_str()) {
            e -= 1;
        }
        e
    };
    let at = |end: usize| -> Option<Kind> {
        let last = toks[end - 1].as_str();
        let pair = (end >= 2)
            .then(|| head_pair(&toks[end - 2], last))
            .flatten();
        // A one-word concatenation ending in a secret word (`rolpassword`, `userapikey`).
        let glued = || {
            [
                "password",
                "passwd",
                "apikey",
                "accesstoken",
                "refreshtoken",
                "secret",
            ]
            .iter()
            .any(|s| last.len() > s.len() && last.ends_with(s))
            .then_some(Kind::Secret)
        };
        pair.or_else(|| head_word(last)).or_else(glued)
    };
    match at(end) {
        Some(k) => Some(k),
        None if secret_end < end => at(secret_end).filter(|k| *k == Kind::Secret),
        None => None,
    }
}

/// Whether a column named `name` holds identifiers, so digit-only value patterns are skipped
/// there (a 16-digit surrogate key passes Luhn one time in ten).
pub fn holds_identifiers(name: &str) -> bool {
    let toks = tokens(name);
    toks.last().is_some_and(|l| {
        matches!(
            l.as_str(),
            "id" | "ids"
                | "uuid"
                | "guid"
                | "key"
                | "pk"
                | "fk"
                | "ref"
                | "seq"
                | "sequence"
                | "version"
                | "offset"
                | "lsn"
                | "xid"
                | "oid"
                | "count"
                | "cnt"
                | "total"
                | "sum"
                | "size"
                | "bytes"
                | "millis"
                | "ms"
                | "nanos"
                | "epoch"
                | "timestamp"
                | "ts"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(name: &str) -> Option<Kind> {
        kind_from_name(name, "text")
    }

    #[test]
    fn tokenises_snake_camel_and_acronyms() {
        assert_eq!(
            tokens("billingEmailAddress2"),
            ["billing", "email", "address"]
        );
        assert_eq!(tokens("IPAddress"), ["ip", "address"]);
        assert_eq!(tokens("customer_e-mail"), ["customer", "e", "mail"]);
        assert_eq!(tokens("user:42:Phone"), ["user", "phone"]);
        assert_eq!(tokens("Relation Name"), ["relation", "name"]);
        assert_eq!(tokens("__x__"), ["x"]);
        assert!(tokens("123").is_empty());
    }

    #[test]
    fn personal_data_names() {
        use Kind::*;
        for (name, kind) in [
            ("email", Email),
            ("customer_email", Email),
            ("emailAddress", Email),
            ("e_mail", Email),
            ("EMAIL_ADDRESS_PRIMARY", Email),
            ("phone", Phone),
            ("phone_home", Phone),
            ("mobile_number", Phone),
            ("msisdn", Phone),
            ("cellNumber", Phone),
            ("first_name", Name),
            ("lastName", Name),
            ("surname", Name),
            ("customer_name", Name),
            ("full_name", Name),
            ("ssn", IdNumber),
            ("id_number", IdNumber),
            ("national_id", IdNumber),
            ("passport_no", IdNumber),
            ("identity_number", IdNumber),
            ("dob", BirthDate),
            ("date_of_birth", BirthDate),
            ("birth_date", BirthDate),
            ("address", Address),
            ("street_address", Address),
            ("address_line1", Address),
            ("postal_code", Address),
            ("zip", Address),
            ("iban", Account),
            ("account_number", Account),
            ("bank_account", Account),
            ("card_number", Card),
            ("pan", Card),
            ("cvv", Card),
            ("ip", Ip),
            ("ip_address", Ip),
            ("client_addr", Ip),
            ("remote_addr", Ip),
            ("password", Secret),
            ("password_hash", Secret),
            ("api_key", Secret),
            ("apiKey", Secret),
            ("client_secret", Secret),
            ("refresh_token", Secret),
            ("rolpassword", Secret),
            ("authentication_string", Secret),
        ] {
            assert_eq!(k(name), Some(kind), "{name}");
        }
    }

    #[test]
    fn names_about_personal_data_are_not_personal_data() {
        for name in [
            "id",
            "user_id",
            "address_id",
            "email_sent_at",
            "email_count",
            "email_template",
            "email_domain",
            "is_email_verified",
            "phone_verified",
            "has_password",
            "no_password",
            "password_expired",
            "password_changed_at",
            "token_type",
            "card_brand",
            "card_type",
            "name",
            "product_name",
            "table_name",
            "role_name",
            "rolname",
            "usename",
            "user_name",
            "identity_type",
            "identity_name",
            "mail",
            "mailbox",
            "passenger_count",
            "state",
            "country",
            "city",
            "code",
            "number",
            "Relation Name",
            "Index Name",
            "snapshot_id",
            "description",
        ] {
            assert_eq!(k(name), None, "{name}");
        }
    }

    #[test]
    fn declared_type_vetoes() {
        assert_eq!(kind_from_name("email", "bool"), None);
        assert_eq!(kind_from_name("phone", "BOOLEAN"), None);
        assert_eq!(kind_from_name("email", "timestamptz"), None);
        assert_eq!(kind_from_name("dob", "date"), Some(Kind::BirthDate));
        assert_eq!(kind_from_name("phone", "int8"), Some(Kind::Phone));
        assert_eq!(kind_from_name("email", ""), Some(Kind::Email));
    }

    #[test]
    fn identifier_columns() {
        for n in [
            "id",
            "user_id",
            "snapshotId",
            "sequence",
            "parent_snapshot_id",
            "row_count",
        ] {
            assert!(holds_identifiers(n), "{n}");
        }
        for n in ["card_number", "notes", "msisdn", "id_number"] {
            assert!(!holds_identifiers(n), "{n}");
        }
    }
}
