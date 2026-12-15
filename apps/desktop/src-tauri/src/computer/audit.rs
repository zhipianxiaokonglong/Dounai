//! Local JSONL audit log for computer control (T1).
//!
//! Files live under `<data_dir>/audit/computer-YYYYMMDD.jsonl` (UTC date),
//! are plaintext local-only, rotate after 30 days, never store screenshots,
//! and redact password / typed-text arguments before hashing.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const RETAIN_DAYS: u32 = 30;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApprovalAudit {
    /// "allow" | "deny" | "once" | "allow_for_task" | "blocked" | "aborted"
    pub decision: String,
    /// "policy" | "once" | "task" | "app_30m" | "start" | "abort" | ...
    pub scope: String,
    /// "policy" | "user" | "hotkey" | "mouse_away" | "user_takeover" | "watchdog" | ...
    pub source: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditEntry {
    pub ts: String,
    pub task_id: String,
    pub tool: String,
    pub args_digest: String,
    pub target: String,
    pub risk_level: String,
    pub risk_category: String,
    pub result: String,
    pub blocked: bool,
    pub approval: ApprovalAudit,
}

impl AuditEntry {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        now_secs: u64,
        task_id: &str,
        tool: &str,
        args_digest: &str,
        target: &str,
        risk_level: &str,
        risk_category: &str,
        result: &str,
        blocked: bool,
        approval: ApprovalAudit,
    ) -> Self {
        Self {
            ts: format_rfc3339_utc(now_secs),
            task_id: task_id.to_string(),
            tool: tool.to_string(),
            args_digest: args_digest.to_string(),
            target: sanitize_target_text(target),
            risk_level: risk_level.to_string(),
            risk_category: risk_category.to_string(),
            result: result.to_string(),
            blocked,
            approval,
        }
    }
}

fn sanitize_target_text(target: &str) -> String {
    // Keep targets short and single-line; never include obvious secrets.
    let truncated: String = target.chars().take(300).collect();
    truncated.replace(['\r', '\n'], " ")
}

/// Deterministic 64-bit FNV-1a digest rendered as hex (stable across runs).
pub fn fnv1a64_hex(input: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

/// Redact arguments before they are hashed / logged.
///
/// - Password-like input is replaced by `{"type":"password"}`.
/// - Normal typed text keeps only length + digest, never the raw text.
pub fn redact_arguments(tool: &str, args: &Value, password_like: bool) -> Value {
    if tool == "keyboard.type" {
        if password_like {
            return json!({"type": "password"});
        }
        let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
        let mut out = json!({
            "text_len": text.chars().count(),
            "text_digest": fnv1a64_hex(text.as_bytes()),
        });
        if let Some(interval) = args.get("interval_ms") {
            if let Some(obj) = out.as_object_mut() {
                obj.insert("interval_ms".to_string(), interval.clone());
            }
        }
        return out;
    }
    if let Some(text) = args.get("text").and_then(|v| v.as_str()) {
        // Defensive: strip a raw `text` field from other tools too.
        let mut cloned = args.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.remove("text");
            obj.insert(
                "text_len".to_string(),
                json!(text.chars().count()),
            );
        }
        return cloned;
    }
    if password_like {
        return json!({"type": "password"});
    }
    args.clone()
}

pub fn args_digest(tool: &str, args: &Value, password_like: bool) -> String {
    let redacted = redact_arguments(tool, args, password_like);
    let canonical = serde_json::to_string(&redacted).unwrap_or_else(|_| "{}".to_string());
    format!("fnv1a64:{}", fnv1a64_hex(canonical.as_bytes()))
}

/// Short safe target text derived from arguments (never raw typed text).
pub fn safe_target(tool: &str, args: &Value) -> String {
    let value = match tool {
        "keyboard.type" => {
            let len = args
                .get("text")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().count())
                .unwrap_or(0);
            format!("text(len={len})")
        }
        "screen.focus" => args
            .get("window")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "app.launch" => args
            .get("target")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "task.stop" => args
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "pointer.click" | "pointer.scroll" => match (args.get("x"), args.get("y")) {
            (Some(x), Some(y)) => format!("({x},{y})"),
            _ => String::new(),
        },
        "pointer.drag" => match (args.get("from"), args.get("to")) {
            (Some(from), Some(to)) => format!("{from}->{to}"),
            _ => String::new(),
        },
        "keyboard.hotkey" => args
            .get("keys")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join("+")
            })
            .unwrap_or_default(),
        "screen.look" => args
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        _ => String::new(),
    };
    sanitize_target_text(&value)
}

