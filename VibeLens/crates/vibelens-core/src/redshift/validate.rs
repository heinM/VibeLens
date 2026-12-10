//! Checks on everything a Redshift profile or call puts into a signed Data API request.
//!
//! Nothing here is a secret, but these values are signed with the user's IAM identity and sent
//! to AWS, and the profile file can be edited by hand (R9). So each one is held to the character
//! set and length Redshift documents before any request is built, and the messages say which
//! rule was broken without echoing more than the field name.

use crate::error::{CoreError, Result};
use crate::model::{RedshiftAuth, RedshiftOptions, RedshiftTarget};

/// Redshift identifiers (database, schema, table and user names) are at most 127 bytes.
const MAX_NAME_BYTES: usize = 127;
/// Secrets Manager ARNs are at most 2048 characters.
const MAX_ARN_LEN: usize = 2048;

fn invalid<T>(message: impl Into<String>) -> Result<T> {
    Err(CoreError::Invalid(message.into()))
}

/// The whole profile section: target, database, region and authentication, including the rule
/// that a database user is only meaningful for a provisioned cluster. Called when a profile is
/// saved (through `cleartext::check_profile`) and again before it is used.
pub fn validate_options(o: &RedshiftOptions) -> Result<()> {
    // A direct connection uses neither the Data API target nor an AWS identity: only the
    // database and its own fields are sent anywhere, so only those are held to a rule.
    if let RedshiftAuth::EntraBrowser {
        host,
        port,
        tenant_id,
        client_id,
        scope,
        listen_port,
        pgproxy,
    } = &o.auth
    {
        database_name_ok(&o.database)?;
        endpoint_host_ok(host)?;
        if *port == 0 {
            return invalid("the endpoint port must be between 1 and 65535");
        }
        entra_tenant_ok(tenant_id)?;
        entra_client_id_ok(client_id)?;
        entra_scope_ok(scope)?;
        if *listen_port < 1024 {
            return invalid("the sign-in redirect port must be between 1024 and 65535");
        }
        if let Some(p) = pgproxy {
            if let Some(url) = p.health_url.as_deref().filter(|u| !u.trim().is_empty()) {
                proxy_health_url_ok(url)?;
            }
            if let Some(path) = p.ca_cert_path.as_deref().filter(|c| !c.trim().is_empty()) {
                ca_cert_path_ok(path)?;
            }
        }
        return Ok(());
    }
    match &o.target {
        RedshiftTarget::Provisioned { cluster_identifier } => {
            cluster_identifier_ok(cluster_identifier)?
        }
        RedshiftTarget::Serverless { workgroup_name } => workgroup_name_ok(workgroup_name)?,
    }
    database_name_ok(&o.database)?;
    region_ok(&o.aws.region)?;
    match &o.auth {
        RedshiftAuth::IamIdentity | RedshiftAuth::EntraBrowser { .. } => {}
        RedshiftAuth::DbUser { db_user } => {
            if matches!(o.target, RedshiftTarget::Serverless { .. }) {
                return invalid(
                    "a database user can be chosen only for a provisioned cluster. Redshift \
                     Serverless maps the IAM identity to the database user; use IAM identity or a \
                     Secrets Manager secret instead",
                );
            }
            db_user_ok(db_user)?;
        }
        RedshiftAuth::Secret { secret_arn } => {
            secret_arn_ok(secret_arn)?;
            // The Data API reads the secret in the profile's region; an ARN for another region
            // would be signed and sent to the wrong place, or fail obscurely.
            let region = secret_arn.trim().split(':').nth(3).unwrap_or_default();
            if region != o.aws.region.trim() {
                return invalid(format!(
                    "the secret is in region {region}, but this connection is in {}: use a secret \
                     in the connection's region",
                    o.aws.region.trim()
                ));
            }
        }
    }
    Ok(())
}

