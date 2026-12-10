//! Append-only record of masking being turned off or on for a connection.
//!
//! One JSON object per line in `<config_dir>/audit.jsonl` (0600 on Unix): time, profile id and
//! name, action. No row data, SQL or secrets. Written by Rust from `save_profile` before the
//! profile is stored, so a change that cannot be recorded is not made.

use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::model::ConnectionProfile;

pub const AUDIT_FILE: &str = "audit.jsonl";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AuditAction {
    PiiMaskingOff,
    PiiMaskingOn,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditRecord {
    pub ts: DateTime<Utc>,
    pub action: AuditAction,
    pub profile_id: String,
    pub profile_name: String,
}

impl AuditRecord {
    pub fn now(action: AuditAction, profile: &ConnectionProfile) -> Self {
        Self {
            ts: Utc::now(),
            action,
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
        }
    }
}

pub fn audit_path(config_dir: &Path) -> PathBuf {
    config_dir.join(AUDIT_FILE)
}

/// Appends `record` as one line. The file is created on first use, readable by the owner only.
pub fn append(config_dir: &Path, record: &AuditRecord) -> Result<()> {
    let mut line = serde_json::to_vec(record)?;
    line.push(b'\n');
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(audit_path(config_dir))?;
    // One write per record: with O_APPEND a line is never interleaved with another writer's.
    f.write_all(&line)?;
    f.sync_data()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_append_one_json_line_each_and_hold_no_data() {
        let dir = tempfile::tempdir().unwrap();
        let mut p = crate::masking::tests::profile();
        p.name = "orders \"prod\"\nsecond line".into();
        append(
            dir.path(),
            &AuditRecord::now(AuditAction::PiiMaskingOff, &p),
        )
        .unwrap();
        append(dir.path(), &AuditRecord::now(AuditAction::PiiMaskingOn, &p)).unwrap();

        let text = std::fs::read_to_string(audit_path(dir.path())).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "a newline in the name is escaped: {text}");
        let first: AuditRecord = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(first.action, AuditAction::PiiMaskingOff);
        assert_eq!(first.profile_id, p.id);
        assert_eq!(first.profile_name, p.name);
        let mut keys: Vec<String> =
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(lines[1])
                .unwrap()
                .keys()
                .cloned()
                .collect();
        keys.sort();
        assert_eq!(keys, ["action", "profileId", "profileName", "ts"]);
        assert!(lines[1].contains("\"piiMaskingOn\""));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(audit_path(dir.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