pub fn format_rfc3339_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn utc_date_stamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}{month:02}{day:02}")
}

/// Howard Hinnant's civil_from_days algorithm (days since 1970-01-01).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Inverse of `civil_from_days` (days since 1970-01-01).
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

#[derive(Clone, Debug)]
pub struct AuditLogger {
    dir: PathBuf,
    retain_days: u32,
}

impl AuditLogger {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            retain_days: RETAIN_DAYS,
        }
    }

    pub fn with_retention(dir: impl Into<PathBuf>, retain_days: u32) -> Self {
        Self {
            dir: dir.into(),
            retain_days,
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Append one entry to the day file derived from `entry.ts`.
    /// Failures are returned so callers can surface a degraded warning
    /// without blocking safety decisions.
    pub fn append(&self, entry: &AuditEntry) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let stamp = stamp_from_rfc3339(&entry.ts).unwrap_or_else(|| "00000000".to_string());
        let path = self.dir.join(format!("computer-{stamp}.jsonl"));
        let mut line = serde_json::to_string(entry)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        file.write_all(line.as_bytes())
    }

    /// Remove day files older than the retention window (default 30 days).
    pub fn rotate(&self, now_secs: u64) -> io::Result<Vec<PathBuf>> {
        let today_days = (now_secs / 86_400) as i64;
        let mut removed = Vec::new();
        if !self.dir.is_dir() {
            return Ok(removed);
        }
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(stamp) = name
                .strip_prefix("computer-")
                .and_then(|s| s.strip_suffix(".jsonl"))
            else {
                continue;
            };
            let Some(file_days) = parse_stamp_days(stamp) else {
                continue;
            };
            if today_days - file_days > self.retain_days as i64 {
                fs::remove_file(&path)?;
                removed.push(path);
            }
        }
        Ok(removed)
    }

    /// Export all audit lines into one file (chronological by day filename).
    pub fn export(&self, dest: &Path) -> io::Result<usize> {
        let mut files: Vec<PathBuf> = Vec::new();
        if self.dir.is_dir() {
            for entry in fs::read_dir(&self.dir)? {
                let entry = entry?;
                let path = entry.path();
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("computer-") && name.ends_with(".jsonl") {
                        files.push(path);
                    }
                }
            }
        }
        files.sort();
        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let mut out = fs::File::create(dest)?;
        let mut count = 0usize;
        for path in files {
            let content = fs::read_to_string(path)?;
            for line in content.lines() {
                if line.trim().is_empty() {
                    continue;
                }
                out.write_all(line.as_bytes())?;
                out.write_all(b"\n")?;
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn read_all(&self) -> io::Result<Vec<AuditEntry>> {
        let mut files: Vec<PathBuf> = Vec::new();
        if self.dir.is_dir() {
            for entry in fs::read_dir(&self.dir)? {
                let entry = entry?;
                let path = entry.path();
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("computer-") && name.ends_with(".jsonl") {
                        files.push(path);
                    }
                }
            }
        }
        files.sort();
        let mut out = Vec::new();
        for path in files {
            let content = fs::read_to_string(path)?;
            for line in content.lines() {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(entry) = serde_json::from_str::<AuditEntry>(line) {
                    out.push(entry);
                }
            }
        }
        Ok(out)
    }
}

fn stamp_from_rfc3339(ts: &str) -> Option<String> {
    // Expect "YYYY-MM-DDTHH:MM:SSZ".
    let bytes = ts.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let date = &ts[..10];
    if date.as_bytes()[4] != b'-' || date.as_bytes()[7] != b'-' {
        return None;
    }
    let stamp: String = date.chars().filter(|c| c.is_ascii_digit()).collect();
    (stamp.len() == 8).then_some(stamp)
}

