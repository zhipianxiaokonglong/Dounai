//! Computer-control supervisor (T1, Rust side).
//!
//! Lives in the Rust main process so safety decisions, emergency stop, audit
//! and hotkeys survive WebView throttling or loss. Policy classification is
//! done here (never trusted from the model); the WebView only presents cards
//! and forwards the user's choice.

pub mod audit;
pub mod emergency;
pub mod hotkeys;
pub mod policy;
pub mod watchdog;
pub mod win;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use audit::{args_digest, safe_target, ApprovalAudit, AuditEntry, AuditLogger};
use emergency::{EmergencyConfig, EmergencyWatcher};
use hotkeys::{HotkeyAction, HotkeyRegistry};
use policy::{
    classify, decide, record_choice, validate_choice, ApprovalCache, ApprovalDecisionInput,
    Classification, PolicyContext, PolicyMode, RiskCategory, RiskLevel, Verdict, ALL_TOOLS,
};
use watchdog::{Watchdog, WatchdogConfig};

pub const DEFAULT_DEXKIT_URL: &str = "http://127.0.0.1:8104";
const APPROVAL_TIMEOUT_MS: u64 = 120_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortReason {
    Hotkey,
    MouseAway,
    UserTakeover,
    WatchdogStepTimeout,
    WatchdogTotalTimeout,
    WatchdogHeartbeat,
    WatchdogMaxSteps,
    TokenBudget,
    UserCancel,
    ApprovalTimeout,
}

impl AbortReason {
    pub fn as_str(self) -> &'static str {
        match self {
            AbortReason::Hotkey => "hotkey",
            AbortReason::MouseAway => "mouse_away",
            AbortReason::UserTakeover => "user_takeover",
            AbortReason::WatchdogStepTimeout => "watchdog_step_timeout",
            AbortReason::WatchdogTotalTimeout => "watchdog_total_timeout",
            AbortReason::WatchdogHeartbeat => "watchdog_heartbeat",
            AbortReason::WatchdogMaxSteps => "watchdog_max_steps",
            AbortReason::TokenBudget => "token_budget",
            AbortReason::UserCancel => "user_cancel",
            AbortReason::ApprovalTimeout => "approval_timeout",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            AbortReason::Hotkey => "已按急停热键中止任务",
            AbortReason::MouseAway => "检测到鼠标拉远，已中止任务",
            AbortReason::UserTakeover => "检测到你接手操作，已暂停让出",
            AbortReason::WatchdogStepTimeout => "单步超时，已中止任务",
            AbortReason::WatchdogTotalTimeout => "任务总时长超限，已中止任务",
            AbortReason::WatchdogHeartbeat => "界面失联，已中止任务",
            AbortReason::WatchdogMaxSteps => "步数超限，已中止任务",
            AbortReason::TokenBudget => "单步预算超限，已中止任务",
            AbortReason::UserCancel => "任务已中止",
            AbortReason::ApprovalTimeout => "等待确认超时，已取消",
        }
    }
}

