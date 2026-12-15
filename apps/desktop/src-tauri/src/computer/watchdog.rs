//! Task watchdog (T1): step cap, per-step/total timeout, heartbeat loss.

use serde::{Deserialize, Serialize};

use super::AbortReason;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WatchdogConfig {
    pub max_steps: u32,
    pub step_timeout_ms: u64,
    pub total_timeout_ms: u64,
    pub heartbeat_timeout_ms: u64,
    pub max_step_tokens: u32,
}

impl Default for WatchdogConfig {
    fn default() -> Self {
        Self {
            max_steps: 30,
            step_timeout_ms: 20_000,
            total_timeout_ms: 300_000,
            heartbeat_timeout_ms: 15_000,
            max_step_tokens: 4_000,
        }
    }
}

impl WatchdogConfig {
    pub fn sanitized(mut self) -> Self {
        self.max_steps = self.max_steps.clamp(1, 200);
        self.step_timeout_ms = self.step_timeout_ms.clamp(100, 600_000);
        self.total_timeout_ms = self.total_timeout_ms.clamp(100, 3_600_000);
        self.heartbeat_timeout_ms = self.heartbeat_timeout_ms.clamp(100, 600_000);
        self.max_step_tokens = self.max_step_tokens.clamp(100, 200_000);
        self
    }
}

#[derive(Clone, Debug)]
pub struct Watchdog {
    config: WatchdogConfig,
    task_id: Option<String>,
    started_ms: u64,
    step_started_ms: Option<u64>,
    last_heartbeat_ms: u64,
    steps: u32,
}

impl Watchdog {
    pub fn new(config: WatchdogConfig) -> Self {
        Self {
            config: config.sanitized(),
            task_id: None,
            started_ms: 0,
            step_started_ms: None,
            last_heartbeat_ms: 0,
            steps: 0,
        }
    }

    pub fn config(&self) -> WatchdogConfig {
        self.config
    }

    pub fn set_config(&mut self, config: WatchdogConfig) {
        self.config = config.sanitized();
    }

    pub fn start(&mut self, task_id: &str, now_ms: u64) {
        self.task_id = Some(task_id.to_string());
        self.started_ms = now_ms;
        self.last_heartbeat_ms = now_ms;
        self.step_started_ms = None;
        self.steps = 0;
    }

    pub fn stop(&mut self) {
        self.task_id = None;
        self.step_started_ms = None;
        self.steps = 0;
    }

    pub fn is_running(&self) -> bool {
        self.task_id.is_some()
    }

    pub fn steps(&self) -> u32 {
        self.steps
    }

    pub fn heartbeat(&mut self, now_ms: u64) {
        if self.task_id.is_some() {
            self.last_heartbeat_ms = now_ms;
        }
    }

    /// Record a new tool step. Returns a watchdog abort if the step cap is
    /// exceeded or the step token budget is blown.
    pub fn note_step(&mut self, now_ms: u64, step_tokens: u32) -> Option<AbortReason> {
        if self.task_id.is_none() {
            return None;
        }
        if step_tokens > self.config.max_step_tokens {
            return Some(AbortReason::TokenBudget);
        }
        if self.steps >= self.config.max_steps {
            return Some(AbortReason::WatchdogMaxSteps);
        }
        self.steps += 1;
        self.step_started_ms = Some(now_ms);
        self.last_heartbeat_ms = now_ms;
        None
    }

    /// End the current step (e.g. after the tool call returns).
    pub fn end_step(&mut self) {
        self.step_started_ms = None;
    }

    /// Periodic check; returns an abort reason when a budget is exhausted or
    /// the WebView heartbeat has been silent too long.
    pub fn check(&mut self, now_ms: u64) -> Option<AbortReason> {
        if self.task_id.is_none() {
            return None;
        }
        if now_ms.saturating_sub(self.started_ms) > self.config.total_timeout_ms {
            return Some(AbortReason::WatchdogTotalTimeout);
        }
        if let Some(step_started) = self.step_started_ms {
            if now_ms.saturating_sub(step_started) > self.config.step_timeout_ms {
                return Some(AbortReason::WatchdogStepTimeout);
            }
        }
        if now_ms.saturating_sub(self.last_heartbeat_ms) > self.config.heartbeat_timeout_ms {
            return Some(AbortReason::WatchdogHeartbeat);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_report_budgets() {
        let cfg = WatchdogConfig::default();
        assert_eq!(cfg.max_steps, 30);
        assert_eq!(cfg.step_timeout_ms, 20_000);
        assert_eq!(cfg.total_timeout_ms, 300_000);
        assert_eq!(cfg.max_step_tokens, 4_000);
        assert_eq!(cfg.heartbeat_timeout_ms, 15_000);
    }

    #[test]
    fn step_cap_aborts_on_31st_step() {
        let cfg = WatchdogConfig {
            max_steps: 3,
            ..Default::default()
        };
        let mut dog = Watchdog::new(cfg);
        dog.start("t1", 0);
        assert_eq!(dog.note_step(100, 10), None);
        assert_eq!(dog.note_step(200, 10), None);
        assert_eq!(dog.note_step(300, 10), None);
        assert_eq!(dog.steps(), 3);
        assert_eq!(dog.note_step(400, 10), Some(AbortReason::WatchdogMaxSteps));
    }

    #[test]
    fn step_timeout_triggers_during_long_step() {
        let cfg = WatchdogConfig {
            step_timeout_ms: 1_000,
            heartbeat_timeout_ms: 100_000,
            ..Default::default()
        };
        let mut dog = Watchdog::new(cfg);
        dog.start("t1", 0);
        dog.note_step(100, 10);
        assert_eq!(dog.check(1_050), None);
        assert_eq!(dog.check(1_150), Some(AbortReason::WatchdogStepTimeout));
        dog.end_step();
        assert_eq!(dog.check(1_200), None);
    }

    #[test]
    fn total_timeout_triggers() {
        let cfg = WatchdogConfig {
            total_timeout_ms: 5_000,
            heartbeat_timeout_ms: 100_000,
            ..Default::default()
        };
        let mut dog = Watchdog::new(cfg);
        dog.start("t1", 1_000);
        dog.heartbeat(6_000);
        assert_eq!(dog.check(6_000), None);
        dog.heartbeat(6_100);
        assert_eq!(dog.check(6_100), Some(AbortReason::WatchdogTotalTimeout));
    }

    #[test]
    fn heartbeat_loss_triggers() {
        let cfg = WatchdogConfig {
            heartbeat_timeout_ms: 1_000,
            total_timeout_ms: 100_000,
            ..Default::default()
        };
        let mut dog = Watchdog::new(cfg);
        dog.start("t1", 0);
        assert_eq!(dog.check(900), None);
        assert_eq!(dog.check(1_100), Some(AbortReason::WatchdogHeartbeat));
        dog.heartbeat(1_200);
        assert_eq!(dog.check(1_300), None);
    }

    #[test]
    fn token_budget_triggers() {
        let cfg = WatchdogConfig {
            max_step_tokens: 100,
            ..Default::default()
        };
        let mut dog = Watchdog::new(cfg);
        dog.start("t1", 0);
        assert_eq!(dog.note_step(10, 100), None);
        assert_eq!(dog.note_step(20, 101), Some(AbortReason::TokenBudget));
    }

    #[test]
    fn stopped_watchdog_never_triggers() {
        let mut dog = Watchdog::new(WatchdogConfig::default());
        assert_eq!(dog.check(999_999), None);
        assert_eq!(dog.note_step(0, 1), None);
        dog.start("t1", 0);
        dog.stop();
        assert_eq!(dog.check(999_999), None);
    }
}