fn parse_stamp_days(stamp: &str) -> Option<i64> {
    if stamp.len() != 8 || !stamp.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let year: i64 = stamp[0..4].parse().ok()?;
    let month: u32 = stamp[4..6].parse().ok()?;
    let day: u32 = stamp[6..8].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_audit_dir(name: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "dounai-audit-test-{}-{}-{}",
            std::process::id(),
            name,
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_entry(now_secs: u64) -> AuditEntry {
        AuditEntry::new(
            now_secs,
            "task-1",
            "pointer.click",
            "fnv1a64:abc",
            "(10,20)",
            "L1",
            "privacy_screen",
            "allowed",
            false,
            ApprovalAudit {
                decision: "allow".to_string(),
                scope: "policy".to_string(),
                source: "policy".to_string(),
            },
        )
    }

    #[test]
    fn date_formatting_and_civil_roundtrip() {
        // 2026-12-15T00:00:00Z = 1797292800
        let secs = 1_797_292_800;
        assert_eq!(utc_date_stamp(secs), "20261215");
        assert_eq!(format_rfc3339_utc(secs), "2026-12-15T00:00:00Z");
        let days = days_from_civil(2026, 12, 15);
        assert_eq!(civil_from_days(days), (2026, 12, 15));
    }

    #[test]
    fn append_writes_jsonl_with_all_fields() {
        let dir = temp_audit_dir("append");
        let logger = AuditLogger::new(&dir);
        let now = 1_797_292_800;
        logger.append(&sample_entry(now)).unwrap();
        let file = dir.join("computer-20261215.jsonl");
        assert!(file.is_file());
        let text = fs::read_to_string(&file).unwrap();
        let value: Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        for key in [
            "ts",
            "task_id",
            "tool",
            "args_digest",
            "target",
            "risk_level",
            "risk_category",
            "result",
            "blocked",
            "approval",
        ] {
            assert!(value.get(key).is_some(), "missing field {key}");
        }
        assert_eq!(value["approval"]["decision"], "allow");
        assert_eq!(value["approval"]["scope"], "policy");
        assert_eq!(value["approval"]["source"], "policy");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn password_and_typed_text_are_redacted() {
        let args = json!({"text": "hunter2-secret", "interval_ms": 5});
        let redacted = redact_arguments("keyboard.type", &args, false);
        assert_eq!(redacted["text_len"], 14);
        assert!(redacted.get("text").is_none());
        let digest_a = args_digest("keyboard.type", &args, false);
        let digest_b = args_digest("keyboard.type", &args, false);
        assert_eq!(digest_a, digest_b);
        assert!(!digest_a.contains("hunter2"));

        let password_redacted = redact_arguments("keyboard.type", &args, true);
        assert_eq!(password_redacted, json!({"type": "password"}));
        let password_digest = args_digest("keyboard.type", &args, true);
        assert_ne!(password_digest, digest_a);
        assert!(!password_digest.contains("hunter2"));
        assert_eq!(safe_target("keyboard.type", &args), "text(len=14)");
    }

    #[test]
    fn rotate_removes_files_older_than_30_days() {
        let dir = temp_audit_dir("rotate");
        fs::create_dir_all(&dir).unwrap();
        let now = 1_797_292_800; // 2026-12-15
        let today = (now / 86_400) as i64;
        let old_stamp = utc_date_stamp((today as u64 - 31) * 86_400);
        let edge_stamp = utc_date_stamp((today as u64 - 30) * 86_400);
        let old_file = dir.join(format!("computer-{old_stamp}.jsonl"));
        let edge_file = dir.join(format!("computer-{edge_stamp}.jsonl"));
        fs::write(&old_file, "{}\n").unwrap();
        fs::write(&edge_file, "{}\n").unwrap();
        let logger = AuditLogger::new(&dir);
        let removed = logger.rotate(now).unwrap();
        assert_eq!(removed, vec![old_file.clone()]);
        assert!(!old_file.exists());
        assert!(edge_file.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_merges_days_and_roundtrips() {
        let dir = temp_audit_dir("export");
        let logger = AuditLogger::new(&dir);
        let day1 = 1_797_292_800;
        let day2 = day1 + 86_400;
        logger.append(&sample_entry(day1)).unwrap();
        logger.append(&sample_entry(day2)).unwrap();
        let entries = logger.read_all().unwrap();
        assert_eq!(entries.len(), 2);
        let dest = dir.join("export").join("all.jsonl");
        let count = logger.export(&dest).unwrap();
        assert_eq!(count, 2);
        let exported = fs::read_to_string(&dest).unwrap();
        assert_eq!(exported.lines().count(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_failure_is_reported_not_panicking() {
        let dir = temp_audit_dir("fail");
        // Point the logger at a path that is a file, not a directory.
        let file = dir.join("not-a-dir");
        fs::write(&file, b"x").unwrap();
        let logger = AuditLogger::new(&file);
        assert!(logger.append(&sample_entry(1_797_292_800)).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