/// Read-only mode blocks every control tool; observation and stop remain.
pub fn readonly_blocks(readonly: bool, tool: &str) -> bool {
    readonly && !matches!(tool, "screen.look" | "task.stop")
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_epoch_secs() -> u64 {
    now_epoch_ms() / 1000
}

fn empty_object() -> Value {
    json!({})
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestPayload {
    #[serde(default)]
    pub task_id: String,
    pub tool: String,
    /// "tool_scope" (default) | "screen_share" | "start_task"
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default = "empty_object")]
    pub arguments: Value,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub context: Option<PolicyContext>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub model_reported_risk: Option<String>,
    #[serde(default)]
    pub step_tokens: Option<u32>,
    /// When true the WebView card is preferred even if a native dialog is
    /// available (T2 in-page cards use this); when false the visible WebView
    /// still receives the event, and a native MessageBox is only used when
    /// the main window is hidden/unavailable.
    #[serde(default)]
    pub prefer_webview: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCard {
    pub id: String,
    pub task_id: String,
    pub kind: String,
    pub tool: String,
    pub risk_level: String,
    pub risk_category: String,
    pub level_label: String,
    pub category_label: String,
    pub title: String,
    pub summary: String,
    pub target: String,
    pub reversible: bool,
    pub buttons: Vec<String>,
    pub requires_risk_ack: bool,
    pub allow_for_task: bool,
    pub remember_app_minutes: u32,
    pub hard_deny: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionOut {
    pub id: Option<String>,
    pub approved: bool,
    pub decision: String,
    pub remember_for_task: bool,
    pub acknowledged_risk: bool,
    pub reason: Option<String>,
    pub risk_level: Option<String>,
    pub risk_category: Option<String>,
    pub blocked: bool,
    pub source: String,
}

impl ApprovalDecisionOut {
    fn from_input(
        id: Option<String>,
        decision: &ApprovalDecisionInput,
        level: Option<&str>,
        category: Option<&str>,
        blocked: bool,
        source: &str,
    ) -> Self {
        let choice = decision.choice();
        let decision_str = match choice {
            policy::ApprovalChoice::Deny => "deny",
            policy::ApprovalChoice::Once => "once",
            policy::ApprovalChoice::AllowForTask => "allow_for_task",
        };
        Self {
            id,
            approved: !matches!(choice, policy::ApprovalChoice::Deny),
            decision: decision_str.to_string(),
            remember_for_task: matches!(choice, policy::ApprovalChoice::AllowForTask),
            acknowledged_risk: decision.acknowledged_risk.unwrap_or(false),
            reason: decision.reason.clone(),
            risk_level: level.map(str::to_string),
            risk_category: category.map(str::to_string),
            blocked,
            source: source.to_string(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerStatus {
    pub enabled: bool,
    pub mode: String,
    pub dexkit_url: String,
    pub running: bool,
    pub task_id: Option<String>,
    pub readonly: bool,
    pub audit_warning: Option<String>,
    pub policy_mode: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyItem {
    pub action: String,
    pub label: String,
    pub accel: String,
    pub default_accel: String,
    pub error: Option<String>,
}

struct PendingApproval {
    task_id: String,
    tool: String,
    arguments: Value,
    password_like: bool,
    classification: Option<Classification>,
    context: PolicyContext,
    card: ApprovalCard,
    sender: Sender<ApprovalDecisionOut>,
}

struct TaskRuntime {
    task_id: Option<String>,
    goal: String,
    running: bool,
}

struct Inner {
    mode: PolicyMode,
    readonly: bool,
    dexkit_url: String,
    cache: ApprovalCache,
    pending: HashMap<String, PendingApproval>,
    next_id: u64,
    task: TaskRuntime,
    watcher: EmergencyWatcher,
    watchdog: Watchdog,
    hotkeys: HotkeyRegistry,
    hotkey_errors: HashMap<HotkeyAction, String>,
    hotkey_warnings: Vec<String>,
    audit: AuditLogger,
    audit_warning: Option<String>,
    watchdog_config: WatchdogConfig,
    emergency_config: EmergencyConfig,
    /// Non-zero while the WebView is running an automation tool call (DexKit).
    /// The automation's own mouse/keyboard input must not look like a human
    /// takeover or a mouse-away.
    automation_depth: u32,
}

#[derive(Clone)]
pub struct Supervisor {
    inner: Arc<Mutex<Inner>>,
}

impl Supervisor {
    pub fn new(data_dir: PathBuf) -> Self {
        let hotkey_path = data_dir.join("hotkeys.json");
        let (hotkeys, hotkey_warnings) = HotkeyRegistry::load(Some(hotkey_path));
        let audit = AuditLogger::new(data_dir.join("audit"));
        let emergency_config = EmergencyConfig::default();
        let watchdog_config = WatchdogConfig::default();
        let inner = Inner {
            mode: PolicyMode::default(),
            readonly: false,
            dexkit_url: DEFAULT_DEXKIT_URL.to_string(),
            cache: ApprovalCache::default(),
            pending: HashMap::new(),
            next_id: 1,
            task: TaskRuntime {
                task_id: None,
                goal: String::new(),
                running: false,
            },
            watcher: EmergencyWatcher::new(emergency_config),
            watchdog: Watchdog::new(watchdog_config),
            hotkeys,
            hotkey_errors: HashMap::new(),
            hotkey_warnings,
            audit,
            audit_warning: None,
            watchdog_config,
            emergency_config,
            automation_depth: 0,
        };
        Self {
            inner: Arc::new(Mutex::new(inner)),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_card_id(inner: &mut Inner) -> String {
        let id = inner.next_id;
        inner.next_id = inner.next_id.saturating_add(1);
        format!("approval-{id}")
    }

    fn append_audit(inner: &mut Inner, entry: AuditEntry) {
        if let Err(err) = inner.audit.append(&entry) {
            inner.audit_warning = Some(format!("审计写入失败（任务继续）：{err}"));
        }
    }

    pub fn status(&self) -> ComputerStatus {
        let inner = self.lock();
        ComputerStatus {
            enabled: true,
            mode: inner.mode.as_str().to_string(),
            dexkit_url: inner.dexkit_url.clone(),
            running: inner.task.running,
            task_id: inner.task.task_id.clone(),
            readonly: inner.readonly,
            audit_warning: inner.audit_warning.clone(),
            policy_mode: inner.mode.as_str().to_string(),
        }
    }

    pub fn hotkey_warnings(&self) -> Vec<String> {
        self.lock().hotkey_warnings.clone()
    }

    pub fn hotkey_items(&self) -> Vec<HotkeyItem> {
        let inner = self.lock();
        HotkeyAction::ALL
            .iter()
            .map(|action| HotkeyItem {
                action: action.as_str().to_string(),
                label: action.label_zh().to_string(),
                accel: inner.hotkeys.get(*action).to_string(),
                default_accel: action.default_accel().to_string(),
                error: inner.hotkey_errors.get(action).cloned(),
            })
            .collect()
    }

    pub fn set_hotkey_error(&self, action: HotkeyAction, error: String) {
        self.lock().hotkey_errors.insert(action, error);
    }

    pub fn clear_hotkey_error(&self, action: HotkeyAction) {
        self.lock().hotkey_errors.remove(&action);
    }

    pub fn hotkey_snapshot(&self) -> Vec<(HotkeyAction, String)> {
        let inner = self.lock();
        HotkeyAction::ALL
            .iter()
            .map(|a| (*a, inner.hotkeys.get(*a).to_string()))
            .collect()
    }

    pub fn set_mode(&self, mode: &str) -> Result<String, String> {
        let parsed = PolicyMode::parse(mode).ok_or_else(|| format!("未知策略档位：{mode}"))?;
        self.lock().mode = parsed;
        Ok(parsed.as_str().to_string())
    }

    pub fn set_readonly(&self, enabled: bool) -> bool {
        self.lock().readonly = enabled;
        enabled
    }

    pub fn set_dexkit_url(&self, url: &str) -> Result<String, String> {
        let trimmed = url.trim().trim_end_matches('/').to_string();
        if !(trimmed.starts_with("http://127.0.0.1:") || trimmed.starts_with("http://localhost:"))
        {
            return Err("DexKit 地址必须是本机回环地址（http://127.0.0.1:<端口>）".to_string());
        }
        self.lock().dexkit_url = trimmed.clone();
        Ok(trimmed)
    }

    pub fn set_cursor_threshold(&self, px: i32) -> i32 {
        let mut inner = self.lock();
        inner.watcher.set_cursor_threshold(px);
        inner.emergency_config.cursor_distance_px = px.max(0);
        px.max(0)
    }

    /// Normal task completion from the WebView: stop watchdog/monitors and
    /// record a `task.end` audit entry. No-op when no task is running.
    pub fn finish_task(&self) {
        let mut inner = self.lock();
        let was_running = inner.task.running;
        let task_id = inner.task.task_id.clone().unwrap_or_default();
        inner.task.running = false;
        inner.automation_depth = 0;
        inner.watcher.stop_task();
        inner.watchdog.stop();
        inner.cache.clear_task(&task_id);
        if was_running {
            let now = now_epoch_secs();
            let _ = inner.audit.rotate(now);
            Self::append_audit(
                &mut inner,
                AuditEntry::new(
                    now,
                    &task_id,
                    "task.end",
                    "",
                    "",
                    "L0",
                    "privacy_screen",
                    "completed",
                    false,
                    ApprovalAudit {
                        decision: "done".to_string(),
                        scope: "task".to_string(),
                        source: "orchestrator".to_string(),
                    },
                ),
            );
        }
    }

    /// WebView is about to run an automation tool call (DexKit). While any
    /// call is in flight the mouse/keyboard watchers are paused and rebased
    /// because the automation itself moves the pointer and injects input.
    pub fn automation_begin(&self) {
        let mut inner = self.lock();
        if inner.task.running {
            inner.automation_depth = inner.automation_depth.saturating_add(1);
            if let Some(sample) = win::sample_now() {
                inner.watcher.rebase(sample);
            }
        }
    }

    pub fn automation_end(&self) {
        let mut inner = self.lock();
        inner.automation_depth = inner.automation_depth.saturating_sub(1);
        if inner.automation_depth == 0 {
            if let Some(sample) = win::sample_now() {
                inner.watcher.rebase(sample);
            }
        }
    }

    pub fn heartbeat(&self, task_id: &str) {
        let mut inner = self.lock();
        if inner.task.task_id.as_deref() == Some(task_id) {
            inner.watchdog.heartbeat(win::tick_count_ms());
        }
    }

    pub fn step_done(&self, task_id: &str) {
        let mut inner = self.lock();
        if inner.task.task_id.as_deref() == Some(task_id) {
            inner.watchdog.end_step();
        }
    }

    /// Start a task only after the user clicked "我已在电脑前，开始任务".
    pub fn start_task(&self, goal: &str, confirmed: bool) -> Result<ComputerStatus, String> {
        if goal.trim().is_empty() {
            return Err("任务目标为空".to_string());
        }
        if !confirmed {
            return Err("需要用户确认「我在电脑前，开始任务」后才能启动".to_string());
        }
        let now_tick = win::tick_count_ms();
        let initial = win::sample_now();
        let mut inner = self.lock();
        inner.task = TaskRuntime {
            task_id: None,
            goal: goal.to_string(),
            running: false,
        };
        // Carry a task id from the card flow if present.
        let task_id = format!(
            "task-{}-{}",
            now_epoch_secs(),
            inner.next_id.saturating_add(1)
        );
        inner.next_id = inner.next_id.saturating_add(1);
        inner.task.task_id = Some(task_id.clone());
        inner.task.running = true;
        inner.automation_depth = 0;
        inner.cache.clear_task(&task_id);
        inner.watchdog.start(&task_id, now_tick);
        if let Some(sample) = initial {
            inner.watcher.start_task(sample);
        } else {
            inner.watcher.stop_task();
        }
        let _ = inner.audit.rotate(now_epoch_secs());
        Self::append_audit(
            &mut inner,
            AuditEntry::new(
                now_epoch_secs(),
                &task_id,
                "task.start",
                "",
                &goal.chars().take(120).collect::<String>(),
                "L0",
                "privacy_screen",
                "started",
                false,
                ApprovalAudit {
                    decision: "once".to_string(),
                    scope: "start".to_string(),
                    source: "user_presence".to_string(),
                },
            ),
        );
        Ok(ComputerStatus {
            enabled: true,
            mode: inner.mode.as_str().to_string(),
            dexkit_url: inner.dexkit_url.clone(),
            running: true,
            task_id: Some(task_id),
            readonly: inner.readonly,
            audit_warning: inner.audit_warning.clone(),
            policy_mode: inner.mode.as_str().to_string(),
        })
    }

    fn current_task_running(&self) -> Option<(String, String)> {
        let inner = self.lock();
        if inner.task.running {
            Some((
                inner.task.task_id.clone().unwrap_or_default(),
                inner.dexkit_url.clone(),
            ))
        } else {
            None
        }
    }

    /// Abort current task: release keys, cancel DexKit, audit, emit state.
    pub fn abort<R: Runtime>(&self, app: &AppHandle<R>, reason: AbortReason, source: &str) {
        let (task_id, dexkit_url, should_cancel) = {
            let mut inner = self.lock();
            let task_id = inner.task.task_id.clone();
            let was_running = inner.task.running;
            let url = inner.dexkit_url.clone();
            inner.task.running = false;
            inner.automation_depth = 0;
            inner.watcher.stop_task();
            inner.watchdog.stop();
            if let Some(tid) = task_id.as_deref() {
                inner.cache.clear_task(tid);
            }
            // Deny any pending approval cards so their waiters return.
            let pending: Vec<String> = inner.pending.keys().cloned().collect();
            for id in pending {
                if let Some(p) = inner.pending.remove(&id) {
                    let out = ApprovalDecisionOut {
                        id: Some(id.clone()),
                        approved: false,
                        decision: "deny".to_string(),
                        remember_for_task: false,
                        acknowledged_risk: false,
                        reason: Some(format!("aborted:{}", reason.as_str())),
                        risk_level: p
                            .classification
                            .as_ref()
                            .map(|c| c.level.as_str().to_string()),
                        risk_category: p
                            .classification
                            .as_ref()
                            .map(|c| c.category.as_str().to_string()),
                        blocked: true,
                        source: source.to_string(),
                    };
                    let _ = p.sender.send(out);
                }
            }
            if let Some(tid) = task_id.as_deref() {
                Self::append_audit(
                    &mut inner,
                    AuditEntry::new(
                        now_epoch_secs(),
                        tid,
                        "system.abort",
                        "",
                        reason.as_str(),
                        "L0",
                        "privacy_screen",
                        "aborted",
                        false,
                        ApprovalAudit {
                            decision: "aborted".to_string(),
                            scope: "task".to_string(),
                            source: source.to_string(),
                        },
                    ),
                );
            }
            (task_id, url, was_running)
        };

        win::release_all_inputs();
        let _ = app.emit(
            "dounai://computer-aborted",
            json!({
                "taskId": task_id,
                "reason": reason.as_str(),
                "message": reason.label_zh(),
                "source": source,
            }),
        );
        let _ = app.emit(
            "dounai://computer-state",
            json!({ "state": "default", "taskId": null, "reason": reason.as_str() }),
        );

        if should_cancel {
            tauri::async_runtime::spawn(async move {
                let url = format!("{}/v1/tasks/cancel", dexkit_url.trim_end_matches('/'));
                let client = reqwest::Client::new();
                let _ = client
                    .post(url)
                    .json(&json!({"reason": reason.as_str()}))
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await;
            });
        }
    }

    fn audit_decision(
        inner: &mut Inner,
        task_id: &str,
        tool: &str,
        args: &Value,
        target: &str,
        password_like: bool,
        level: &str,
        category: &str,
        result: &str,
        blocked: bool,
        decision: &str,
        scope: &str,
        source: &str,
    ) {
        let digest = args_digest(tool, args, password_like);
        let safe_target = if target.trim().is_empty() {
            safe_target(tool, args)
        } else {
            target.to_string()
        };
        Self::append_audit(
            inner,
            AuditEntry::new(
                now_epoch_secs(),
                task_id,
                tool,
                &digest,
                &safe_target,
                level,
                category,
                result,
                blocked,
                ApprovalAudit {
                    decision: decision.to_string(),
                    scope: scope.to_string(),
                    source: source.to_string(),
                },
            ),
        );
    }

    fn resolve_pending_locked(
        inner: &mut Inner,
        id: &str,
        decision: ApprovalDecisionInput,
    ) -> Result<ApprovalDecisionOut, String> {
        let Some(pending) = inner.pending.get(id) else {
            return Err(format!("审批请求不存在或已处理：{id}"));
        };
        // Validate L3 second confirmation before consuming the pending item.
        let choice = if let Some(classification) = pending.classification.as_ref() {
            match validate_choice(classification, &decision) {
                Ok(choice) => choice,
                Err(err) => return Err(err),
            }
        } else {
            decision.choice()
        };
        // For L3 confirm, missing acknowledgement is not an error path that
        // silently approves: treat as deny/keep pending? Keep pending and ask
        // the UI to check the box.
        if let Some(classification) = pending.classification.as_ref() {
            if classification.confirm_once()
                && decision.choice() == policy::ApprovalChoice::Once
                && !decision.acknowledged_risk.unwrap_or(false)
            {
                return Err("requires_risk_acknowledgement".to_string());
            }
        }
        let pending = inner
            .pending
            .remove(id)
            .ok_or_else(|| format!("审批请求不存在：{id}"))?;
        // The click on the approval card is expected user input, not a
        // takeover. Rebase so it cannot abort the task right after approval.
        if let Some(sample) = win::sample_now() {
            inner.watcher.rebase(sample);
        }
        let now_ms = now_epoch_ms();
        let level_str = pending
            .classification
            .as_ref()
            .map(|c| c.level.as_str().to_string())
            .unwrap_or_else(|| "L1".to_string());
        let category_str = pending
            .classification
            .as_ref()
            .map(|c| c.category.as_str().to_string())
            .unwrap_or_else(|| "privacy_screen".to_string());
        let approved = if let Some(classification) = pending.classification.as_ref() {
            record_choice(
                classification,
                &choice,
                &mut inner.cache,
                &pending.task_id,
                &pending.context,
                now_ms,
            )
        } else {
            !matches!(choice, policy::ApprovalChoice::Deny)
        };
        // L3 confirm with invalid/denied choice cannot be approved.
        let final_approved = if let Some(c) = pending.classification.as_ref() {
            if c.hard_deny() {
                false
            } else if c.confirm_once() {
                matches!(choice, policy::ApprovalChoice::Once)
                    && decision.acknowledged_risk.unwrap_or(false)
            } else {
                approved
            }
        } else {
            approved
        };
        let decision_label = if final_approved {
            match choice {
                policy::ApprovalChoice::AllowForTask => "allow_for_task",
                _ => "once",
            }
        } else {
            "deny"
        };
        let scope = if final_approved {
            match choice {
                policy::ApprovalChoice::AllowForTask => "task",
                _ => "once",
            }
        } else {
            "once"
        };
        let source = "user";
        Self::audit_decision(
            inner,
            &pending.task_id,
            &pending.tool,
            &pending.arguments,
            &pending.card.target,
            pending.password_like,
            &level_str,
            &category_str,
            if final_approved { "approved" } else { "denied" },
            !final_approved,
            decision_label,
            scope,
            source,
        );
        let mut out = ApprovalDecisionOut::from_input(
            Some(id.to_string()),
            &decision,
            Some(&level_str),
            Some(&category_str),
            !final_approved,
            source,
        );
        out.approved = final_approved;
        out.decision = decision_label.to_string();
        out.remember_for_task = final_approved && matches!(choice, policy::ApprovalChoice::AllowForTask);
        let _ = pending.sender.send(out.clone());
        Ok(out)
    }

    pub fn resolve_approval(
        &self,
        id: &str,
        decision: ApprovalDecisionInput,
    ) -> Result<ApprovalDecisionOut, String> {
        let mut inner = self.lock();
        Self::resolve_pending_locked(&mut inner, id, decision)
    }

    fn deny_immediate(
        &self,
        id: Option<String>,
        task_id: &str,
        tool: &str,
        args: &Value,
        target: &str,
        password_like: bool,
        level: &str,
        category: &str,
        reason: &str,
        code: &str,
    ) -> ApprovalDecisionOut {
        let mut inner = self.lock();
        Self::audit_decision(
            &mut inner,
            task_id,
            tool,
            args,
            target,
            password_like,
            level,
            category,
            "blocked",
            true,
            "blocked",
            "hard_deny",
            "policy",
        );
        ApprovalDecisionOut {
            id,
            approved: false,
            decision: "deny".to_string(),
            remember_for_task: false,
            acknowledged_risk: false,
            reason: Some(if code.is_empty() {
                reason.to_string()
            } else {
                format!("{code}: {reason}")
            }),
            risk_level: Some(level.to_string()),
            risk_category: Some(category.to_string()),
            blocked: true,
            source: "policy".to_string(),
        }
    }

    /// Core blocking approval flow used by `computer_request_approval`.
    pub fn request_approval_blocking<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        payload: ApprovalRequestPayload,
    ) -> Result<ApprovalDecisionOut, String> {
        let task_id = if payload.task_id.trim().is_empty() {
            self.lock()
                .task
                .task_id
                .clone()
                .unwrap_or_else(|| "adhoc".to_string())
        } else {
            payload.task_id.clone()
        };
        let tool = payload.tool.trim().to_string();
        let kind = payload.kind.clone().unwrap_or_else(|| "tool_scope".to_string());

        if kind == "start_task" {
            return self.request_simple_card(
                app,
                &task_id,
                "start_task",
                "task.start",
                payload,
                "L1",
                RiskCategory::PrivacyScreen,
                "我已在电脑前，开始任务",
                vec!["deny".to_string(), "once".to_string()],
                false,
                0,
            );
        }
        if kind == "screen_share" {
            return self.request_simple_card(
                app,
                &task_id,
                "screen_share",
                "screen.look",
                payload,
                "L1",
                RiskCategory::PrivacyScreen,
                "允许我读取屏幕来继续吗？",
                vec!["deny".to_string(), "once".to_string()],
                false,
                0,
            );
        }

        if !ALL_TOOLS.contains(&tool.as_str()) {
            let target = payload.target.clone().unwrap_or_default();
            return Ok(self.deny_immediate(
                None,
                &task_id,
                &tool,
                &payload.arguments,
                &target,
                false,
                "L3",
                RiskCategory::DiskSystem.as_str(),
                "未知工具不在语义白名单中",
                "unknown_tool",
            ));
        }

        // Build merged policy context (Rust fills foreground info if absent).
        let mut ctx = payload.context.clone().unwrap_or_default();
        if ctx.active_app.is_none() || ctx.active_title.is_none() {
            let (app_name, title) = win::foreground_info();
            if ctx.active_app.is_none() {
                ctx.active_app = app_name;
            }
            if ctx.active_title.is_none() {
                ctx.active_title = title;
            }
        }
        if ctx.model_reported_risk.is_none() {
            ctx.model_reported_risk = payload.model_reported_risk.clone();
        }

        let classification = classify(&tool, &payload.arguments, &ctx);
        let password_like = ctx.is_password_field
            || (tool == "keyboard.type" && classification.category == RiskCategory::AccountCredentials);

        // Read-only mode blocks every act tool (only observe screen.look / stop).
        {
            let inner = self.lock();
            if readonly_blocks(inner.readonly, &tool) {
                drop(inner);
                return Ok(self.deny_immediate(
                    None,
                    &task_id,
                    &tool,
                    &payload.arguments,
                    &classification.target,
                    password_like,
                    classification.level.as_str(),
                    classification.category.as_str(),
                    "只读模式已开启，动作类工具全部拒绝",
                    "readonly_mode",
                ));
            }
        }

        // Watchdog step accounting for the active task.
        let now_tick = win::tick_count_ms();
        let watchdog_abort = {
            let mut inner = self.lock();
            if inner.task.running && inner.task.task_id.as_deref() == Some(task_id.as_str()) {
                // Do not re-anchor the mouse-away watcher to whatever the cursor
                // happens to be at approval time: a user moving the mouse just
                // before a step would otherwise be adopted as the new anchor and
                // escape detection. The WebView's automation_begin/end calls
                // rebase the watcher around the actual DexKit action instead.
                inner.watchdog.note_step(now_tick, payload.step_tokens.unwrap_or(0))
            } else {
                None
            }
        };
        if let Some(reason) = watchdog_abort {
            self.abort(app, reason, "watchdog");
            return Ok(ApprovalDecisionOut {
                id: None,
                approved: false,
                decision: "deny".to_string(),
                remember_for_task: false,
                acknowledged_risk: false,
                reason: Some(reason.as_str().to_string()),
                risk_level: Some(classification.level.as_str().to_string()),
                risk_category: Some(classification.category.as_str().to_string()),
                blocked: true,
                source: "watchdog".to_string(),
            });
        }

        // Policy decision with mode + cache.
        let verdict = {
            let mut inner = self.lock();
            decide(
                &classification,
                inner.mode,
                &mut inner.cache,
                &task_id,
                &ctx,
                now_epoch_ms(),
            )
        };

        match verdict {
            Verdict::Allow { level, category, reason, target, source } => {
                let mut inner = self.lock();
                let audit_target = if target.trim().is_empty() {
                    classification.target.clone()
                } else {
                    target
                };
                let scope = if source == "remembered" { "app_30m" } else { "policy" };
                Self::audit_decision(
                    &mut inner,
                    &task_id,
                    &tool,
                    &payload.arguments,
                    &audit_target,
                    password_like,
                    level.as_str(),
                    category.as_str(),
                    "allowed",
                    false,
                    "allow",
                    scope,
                    &source,
                );
                Ok(ApprovalDecisionOut {
                    id: None,
                    approved: true,
                    decision: "allow".to_string(),
                    remember_for_task: false,
                    acknowledged_risk: false,
                    reason: Some(reason),
                    risk_level: Some(level.as_str().to_string()),
                    risk_category: Some(category.as_str().to_string()),
                    blocked: false,
                    source,
                })
            }
            Verdict::Deny { level, category, reason, code, target } => Ok(self.deny_immediate(
                None,
                &task_id,
                &tool,
                &payload.arguments,
                &target,
                password_like,
                level.as_str(),
                category.as_str(),
                &reason,
                &code,
            )),
            Verdict::Ask {
                level,
                category,
                l3_confirm,
                target,
                reason,
                buttons,
                remember_app_minutes,
            } => {
                let (id, rx, card) = {
                    let mut inner = self.lock();
                    let id = Self::next_card_id(&mut inner);
                    let card_kind = if l3_confirm {
                        "l3_confirm"
                    } else if level == RiskLevel::L2 {
                        "l2"
                    } else {
                        "l1"
                    };
                    let summary = payload
                        .summary
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| reason.clone());
                    let card_target = payload
                        .target
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(target.clone());
                    let reversible = !matches!(
                        category,
                        RiskCategory::Property
                            | RiskCategory::AccountCredentials
                            | RiskCategory::Communication
                    );
                    let card = ApprovalCard {
                        id: id.clone(),
                        task_id: task_id.clone(),
                        kind: card_kind.to_string(),
                        tool: tool.clone(),
                        risk_level: level.as_str().to_string(),
                        risk_category: category.as_str().to_string(),
                        level_label: level.label_zh().to_string(),
                        category_label: category.label_zh().to_string(),
                        title: format!("{} · {}", level.label_zh(), category.label_zh()),
                        summary,
                        target: card_target,
                        reversible,
                        buttons: buttons.clone(),
                        requires_risk_ack: l3_confirm,
                        allow_for_task: buttons.iter().any(|b| b == "allow_for_task"),
                        remember_app_minutes,
                        hard_deny: false,
                    };
                    let (tx, rx) = mpsc::channel();
                    inner.pending.insert(
                        id.clone(),
                        PendingApproval {
                            task_id: task_id.clone(),
                            tool: tool.clone(),
                            arguments: payload.arguments.clone(),
                            password_like,
                            classification: Some(classification.clone()),
                            context: ctx.clone(),
                            card: card.clone(),
                            sender: tx,
                        },
                    );
                    (id, rx, card)
                };
                // Emit only after releasing the supervisor lock: app.emit can
                // dispatch onto the main thread, which may be waiting for this
                // lock in a synchronous Tauri command (intermittent deadlock).
                let _ = app.emit("dounai://computer-approval-request", &card);
                // For hidden/unavailable WebView, try a native dialog. For
                // visible windows, WebView card is the primary channel.
                let visible = app
                    .get_webview_window("main")
                    .map(|w| w.is_visible().unwrap_or(false))
                    .unwrap_or(false);
                if !visible && !payload.prefer_webview {
                    if let Some(native_decision) = try_native_card(&card) {
                        return self.resolve_approval(&id, native_decision);
                    }
                }
                self.wait_for_decision(&id, rx)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn request_simple_card<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        task_id: &str,
        kind: &str,
        tool: &str,
        payload: ApprovalRequestPayload,
        level: &str,
        category: RiskCategory,
        default_summary: &str,
        buttons: Vec<String>,
        requires_ack: bool,
        remember_minutes: u32,
    ) -> Result<ApprovalDecisionOut, String> {
        let (id, rx, card) = {
            let mut inner = self.lock();
            let id = Self::next_card_id(&mut inner);
            let card = ApprovalCard {
                id: id.clone(),
                task_id: task_id.to_string(),
                kind: kind.to_string(),
                tool: tool.to_string(),
                risk_level: level.to_string(),
                risk_category: category.as_str().to_string(),
                level_label: RiskLevel::L1.label_zh().to_string(),
                category_label: category.label_zh().to_string(),
                title: format!("{} · {}", RiskLevel::L1.label_zh(), category.label_zh()),
                summary: payload
                    .summary
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| default_summary.to_string()),
                target: payload.target.clone().unwrap_or_default(),
                reversible: true,
                buttons: buttons.clone(),
                requires_risk_ack: requires_ack,
                allow_for_task: false,
                remember_app_minutes: remember_minutes,
                hard_deny: false,
            };
            let (tx, rx) = mpsc::channel();
            inner.pending.insert(
                id.clone(),
                PendingApproval {
                    task_id: task_id.to_string(),
                    tool: tool.to_string(),
                    arguments: payload.arguments.clone(),
                    password_like: false,
                    classification: None,
                    context: PolicyContext::default(),
                    card: card.clone(),
                    sender: tx,
                },
            );
            (id, rx, card)
        };
        let _ = app.emit("dounai://computer-approval-request", &card);
        let visible = app
            .get_webview_window("main")
            .map(|w| w.is_visible().unwrap_or(false))
            .unwrap_or(false);
        if !visible && !payload.prefer_webview {
            if let Some(native_decision) = try_native_card(&card) {
                return self.resolve_approval(&id, native_decision);
            }
        }
        self.wait_for_decision(&id, rx)
    }

    fn wait_for_decision(
        &self,
        id: &str,
        rx: mpsc::Receiver<ApprovalDecisionOut>,
    ) -> Result<ApprovalDecisionOut, String> {
        match rx.recv_timeout(Duration::from_millis(APPROVAL_TIMEOUT_MS)) {
            Ok(out) => Ok(out),
            Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                let mut inner = self.lock();
                if let Some(pending) = inner.pending.remove(id) {
                    if let Some(sample) = win::sample_now() {
                        inner.watcher.rebase(sample);
                    }
                    let level = pending
                        .classification
                        .as_ref()
                        .map(|c| c.level.as_str().to_string())
                        .unwrap_or_else(|| "L1".to_string());
                    let category = pending
                        .classification
                        .as_ref()
                        .map(|c| c.category.as_str().to_string())
                        .unwrap_or_else(|| "privacy_screen".to_string());
                    Self::audit_decision(
                        &mut inner,
                        &pending.task_id,
                        &pending.tool,
                        &pending.arguments,
                        &pending.card.target,
                        pending.password_like,
                        &level,
                        &category,
                        "timeout",
                        true,
                        "deny",
                        "once",
                        "timeout",
                    );
                    Ok(ApprovalDecisionOut {
                        id: Some(id.to_string()),
                        approved: false,
                        decision: "deny".to_string(),
                        remember_for_task: false,
                        acknowledged_risk: false,
                        reason: Some("approval_timeout".to_string()),
                        risk_level: Some(level),
                        risk_category: Some(category),
                        blocked: true,
                        source: "timeout".to_string(),
                    })
                } else {
                    Err("approval_timeout".to_string())
                }
            }
        }
    }
}

/// Native fallback card shown only when the WebView card cannot be seen.
/// Uses a Windows MessageBox; `None` on non-Windows or unsupported cards.
#[cfg(target_os = "windows")]
fn try_native_card(card: &ApprovalCard) -> Option<ApprovalDecisionInput> {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: isize,
            text: *const u16,
            caption: *const u16,
            flags: u32,
        ) -> i32;
    }
    // L3 second confirmation needs a real checkbox -> WebView card only.
    if card.kind == "l3_confirm" || card.hard_deny {
        return None;
    }
    let to_wide = |s: &str| -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    };
    let body = format!(
        "{} · {}\n\n动作：{}\n工具：{}\n目标：{}\n可撤销：{}\n\n{}",
        card.level_label,
        card.category_label,
        card.summary,
        card.tool,
        if card.target.is_empty() { "（当前窗口）" } else { &card.target },
        if card.reversible { "是" } else { "否" },
        if card.kind == "start_task" {
            "点击「确定」= 我在电脑前，开始任务；点击「取消」= 暂不开始"
        } else if card.kind == "screen_share" {
            "点击「确定」= 仅此一次；点击「取消」= 拒绝"
        } else if card.allow_for_task {
            "点击「是」= 仅此一次；点击「否」= 拒绝"
        } else {
            "点击「确定」= 仅此一次；点击「取消」= 拒绝"
        }
    );
    let title = to_wide("Dounai 操作确认");
    let text = to_wide(&body);
    let flags: u32 = if card.kind == "l2" {
        0x0000_0004 | 0x0000_0020 // MB_YESNO | MB_ICONQUESTION
    } else {
        0x0000_0001 | 0x0000_0040 // MB_OKCANCEL | MB_ICONINFORMATION
    };
    let ret = unsafe { MessageBoxW(0, text.as_ptr(), title.as_ptr(), flags) };
    // IDYES=6, IDNO=7, IDOK=1, IDCANCEL=2
    let approved = if card.kind == "l2" {
        ret == 6
    } else {
        ret == 1
    };
    Some(if approved {
        ApprovalDecisionInput {
            approved: true,
            decision: Some("once".to_string()),
            remember_for_task: None,
            acknowledged_risk: None,
            reason: None,
        }
    } else {
        ApprovalDecisionInput::deny("denied_in_native_dialog")
    })
}

#[cfg(not(target_os = "windows"))]
fn try_native_card(_card: &ApprovalCard) -> Option<ApprovalDecisionInput> {
    None
}

/* ------------------------------------------------------------------ */
/* Tauri commands                                                     */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub fn computer_status(state: State<'_, Supervisor>) -> ComputerStatus {
    state.status()
}

#[tauri::command(async)]
pub async fn computer_request_approval<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Supervisor>,
    request: ApprovalRequestPayload,
) -> Result<ApprovalDecisionOut, String> {
    let supervisor = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        supervisor.request_approval_blocking(&app, request)
    })
    .await
    .map_err(|e| format!("approval task failed: {e}"))?
}

#[tauri::command]
pub fn computer_resolve_approval(
    state: State<'_, Supervisor>,
    id: String,
    decision: ApprovalDecisionInput,
) -> Result<ApprovalDecisionOut, String> {
    state.resolve_approval(&id, decision)
}

#[tauri::command]
pub fn computer_start_task<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Supervisor>,
    goal: String,
    confirmed: bool,
) -> Result<ComputerStatus, String> {
    let status = state.start_task(&goal, confirmed)?;
    let _ = app.emit(
        "dounai://computer-state",
        json!({
            "state": "working",
            "taskId": status.task_id,
            "goal": goal,
        }),
    );
    Ok(status)
}

