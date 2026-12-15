//! Persistent hotkey registry for the four global actions (T1).
//!
//! Pure validation/persistence logic lives here; the Tauri plugin calls are in
//! `computer.rs` / `main.rs`. All hotkeys require at least one modifier and
//! must not collide with each other or with reserved system combinations.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HotkeyAction {
    ToggleWindow,
    ToggleDnd,
    AbortTask,
    VoiceInput,
}

impl HotkeyAction {
    pub const ALL: [HotkeyAction; 4] = [
        HotkeyAction::ToggleWindow,
        HotkeyAction::ToggleDnd,
        HotkeyAction::AbortTask,
        HotkeyAction::VoiceInput,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            HotkeyAction::ToggleWindow => "toggle_window",
            HotkeyAction::ToggleDnd => "toggle_dnd",
            HotkeyAction::AbortTask => "abort_task",
            HotkeyAction::VoiceInput => "voice_input",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "toggle_window" => Some(HotkeyAction::ToggleWindow),
            "toggle_dnd" => Some(HotkeyAction::ToggleDnd),
            "abort_task" => Some(HotkeyAction::AbortTask),
            "voice_input" => Some(HotkeyAction::VoiceInput),
            _ => None,
        }
    }

    pub fn default_accel(self) -> &'static str {
        match self {
            HotkeyAction::ToggleWindow => "Ctrl+Alt+D",
            HotkeyAction::ToggleDnd => "Ctrl+Alt+Q",
            HotkeyAction::AbortTask => "Ctrl+Alt+X",
            HotkeyAction::VoiceInput => "Ctrl+Alt+V",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            HotkeyAction::ToggleWindow => "唤起 / 收起悬浮窗",
            HotkeyAction::ToggleDnd => "勿扰（快速静音）",
            HotkeyAction::AbortTask => "急停（中止电脑任务）",
            HotkeyAction::VoiceInput => "语音输入（开始/结束录音并发送）",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HotkeyError {
    Invalid(String),
    MissingModifier,
    Reserved(String),
    Conflict(String),
    Persist(String),
}

impl fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HotkeyError::Invalid(msg) => write!(f, "热键格式无效：{msg}"),
            HotkeyError::MissingModifier => write!(f, "热键至少需要一个修饰键（Ctrl/Alt/Shift/Win）"),
            HotkeyError::Reserved(accel) => write!(f, "该组合为系统保留热键：{accel}"),
            HotkeyError::Conflict(other) => write!(f, "热键与「{other}」冲突"),
            HotkeyError::Persist(msg) => write!(f, "热键配置保存失败：{msg}"),
        }
    }
}

impl std::error::Error for HotkeyError {}

const RESERVED: &[&str] = &[
    "Ctrl+Alt+Delete",
    "Alt+Tab",
    "Alt+F4",
    "Win+L",
    "Win+R",
    "Win+D",
    "Ctrl+Shift+Esc",
];

fn modifier_canonical(token: &str) -> Option<&'static str> {
    match token.trim().to_lowercase().as_str() {
        "ctrl" | "control" => Some("Ctrl"),
        "alt" | "option" => Some("Alt"),
        "shift" => Some("Shift"),
        "win" | "super" | "meta" | "cmd" | "command" => Some("Win"),
        _ => None,
    }
}

fn key_canonical(token: &str) -> Option<String> {
    let t = token.trim();
    if t.is_empty() {
        return None;
    }
    let upper = t.to_uppercase();
    if upper.len() == 1 && upper.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Some(upper);
    }
    // F1..F24
    if let Some(num) = upper.strip_prefix('F') {
        if let Ok(n) = num.parse::<u8>() {
            if (1..=24).contains(&n) && num == n.to_string() {
                return Some(format!("F{n}"));
            }
        }
    }
    let named = match upper.as_str() {
        "SPACE" => "Space",
        "TAB" => "Tab",
        "ENTER" | "RETURN" => "Enter",
        "ESC" | "ESCAPE" => "Esc",
        "BACKSPACE" | "BACK" => "Backspace",
        "DELETE" | "DEL" => "Delete",
        "INSERT" | "INS" => "Insert",
        "HOME" => "Home",
        "END" => "End",
        "PAGEUP" | "PGUP" => "PageUp",
        "PAGEDOWN" | "PGDN" => "PageDown",
        "UP" | "ARROWUP" => "Up",
        "DOWN" | "ARROWDOWN" => "Down",
        "LEFT" | "ARROWLEFT" => "Left",
        "RIGHT" | "ARROWRIGHT" => "Right",
        _ => return None,
    };
    Some(named.to_string())
}