/// The pg-proxy CA bundle: an absolute path, so what is read never depends on the app's
/// working directory. Whether the file exists is checked when it is loaded.
pub fn ca_cert_path_ok(s: &str) -> Result<()> {
    let s = s.trim();
    if s.contains('\0') || !std::path::Path::new(s).is_absolute() {
        return invalid("the CA certificate path must be a full path to a PEM file");
    }
    Ok(())
}

/// Cluster identifier, as AWS documents it and the connection form enforces: 1 to 63 lower-case
/// letters, digits or hyphens, starting with a letter, with no two hyphens in a row and no
/// hyphen at the end.
pub fn cluster_identifier_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=63).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.contains("--")
        && !s.ends_with('-');
    if ok {
        Ok(())
    } else {
        invalid(
            "the cluster identifier is not valid: it has 1 to 63 lower-case letters, digits or hyphens, \
             starts with a letter, and has no two hyphens in a row and no hyphen at the end",
        )
    }
}

/// Workgroup name: 3 to 64 lower-case letters, digits or hyphens (AWS's rule and the form's).
pub fn workgroup_name_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (3..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        Ok(())
    } else {
        invalid(
            "the workgroup name is not valid: it has 3 to 64 lower-case letters, digits or hyphens",
        )
    }
}

/// The profile's database: 1 to 64 characters, a lower-case letter or underscore and then
/// lower-case letters, digits, underscores or dollar signs. This is the connection form's rule
/// (and the documented one for a cluster's database name), so a profile the form saves is never
/// refused here and the other way round.
pub fn database_name_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=64).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'$');
    if ok {
        Ok(())
    } else {
        invalid(
            "the database name is not valid: it starts with a lower-case letter or underscore, \
             has only lower-case letters, digits, underscores or dollar signs, and is at most 64 \
             characters",
        )
    }
}

/// A database named for one call (the browser passes names `ListDatabases` returned, the agent
/// passes what the model wrote): an ASCII letter or underscore, then ASCII letters, digits,
/// underscores or dollar signs, at most 127 bytes. Wider than [`database_name_ok`] because a
/// database created with SQL may have a longer or mixed-case name. ASCII only, so a look-alike of
/// the default (`dеv` with a Cyrillic `е`) cannot be named on an approval card.
pub fn requested_database_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=MAX_NAME_BYTES).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$');
    if ok {
        Ok(())
    } else {
        invalid(
            "the database name is not valid: it starts with an ASCII letter or underscore, has \
             only ASCII letters, digits, underscores or dollar signs, and is at most 127 bytes. \
             Other characters are refused so that a look-alike of another database's name \
             cannot be named",
        )
    }
}

/// Database user for `GetClusterCredentials`: starts with a letter, then letters, digits and
/// `_ + . @ -`; 1 to 64 characters (the API's documented limit and the form's). No `:` or `/`,
/// which the API refuses.
pub fn db_user_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=64).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'.' | b'@' | b'-'));
    if ok {
        Ok(())
    } else {
        invalid(
            "the database user is not valid: it starts with a letter and has only letters, \
             digits and _ + . @ -, at most 64 characters",
        )
    }
}

/// `arn:<partition>:secretsmanager:<region>:<12-digit account>:secret:<name>`. The name may hold
/// letters, digits and `/ _ + = . @ -` (Secrets Manager's own set, plus the random suffix).
pub fn secret_arn_ok(s: &str) -> Result<()> {
    let bad = || {
        invalid(
            "the secret is not a Secrets Manager ARN: expected \
             arn:aws:secretsmanager:<region>:<account id>:secret:<name>",
        )
    };
    let s = s.trim();
    if s.is_empty() || s.len() > MAX_ARN_LEN {
        return bad();
    }
    let parts: Vec<&str> = s.splitn(7, ':').collect();
    let [arn, partition, service, region, account, kind, name] = parts.as_slice() else {
        return bad();
    };
    // `aws`, `aws-cn`, `aws-us-gov`, `aws-iso-b`, ...: `aws` and then lower-case letters or hyphens.
    let partition_ok = partition
        .strip_prefix("aws")
        .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'));
    let name_ok = !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'+' | b'=' | b'.' | b'@' | b'-')
        });
    if *arn == "arn"
        && partition_ok
        && *service == "secretsmanager"
        && region_ok(region).is_ok()
        && account.len() == 12
        && account.bytes().all(|b| b.is_ascii_digit())
        && *kind == "secret"
        && name_ok
    {
        Ok(())
    } else {
        bad()
    }
}