#[tauri::command]
pub fn computer_stop_task(state: State<'_, Supervisor>) -> Result<(), String> {
    state.finish_task();
    Ok(())
}

#[tauri::command]
pub async fn computer_abort<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Supervisor>,
    reason: Option<String>,
) -> Result<(), String> {
    let source = reason.unwrap_or_else(|| "user".to_string());
    state.abort(&app, AbortReason::UserCancel, &source);
    Ok(())
}

#[tauri::command]
pub fn computer_automation_begin(state: State<'_, Supervisor>) {
    state.automation_begin();
}

#[tauri::command]
pub fn computer_automation_end(state: State<'_, Supervisor>) {
    state.automation_end();
}

#[tauri::command]
pub fn computer_heartbeat(state: State<'_, Supervisor>, task_id: String) -> Result<(), String> {
    state.heartbeat(&task_id);
    Ok(())
}

#[tauri::command]
pub fn computer_step_done(state: State<'_, Supervisor>, task_id: String) -> Result<(), String> {
    state.step_done(&task_id);
    Ok(())
}

#[tauri::command]
pub fn computer_set_mode(state: State<'_, Supervisor>, mode: String) -> Result<String, String> {
    state.set_mode(&mode)
}

#[tauri::command]
pub fn computer_set_readonly(state: State<'_, Supervisor>, enabled: bool) -> bool {
    state.set_readonly(enabled)
}