/// Normalize and validate a human-readable accelerator such as `Ctrl+Alt+X`.
pub fn normalize_accel(input: &str) -> Result<String, HotkeyError> {
    let tokens: Vec<&str> = input.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if tokens.is_empty() {
        return Err(HotkeyError::Invalid("empty".to_string()));
    }
    let key_token = tokens[tokens.len() - 1];
    let modifier_tokens = &tokens[..tokens.len() - 1];
    let mut mods = Vec::new();
    let mut seen = HashSet::new();
    for token in modifier_tokens {
        let Some(canon) = modifier_canonical(token) else {
            return Err(HotkeyError::Invalid(format!("未知修饰键 {token}")));
        };
        if !seen.insert(canon) {
            return Err(HotkeyError::Invalid(format!("修饰键重复 {canon}")));
        }
        mods.push(canon);
    }
    if mods.is_empty() {
        return Err(HotkeyError::MissingModifier);
    }
    let Some(key) = key_canonical(key_token) else {
        return Err(HotkeyError::Invalid(format!("未知按键 {key_token}")));
    };
    mods.sort_by_key(|m| match *m {
        "Ctrl" => 0,
        "Alt" => 1,
        "Shift" => 2,
        "Win" => 3,
        _ => 4,
    });
    let normalized = format!("{}+{}", mods.join("+"), key);
    if RESERVED.iter().any(|r| r.eq_ignore_ascii_case(&normalized)) {
        return Err(HotkeyError::Reserved(normalized));
    }
    Ok(normalized)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PersistedHotkeys {
    version: u32,
    bindings: HashMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct HotkeyRegistry {
    bindings: HashMap<HotkeyAction, String>,
    path: Option<PathBuf>,
}

impl HotkeyRegistry {
    pub fn defaults(path: Option<PathBuf>) -> Self {
        let mut bindings = HashMap::new();
        for action in HotkeyAction::ALL {
            bindings.insert(action, action.default_accel().to_string());
        }
        Self { bindings, path }
    }

    /// Load persisted bindings; invalid or conflicting entries fall back to
    /// defaults and are returned as warnings (startup never aborts on them).
    pub fn load(path: Option<PathBuf>) -> (Self, Vec<String>) {
        let mut registry = Self::defaults(path.clone());
        let mut warnings = Vec::new();
        let Some(path) = path else {
            return (registry, warnings);
        };
        let raw = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (registry, warnings),
            Err(err) => {
                warnings.push(format!("读取热键配置失败，使用默认值：{err}"));
                return (registry, warnings);
            }
        };
        let parsed: PersistedHotkeys = match serde_json::from_str(&raw) {
            Ok(value) => value,
            Err(err) => {
                warnings.push(format!("热键配置 JSON 无效，使用默认值：{err}"));
                return (registry, warnings);
            }
        };
        let mut used: HashMap<String, HotkeyAction> = HashMap::new();
        for action in HotkeyAction::ALL {
            let Some(requested) = parsed.bindings.get(action.as_str()) else {
                // Keep default; register it as used.
                used.insert(action.default_accel().to_string(), action);
                continue;
            };
            let mut warned_for_action = false;
            match normalize_accel(requested) {
                Ok(accel) => {
                    if let Some(other) = used.get(&accel) {
                        warnings.push(format!(
                            "{} 与 {} 热键重复（{}），已恢复默认",
                            action.as_str(),
                            other.as_str(),
                            accel
                        ));
                        warned_for_action = true;
                    } else {
                        registry.bindings.insert(action, accel.clone());
                        used.insert(accel, action);
                        continue;
                    }
                }
                Err(err) => {
                    warnings.push(format!(
                        "{} 的热键「{}」无效（{err}），已恢复默认",
                        action.as_str(),
                        requested
                    ));
                    warned_for_action = true;
                }
            }
            let default = action.default_accel().to_string();
            if let Some(other) = used.get(&default) {
                if !warned_for_action {
                    warnings.push(format!(
                        "{} 的默认热键 {} 与 {} 冲突，启动时将尝试注册并标记错误",
                        action.as_str(),
                        default,
                        other.as_str()
                    ));
                }
            } else {
                used.insert(default.clone(), action);
            }
            registry.bindings.insert(action, default);
        }
        (registry, warnings)
    }

    pub fn get(&self, action: HotkeyAction) -> &str {
        self.bindings
            .get(&action)
            .map(String::as_str)
            .unwrap_or(action.default_accel())
    }

    pub fn bindings(&self) -> HashMap<HotkeyAction, String> {
        self.bindings.clone()
    }

    /// Validate a prospective change without mutating state.
    pub fn check_change(&self, action: HotkeyAction, accel: &str) -> Result<String, HotkeyError> {
        let normalized = normalize_accel(accel)?;
        for other in HotkeyAction::ALL {
            if other == action {
                continue;
            }
            if self.get(other) == normalized {
                return Err(HotkeyError::Conflict(other.label_zh().to_string()));
            }
        }
        Ok(normalized)
    }

    fn persist_map(&self, map: &HashMap<HotkeyAction, String>) -> Result<(), HotkeyError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| HotkeyError::Persist(e.to_string()))?;
            }
        }
        let persisted = PersistedHotkeys {
            version: 1,
            bindings: map
                .iter()
                .map(|(action, accel)| (action.as_str().to_string(), accel.clone()))
                .collect(),
        };
        let body = serde_json::to_string_pretty(&persisted)
            .map_err(|e| HotkeyError::Persist(e.to_string()))?;
        fs::write(path, body).map_err(|e| HotkeyError::Persist(e.to_string()))
    }

    fn commit_map(&mut self, next: HashMap<HotkeyAction, String>) -> Result<(), HotkeyError> {
        let previous = self.bindings.clone();
        self.bindings = next;
        if let Err(err) = self.persist_map(&self.bindings) {
            self.bindings = previous;
            return Err(err);
        }
        Ok(())
    }

    /// Apply a validated binding change (registration is done by the caller
    /// first; this only updates memory and persists, reverting on I/O error).
    pub fn apply(&mut self, action: HotkeyAction, normalized: &str) -> Result<(), HotkeyError> {
        let mut next = self.bindings.clone();
        next.insert(action, normalized.to_string());
        self.commit_map(next)
    }

    /// Convenience: validate + apply.
    pub fn set(&mut self, action: HotkeyAction, accel: &str) -> Result<String, HotkeyError> {
        let normalized = self.check_change(action, accel)?;
        self.apply(action, &normalized)?;
        Ok(normalized)
    }

    /// Build the bindings map a reset would produce, validating conflicts
    /// against non-target custom bindings without mutating state.
    pub fn reset_plan(
        &self,
        action: Option<HotkeyAction>,
    ) -> Result<HashMap<HotkeyAction, String>, HotkeyError> {
        let mut next = self.bindings.clone();
        let targets: Vec<HotkeyAction> = match action {
            Some(a) => vec![a],
            None => HotkeyAction::ALL.to_vec(),
        };
        for target in targets {
            let default = target.default_accel().to_string();
            for other in HotkeyAction::ALL {
                if other == target {
                    continue;
                }
                let other_is_target = action.is_none() || action == Some(other);
                if !other_is_target
                    && next.get(&other).map(String::as_str) == Some(default.as_str())
                {
                    return Err(HotkeyError::Conflict(other.label_zh().to_string()));
                }
            }
            next.insert(target, default);
        }
        Ok(next)
    }

    /// Commit a complete bindings map (already validated) and persist it.
    pub fn apply_bindings(
        &mut self,
        next: HashMap<HotkeyAction, String>,
    ) -> Result<(), HotkeyError> {
        self.commit_map(next)
    }

    /// Reset one action or all actions to defaults.
    pub fn reset(&mut self, action: Option<HotkeyAction>) -> Result<(), HotkeyError> {
        let next = self.reset_plan(action)?;
        self.commit_map(next)
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_path(name: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "dounai-hotkey-test-{}-{}-{}",
            std::process::id(),
            name,
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("hotkeys.json")
    }

    #[test]
    fn defaults_match_decision_report() {
        let reg = HotkeyRegistry::defaults(None);
        assert_eq!(reg.get(HotkeyAction::ToggleWindow), "Ctrl+Alt+D");
        assert_eq!(reg.get(HotkeyAction::ToggleDnd), "Ctrl+Alt+Q");
        assert_eq!(reg.get(HotkeyAction::AbortTask), "Ctrl+Alt+X");
        assert_eq!(reg.get(HotkeyAction::VoiceInput), "Ctrl+Alt+V");
    }

    #[test]
    fn normalize_aliases_and_modifier_order() {
        assert_eq!(normalize_accel("alt+control+x").unwrap(), "Ctrl+Alt+X");
        assert_eq!(normalize_accel("Shift+Ctrl+V").unwrap(), "Ctrl+Shift+V");
        assert_eq!(normalize_accel("Ctrl+Alt+1").unwrap(), "Ctrl+Alt+1");
        assert_eq!(normalize_accel("Ctrl+Alt+S").unwrap(), "Ctrl+Alt+S");
        assert_eq!(normalize_accel("Ctrl+Alt+Space").unwrap(), "Ctrl+Alt+Space");
        assert_eq!(normalize_accel("Ctrl+Alt+F5").unwrap(), "Ctrl+Alt+F5");
    }

    #[test]
    fn validation_rejects_missing_modifier_reserved_and_bad_key() {
        assert_eq!(normalize_accel("X"), Err(HotkeyError::MissingModifier));
        assert_eq!(
            normalize_accel("Ctrl+Alt+Delete"),
            Err(HotkeyError::Reserved("Ctrl+Alt+Delete".to_string()))
        );
        match normalize_accel("Alt+Tab") {
            Err(HotkeyError::Reserved(a)) => assert_eq!(a, "Alt+Tab"),
            other => panic!("expected reserved, got {other:?}"),
        }
        assert!(matches!(normalize_accel("Ctrl+Alt+Foo"), Err(HotkeyError::Invalid(_))));
        assert!(matches!(normalize_accel("Ctrl+Ctrl+X"), Err(HotkeyError::Invalid(_))));
        assert!(matches!(normalize_accel(""), Err(HotkeyError::Invalid(_))));
    }

    #[test]
    fn conflict_with_another_action_is_rejected() {
        let mut reg = HotkeyRegistry::defaults(None);
        let err = reg.set(HotkeyAction::ToggleDnd, "Ctrl+Alt+D").unwrap_err();
        assert_eq!(err, HotkeyError::Conflict("唤起 / 收起悬浮窗".to_string()));
        // Nothing changed.
        assert_eq!(reg.get(HotkeyAction::ToggleDnd), "Ctrl+Alt+Q");
    }

    #[test]
    fn set_persists_and_reload_keeps_bindings() {
        let path = temp_path("persist");
        let (mut reg, warnings) = HotkeyRegistry::load(Some(path.clone()));
        assert!(warnings.is_empty());
        let normalized = reg.set(HotkeyAction::AbortTask, "Ctrl+Shift+F12").unwrap();
        assert_eq!(normalized, "Ctrl+Shift+F12");
        assert!(path.is_file());

        let (reloaded, warnings) = HotkeyRegistry::load(Some(path.clone()));
        assert!(warnings.is_empty());
        assert_eq!(reloaded.get(HotkeyAction::AbortTask), "Ctrl+Shift+F12");
        assert_eq!(reloaded.get(HotkeyAction::ToggleWindow), "Ctrl+Alt+D");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn reset_single_and_all_restore_defaults() {
        let path = temp_path("reset");
        let (mut reg, _) = HotkeyRegistry::load(Some(path.clone()));
        reg.set(HotkeyAction::AbortTask, "Ctrl+Shift+F9").unwrap();
        reg.set(HotkeyAction::VoiceInput, "Ctrl+Shift+F10").unwrap();
        reg.reset(Some(HotkeyAction::AbortTask)).unwrap();
        assert_eq!(reg.get(HotkeyAction::AbortTask), "Ctrl+Alt+X");
        assert_eq!(reg.get(HotkeyAction::VoiceInput), "Ctrl+Shift+F10");
        reg.reset(None).unwrap();
        assert_eq!(reg.get(HotkeyAction::VoiceInput), "Ctrl+Alt+V");

        let (reloaded, _) = HotkeyRegistry::load(Some(path.clone()));
        assert_eq!(reloaded.get(HotkeyAction::AbortTask), "Ctrl+Alt+X");
        assert_eq!(reloaded.get(HotkeyAction::VoiceInput), "Ctrl+Alt+V");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn load_invalid_or_duplicate_falls_back_with_warning() {
        let path = temp_path("invalid");
        fs::write(
            &path,
            r#"{"version":1,"bindings":{"toggle_window":"Ctrl+Alt+Q","toggle_dnd":"Ctrl+Alt+Q","abort_task":"NoMod","voice_input":"Ctrl+Alt+V"}}"#,
        )
        .unwrap();
        let (reg, warnings) = HotkeyRegistry::load(Some(path.clone()));
        assert_eq!(reg.get(HotkeyAction::ToggleWindow), "Ctrl+Alt+Q");
        assert_eq!(reg.get(HotkeyAction::ToggleDnd), "Ctrl+Alt+Q"); // default, warning emitted
        assert_eq!(reg.get(HotkeyAction::AbortTask), "Ctrl+Alt+X");
        assert_eq!(warnings.len(), 2);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn persist_failure_rolls_back_memory() {
        // Make the path point at a directory so fs::write fails.
        let dir = temp_path("fail");
        fs::create_dir_all(&dir).unwrap();
        let (mut reg, _) = HotkeyRegistry::load(Some(dir.clone()));
        let err = reg.set(HotkeyAction::AbortTask, "Ctrl+Shift+F8").unwrap_err();
        assert!(matches!(err, HotkeyError::Persist(_)));
        assert_eq!(reg.get(HotkeyAction::AbortTask), "Ctrl+Alt+X");
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }
}