/// An AWS region code (`eu-west-1`, `us-gov-west-1`, `cn-north-1`). It becomes part of the
/// endpoint host name, so nothing else is accepted.
pub fn region_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=32).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.ends_with('-');
    if ok {
        Ok(())
    } else {
        invalid("the AWS region is not valid: expected a region code such as eu-west-1")
    }
}

/// Endpoint host of a direct connection: a DNS name of at most 253 bytes made of labels of
/// letters, digits and hyphens. The access token is sent only there, over TLS verified against
/// this name, so an IP address (which no certificate would match) is refused.
pub fn endpoint_host_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let label_ok = |l: &str| {
        (1..=63).contains(&l.len())
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    let ok = (1..=253).contains(&s.len())
        && s.contains('.')
        && s.split('.').all(label_ok)
        && s.rsplit('.')
            .next()
            .is_some_and(|tld| tld.bytes().any(|b| b.is_ascii_alphabetic()));
    if ok {
        Ok(())
    } else {
        invalid(
            "the endpoint host is not valid: use the cluster or workgroup endpoint's DNS name \
             (for example name.abc123.eu-west-1.redshift.amazonaws.com), without a scheme, port \
             or path",
        )
    }
}

/// Health listener of a PGProxy: an `http://` or `https://` URL with a host and no credentials.
pub fn proxy_health_url_ok(s: &str) -> Result<()> {
    let ok = url::Url::parse(s.trim()).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.host_str().is_some_and(|h| !h.is_empty())
            && u.username().is_empty()
            && u.password().is_none()
    });
    if ok {
        Ok(())
    } else {
        invalid(
            "the PGProxy health URL is not valid: use http:// or https:// and the host and port \
             of its health listener, for example http://pgproxy.internal:8080",
        )
    }
}

/// Entra tenant: a tenant id (GUID) or a verified domain. It becomes one path segment of the
/// sign-in URL, so only letters, digits, dots and hyphens are accepted.
pub fn entra_tenant_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=253).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !s.starts_with('.')
        && !s.contains("..");
    if ok {
        Ok(())
    } else {
        invalid("the Entra tenant is not valid: use the tenant id (a GUID) or the tenant's domain")
    }
}

/// Entra application (client) id: a GUID, accepted as 1 to 64 letters, digits or hyphens.
pub fn entra_client_id_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok =
        (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if ok {
        Ok(())
    } else {
        invalid("the Entra client id is not valid: use the application (client) id, a GUID")
    }
}

/// OAuth scope(s) to request: 1 to 512 visible ASCII characters, several separated by single
/// spaces, none of the characters OAuth forbids in a scope (`"` and `\`).
pub fn entra_scope_ok(s: &str) -> Result<()> {
    let s = s.trim();
    let ok = (1..=512).contains(&s.len())
        && s.bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\\' || b == b' ')
        && !s.contains("  ");
    if ok {
        Ok(())
    } else {
        invalid(
            "the scope is not valid: use the scope of the Entra application, for example \
             api://<client id>/jdbc_login",
        )
    }
}