#[tauri::command]
pub fn computer_set_dexkit_url(
    state: State<'_, Supervisor>,
    url: String,
) -> Result<String, String> {
    state.set_dexkit_url(&url)
}

#[tauri::command]
pub fn computer_set_cursor_threshold(state: State<'_, Supervisor>, px: i32) -> i32 {
    state.set_cursor_threshold(px)
}

#[tauri::command]
pub fn computer_audit_export(
    state: State<'_, Supervisor>,
    destination: String,
) -> Result<usize, String> {
    let path = PathBuf::from(destination);
    let inner = state.lock();
    inner
        .audit
        .export(&path)
        .map_err(|e| format!("导出审计日志失败：{e}"))
}

#[tauri::command]
pub fn hotkey_list(state: State<'_, Supervisor>) -> Vec<HotkeyItem> {
    state.hotkey_items()
}

#[tauri::command]
pub fn hotkey_set<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Supervisor>,
    action: String,
    accel: String,
) -> Result<Vec<HotkeyItem>, String> {
    let action = HotkeyAction::parse(&action).ok_or_else(|| format!("未知热键动作：{action}"))?;
    let (normalized, old) = {
        let inner = state.lock();
        let normalized = inner.hotkeys.check_change(action, &accel).map_err(|e| e.to_string())?;
        let old = inner.hotkeys.get(action).to_string();
        (normalized, old)
    };
    let _ = crate::unregister_hotkey_accel(&app, &old);
    match crate::register_hotkey_action(&app, action, &normalized) {
        Ok(()) => {
            let mut inner = state.lock();
            if let Err(err) = inner.hotkeys.apply(action, &normalized) {
                drop(inner);
                let _ = crate::unregister_hotkey_accel(&app, &normalized);
                let _ = crate::register_hotkey_action(&app, action, &old);
                return Err(err.to_string());
            }
            inner.hotkey_errors.remove(&action);
            Ok(state.hotkey_items())
        }
        Err(err) => {
            let _ = crate::register_hotkey_action(&app, action, &old);
            let message = format!("注册热键失败，已恢复旧键位：{err}");
            state.set_hotkey_error(action, message.clone());
            Err(message)
        }
    }
}

#[tauri::command]
pub fn hotkey_reset<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Supervisor>,
    action: Option<String>,
) -> Result<Vec<HotkeyItem>, String> {
    let target = match action.as_deref() {
        Some(name) => Some(
            HotkeyAction::parse(name).ok_or_else(|| format!("未知热键动作：{name}"))?,
        ),
        None => None,
    };
    let (plan, previous) = {
        let inner = state.lock();
        let plan = inner.hotkeys.reset_plan(target).map_err(|e| e.to_string())?;
        let previous: Vec<(HotkeyAction, String)> = HotkeyAction::ALL
            .iter()
            .map(|a| (*a, inner.hotkeys.get(*a).to_string()))
            .collect();
        (plan, previous)
    };
    let mut applied: Vec<(HotkeyAction, String, String)> = Vec::new();
    for (action_item, old) in &previous {
        let new_accel = plan.get(action_item).cloned().unwrap_or_else(|| old.clone());
        if new_accel == *old {
            continue;
        }
        let _ = crate::unregister_hotkey_accel(&app, old);
        match crate::register_hotkey_action(&app, *action_item, &new_accel) {
            Ok(()) => applied.push((*action_item, old.clone(), new_accel)),
            Err(err) => {
                // Roll back every registration already changed.
                for (a, old_accel, new_accel) in applied.iter().rev() {
                    let _ = crate::unregister_hotkey_accel(&app, new_accel);
                    let _ = crate::register_hotkey_action(&app, *a, old_accel);
                }
                let _ = crate::register_hotkey_action(&app, *action_item, old);
                state.set_hotkey_error(*action_item, err.to_string());
                return Err(format!("恢复默认热键失败，已回滚：{err}"));
            }
        }
    }
    let mut inner = state.lock();
    if let Err(err) = inner.hotkeys.apply_bindings(plan) {
        drop(inner);
        for (a, old_accel, new_accel) in applied.iter().rev() {
            let _ = crate::unregister_hotkey_accel(&app, new_accel);
            let _ = crate::register_hotkey_action(&app, *a, old_accel);
        }
        return Err(err.to_string());
    }
    for (a, _, _) in &applied {
        inner.hotkey_errors.remove(a);
    }
    Ok(state.hotkey_items())
}