/// A schema or table name that a browsing call sends to Redshift: non-empty, at most 127 bytes,
/// no control characters. Quoted identifiers may legitimately contain spaces and punctuation, so
/// this is a bound, not a grammar; the Data API sends it as a JSON string, never as SQL.
pub fn object_name_ok(what: &str, s: &str) -> Result<()> {
    if s.is_empty() || s.len() > MAX_NAME_BYTES || s.chars().any(char::is_control) {
        return invalid(format!(
            "the {what} name is not valid: it must be 1 to 127 bytes without control characters"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AwsIdentity, AwsTarget};

    fn opts(target: RedshiftTarget, auth: RedshiftAuth) -> RedshiftOptions {
        RedshiftOptions {
            target,
            database: "dev".into(),
            aws: AwsTarget {
                identity: AwsIdentity::DefaultChain,
                region: "eu-west-1".into(),
            },
            auth,
        }
    }
    fn prov() -> RedshiftTarget {
        RedshiftTarget::Provisioned {
            cluster_identifier: "analytics-1".into(),
        }
    }
    fn sls() -> RedshiftTarget {
        RedshiftTarget::Serverless {
            workgroup_name: "default-wg".into(),
        }
    }

    #[test]
    fn cluster_identifiers() {
        for ok in ["a", "analytics-1", "x1-y2-z3", &"a".repeat(63)] {
            cluster_identifier_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        for bad in [
            "",
            "1abc",
            "-abc",
            "abc-",
            "a--b",
            "a_b",
            "a.b",
            "a b",
            "a/b",
            "a?x=1",
            "Prod-Cluster",
            &"a".repeat(64),
        ] {
            assert!(cluster_identifier_ok(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn workgroup_names() {
        for ok in ["abc", "default-wg", "1wg", &"a".repeat(64)] {
            workgroup_name_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        for bad in [
            "",
            "ab",
            "a_bc",
            "WG-1",
            "wg.1",
            "wg 1",
            "wg/1",
            &"a".repeat(65),
        ] {
            assert!(workgroup_name_ok(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn database_names() {
        for ok in ["dev", "_x", "sales$2024", &"a".repeat(64)] {
            database_name_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
            requested_database_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        // The profile field follows the form; a name the server listed may be wider.
        for listed in ["Sales", "Big$DB_2", &"a".repeat(127)] {
            assert!(database_name_ok(listed).is_err(), "{listed}");
            requested_database_ok(listed).unwrap_or_else(|e| panic!("{listed}: {e}"));
        }
        // LOW 4: a look-alike of `dev` with a Cyrillic `е`, and any other non-ASCII name.
        for spoof in ["d\u{0435}v", "Ünïcode", "dev\u{200b}"] {
            let m = requested_database_ok(spoof).unwrap_err().to_string();
            assert!(m.contains("ASCII"), "{m}");
        }
        for bad in [
            "",
            "1db",
            "my db",
            "db;drop",
            "db\"x",
            "d\nb",
            "db-1",
            &"a".repeat(128),
        ] {
            assert!(database_name_ok(bad).is_err(), "{bad:?}");
            assert!(requested_database_ok(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn db_users() {
        for ok in ["awsuser", "app.reader", "jane@example.com", "a-b_c+d"] {
            db_user_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        for bad in [
            "",
            "1user",
            "IAM:alice",
            "a/b",
            "a b",
            "a\u{0}",
            &"a".repeat(65),
        ] {
            assert!(db_user_ok(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn secret_arns() {
        for ok in [
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:redshift/app-AbCdEf",
            "arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:x",
            "arn:aws-cn:secretsmanager:cn-north-1:123456789012:secret:a_b+c=d.e@f-g",
        ] {
            secret_arn_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        for bad in [
            "",
            "my-secret",
            "arn:aws:s3:::bucket",
            "arn:aws:secretsmanager:eu-west-1:12345678901:secret:x",
            "arn:aws:secretsmanager:eu-west-1:123456789012:parameter:x",
            "arn:aws:secretsmanager:EU-WEST-1:123456789012:secret:x",
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:",
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:a b",
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:a:b",
            "arn:other:secretsmanager:eu-west-1:123456789012:secret:x",
            "arn:aws2:secretsmanager:eu-west-1:123456789012:secret:x",
            "https://secretsmanager.eu-west-1.amazonaws.com/x",
        ] {
            assert!(secret_arn_ok(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn regions() {
        for ok in ["eu-west-1", "us-gov-west-1", "cn-north-1", "ap-southeast-5"] {
            region_ok(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        }
        for bad in [
            "",
            "EU-WEST-1",
            "eu-west-1.",
            "eu west 1",
            "evil.com/x",
            "-x",
        ] {
            assert!(region_ok(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn db_user_is_for_provisioned_clusters_only() {
        let db_user = RedshiftAuth::DbUser {
            db_user: "awsuser".into(),
        };
        validate_options(&opts(prov(), db_user.clone())).unwrap();
        let m = validate_options(&opts(sls(), db_user))
            .unwrap_err()
            .to_string();
        assert!(m.contains("provisioned"), "{m}");
        for auth in [
            RedshiftAuth::IamIdentity,
            RedshiftAuth::Secret {
                secret_arn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:x".into(),
            },
        ] {
            validate_options(&opts(prov(), auth.clone())).unwrap();
            validate_options(&opts(sls(), auth)).unwrap();
        }
    }

    /// LOW 5: the secret must be in the connection's region.
    #[test]
    fn a_secret_in_another_region_is_refused() {
        let o = opts(
            prov(),
            RedshiftAuth::Secret {
                secret_arn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:x".into(),
            },
        );
        let m = validate_options(&o).unwrap_err().to_string();
        assert!(m.contains("us-east-1") && m.contains("eu-west-1"), "{m}");
    }

    #[test]
    fn every_field_is_checked() {
        let mut o = opts(prov(), RedshiftAuth::IamIdentity);
        o.database = "bad name".into();
        assert!(validate_options(&o).is_err());
        let mut o = opts(prov(), RedshiftAuth::IamIdentity);
        o.aws.region = "x/y".into();
        assert!(validate_options(&o).is_err());
        let o = opts(
            RedshiftTarget::Provisioned {
                cluster_identifier: "a--b".into(),
            },
            RedshiftAuth::IamIdentity,
        );
        assert!(validate_options(&o).is_err());
        let o = opts(
            prov(),
            RedshiftAuth::Secret {
                secret_arn: "not-an-arn".into(),
            },
        );
        assert!(validate_options(&o).is_err());
    }

    #[test]
    fn object_names_are_bounded() {
        object_name_ok("schema", "public").unwrap();
        object_name_ok("table", "My Table").unwrap();
        assert!(object_name_ok("schema", "").is_err());
        assert!(object_name_ok("schema", "a\nb").is_err());
        assert!(object_name_ok("table", &"a".repeat(128)).is_err());
    }

    #[test]
    fn options_reject_malformed_enums_instead_of_defaulting() {
        let good = serde_json::json!({
            "target": {"kind": "serverless", "workgroupName": "wg-one"},
            "database": "dev",
            "aws": {"identity": {"kind": "defaultChain"}, "region": "eu-west-1"},
            "auth": {"kind": "iamIdentity"}
        });
        let o: RedshiftOptions = serde_json::from_value(good.clone()).unwrap();
        assert_eq!(o.auth, RedshiftAuth::IamIdentity);
        let mut bad = good.clone();
        bad["auth"] = serde_json::json!({"kind": "password"});
        assert!(serde_json::from_value::<RedshiftOptions>(bad).is_err());
        let mut bad = good.clone();
        bad["target"] = serde_json::json!({"kind": "cluster", "clusterIdentifier": "x"});
        assert!(serde_json::from_value::<RedshiftOptions>(bad).is_err());
        let mut bad = good;
        bad.as_object_mut().unwrap().remove("auth");
        assert!(serde_json::from_value::<RedshiftOptions>(bad).is_err());
    }

    fn entra() -> RedshiftAuth {
        RedshiftAuth::EntraBrowser {
            host: "wh-1.abc123.eu-west-1.redshift.amazonaws.com".into(),
            port: 5439,
            tenant_id: "11111111-2222-3333-4444-555555555555".into(),
            client_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".into(),
            scope: "api://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/jdbc_login".into(),
            listen_port: 7890,
            pgproxy: None,
        }
    }

    /// A direct connection ignores the Data API target and the region (the form leaves them
    /// blank), and every field of its own is checked.
    #[test]
    fn entra_browser_fields() {
        let mut o = opts(
            RedshiftTarget::Provisioned {
                cluster_identifier: String::new(),
            },
            entra(),
        );
        o.aws.region = String::new();
        validate_options(&o).unwrap();

        let with = |f: &dyn Fn(&mut RedshiftAuth)| {
            let mut o = o.clone();
            f(&mut o.auth);
            validate_options(&o)
        };
        macro_rules! set {
            ($field:ident, $value:expr) => {
                with(&|a| {
                    if let RedshiftAuth::EntraBrowser { $field, .. } = a {
                        *$field = $value;
                    }
                })
            };
        }
        for h in [
            "",
            "localhost",
            "10.0.0.1",
            "https://x.redshift.amazonaws.com",
            "x.redshift.amazonaws.com:5439",
            "x.redshift.amazonaws.com/dev",
            "-x.example.com",
        ] {
            assert!(set!(host, h.to_string()).is_err(), "{h}");
        }
        assert!(set!(port, 0).is_err());
        assert!(set!(listen_port, 80).is_err());
        let proxy = |health: &str| {
            set!(
                pgproxy,
                Some(crate::model::RedshiftProxyOptions {
                    token_login: true,
                    health_url: Some(health.to_string()),
                    ca_cert_path: None,
                })
            )
        };
        assert!(proxy("http://pgproxy.internal:8080").is_ok());
        assert!(proxy("").is_ok());
        for bad in [
            "pgproxy.internal:8080",
            "ftp://pgproxy",
            "http://u:p@pgproxy:8080",
        ] {
            assert!(proxy(bad).is_err(), "{bad}");
        }
        let ca = |path: Option<&str>| {
            set!(
                pgproxy,
                Some(crate::model::RedshiftProxyOptions {
                    token_login: true,
                    health_url: None,
                    ca_cert_path: path.map(str::to_string),
                })
            )
        };
        assert!(ca(None).is_ok());
        assert!(ca(Some("  ")).is_ok(), "blank is no CA bundle");
        assert!(
            ca(Some(if cfg!(windows) {
                r"C:\certs\ca.pem"
            } else {
                "/etc/ssl/ca.pem"
            }))
            .is_ok()
        );
        for bad in [
            "ca.pem",
            "./ca.pem",
            "../ca.pem",
            "certs/ca.pem",
            "/etc/ca\0.pem",
        ] {
            assert!(ca(Some(bad)).is_err(), "{bad:?}");
        }
        for tenant in ["", "a/b", "a b", "..", "x?y=1"] {
            assert!(set!(tenant_id, tenant.to_string()).is_err(), "{tenant}");
        }
        assert!(set!(tenant_id, "contoso.onmicrosoft.com".to_string()).is_ok());
        for id in ["", "a b", "id&x=1"] {
            assert!(set!(client_id, id.to_string()).is_err(), "{id}");
        }
        for sc in ["", "a  b", "a\nb", "a\"b"] {
            assert!(set!(scope, sc.to_string()).is_err(), "{sc:?}");
        }
        assert!(set!(scope, "api://x/jdbc_login offline_access".to_string()).is_ok());
        let mut bad_db = o.clone();
        bad_db.database = "Bad Name".into();
        assert!(validate_options(&bad_db).is_err());
    }
}