/// Initialize supervisor state, hotkey registration and the polling monitor.
pub fn init<R: Runtime>(app: &AppHandle<R>, data_dir: PathBuf) {
    let supervisor = Supervisor::new(data_dir);
    let warnings = supervisor.hotkey_warnings();
    for warning in &warnings {
        crate::log_startup(&format!("hotkey: {warning}"));
    }
    app.manage(supervisor);
    crate::register_hotkeys_at_startup(app);
    start_monitor(app.clone());
}

fn start_monitor<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        let interval_ms = {
            let state = app.state::<Supervisor>();
            let inner = state.lock();
            inner.emergency_config.poll_ms.clamp(50, 1000)
        };
        std::thread::sleep(Duration::from_millis(interval_ms));
        let state = app.state::<Supervisor>();
        let (running, abort_reason) = {
            let mut inner = state.lock();
            if !inner.task.running {
                (false, None)
            } else {
                // Watchdog checks (total/step/heartbeat) stay active even
                // while an approval card is open or automation is driving.
                let tick = win::tick_count_ms();
                let mut reason = inner.watchdog.check(tick);
                let paused = inner.automation_depth > 0 || !inner.pending.is_empty();
                if let Some(sample) = win::sample_now() {
                    if paused {
                        // Approval-card clicks and the automation's own
                        // mouse/keyboard input are expected, not a takeover.
                        inner.watcher.rebase(sample);
                    } else if reason.is_none() {
                        reason = inner.watcher.observe(sample);
                    }
                }
                (true, reason)
            }
        };
        if running {
            if let Some(reason) = abort_reason {
                let source = match reason {
                    AbortReason::MouseAway => "mouse_away",
                    AbortReason::UserTakeover => "user_takeover",
                    _ => "watchdog",
                };
                state.abort(&app, reason, source);
            }
        }
    });
}

/// Called by the abort hotkey handler in `main.rs`.
pub fn abort_from_hotkey<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<Supervisor>();
    state.abort(app, AbortReason::Hotkey, "hotkey");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_and_readonly_and_url_validation() {
        let dir = std::env::temp_dir().join(format!("dounai-supervisor-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        assert_eq!(sup.status().mode, "ask_once");
        assert_eq!(sup.set_mode("ask_every").unwrap(), "ask_every");
        assert!(sup.set_mode("bogus").is_err());
        assert!(sup.set_readonly(true));
        assert!(sup.status().readonly);
        assert_eq!(sup.set_dexkit_url("http://127.0.0.1:8104/").unwrap(), "http://127.0.0.1:8104");
        assert!(sup.set_dexkit_url("http://example.com:8104").is_err());
        assert!(sup.set_dexkit_url("http://localhost:8104").is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn start_task_requires_presence_confirmation() {
        let dir = std::env::temp_dir().join(format!("dounai-supervisor-start-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        assert!(sup.start_task("帮我点一下", false).is_err());
        assert!(!sup.status().running);
        let status = sup.start_task("帮我点一下", true).unwrap();
        assert!(status.running);
        assert!(status.task_id.unwrap().starts_with("task-"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finish_task_stops_monitoring_and_audits_task_end_once() {
        let dir = std::env::temp_dir().join(format!("dounai-finish-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        let status = sup.start_task("读窗口", true).unwrap();
        let task_id = status.task_id.unwrap();
        sup.finish_task();
        assert!(!sup.status().running);
        sup.finish_task(); // idempotent: no duplicate task.end
        let entries = sup.lock().audit.read_all().unwrap();
        let ends: Vec<_> = entries.iter().filter(|e| e.tool == "task.end").collect();
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].task_id, task_id);
        assert_eq!(ends[0].result, "completed");
        assert_eq!(ends[0].approval.source, "orchestrator");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hotkey_registry_loads_defaults_and_warnings_empty() {
        let dir = std::env::temp_dir().join(format!("dounai-supervisor-hk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        let items = sup.hotkey_items();
        assert_eq!(items.len(), 4);
        assert!(items.iter().any(|i| i.action == "abort_task" && i.accel == "Ctrl+Alt+X"));
        assert!(items.iter().any(|i| i.action == "voice_input" && i.accel == "Ctrl+Alt+V"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn heartbeat_and_step_done_no_panic_without_task() {
        let dir = std::env::temp_dir().join(format!("dounai-supervisor-hb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        sup.heartbeat("missing");
        sup.step_done("missing");
        assert_eq!(sup.set_cursor_threshold(-10), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn readonly_blocks_all_act_but_allows_look_and_stop() {
        for tool in ALL_TOOLS {
            let blocked = readonly_blocks(true, tool);
            if tool == "screen.look" || tool == "task.stop" {
                assert!(!blocked, "{tool} should be allowed in readonly");
            } else {
                assert!(blocked, "{tool} must be blocked in readonly");
            }
            assert!(!readonly_blocks(false, tool));
        }
    }

    #[test]
    fn hard_deny_audit_entry_is_blocked_with_risk_fields() {
        let dir = std::env::temp_dir().join(format!("dounai-supervisor-audit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sup = Supervisor::new(dir.clone());
        let out = sup.deny_immediate(
            None,
            "task-audit",
            "pointer.click",
            &json!({"x": 1, "y": 2}),
            "收银台",
            false,
            "L3",
            "property",
            "付款页面动作硬拒",
            "hard_deny",
        );
        assert!(!out.approved);
        assert!(out.blocked);
        let entries = sup.lock().audit.read_all().unwrap();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry.tool, "pointer.click");
        assert_eq!(entry.risk_level, "L3");
        assert_eq!(entry.risk_category, "property");
        assert!(entry.blocked);
        assert_eq!(entry.result, "blocked");
        assert_eq!(entry.approval.decision, "blocked");
        assert_eq!(entry.approval.scope, "hard_deny");
        assert_eq!(entry.approval.source, "policy");
        assert!(!entry.args_digest.is_empty());
        assert_eq!(entry.task_id, "task-audit");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
