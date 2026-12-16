//! Polling-based emergency-stop detectors (hotkey is handled separately).
//!
//! Two routes are detected here using plain polling (no global hooks):
//!  - mouse pulled far away from the current automation anchor;
//!  - user takes over (`GetLastInputInfo` tick changes + cursor displacement).
//!
//! OS sampling lives in `win.rs`; this module is pure and unit-tested.

use serde::{Deserialize, Serialize};

use super::AbortReason;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EmergencyConfig {
    /// Polling period; 50–200ms is the supported range.
    pub poll_ms: u64,
    /// Distance from the automation anchor beyond which the task aborts.
    /// `0` disables the mouse-away route.
    pub cursor_distance_px: i32,
    /// Minimum cursor travel that counts as a user takeover.
    pub takeover_delta_px: i32,
    /// Ignore takeover samples shortly after an AI-driven action.
    pub automation_suppress_ms: u64,
}

impl Default for EmergencyConfig {
    fn default() -> Self {
        Self {
            poll_ms: 100,
            cursor_distance_px: 450,
            takeover_delta_px: 12,
            automation_suppress_ms: 350,
        }
    }
}

impl EmergencyConfig {
    pub fn sanitized(mut self) -> Self {
        self.poll_ms = self.poll_ms.clamp(50, 1000);
        if self.cursor_distance_px < 0 {
            self.cursor_distance_px = 0;
        }
        self.takeover_delta_px = self.takeover_delta_px.clamp(2, 200);
        self.automation_suppress_ms = self.automation_suppress_ms.min(2000);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sample {
    pub now_ms: u64,
    pub cursor: (i32, i32),
    /// `GetLastInputInfo().dwTime` (ms since boot). For channel tests any
    /// monotonic tick works.
    pub last_input_tick: u32,
}

fn sq_dist(a: (i32, i32), b: (i32, i32)) -> i64 {
    let dx = a.0 as i64 - b.0 as i64;
    let dy = a.1 as i64 - b.1 as i64;
    dx * dx + dy * dy
}

/// Mouse pulled farther than `threshold_px` from the automation anchor.
pub fn cursor_moved_away(cursor: (i32, i32), anchor: (i32, i32), threshold_px: i32) -> bool {
    if threshold_px <= 0 {
        return false;
    }
    let limit = threshold_px as i64;
    sq_dist(cursor, anchor) > limit * limit
}

/// User takeover: input tick advanced (real human input), the cursor moved at
/// least `delta_px`, and this is not within the automation suppression window.
pub fn is_user_takeover(
    prev: &Sample,
    next: &Sample,
    last_automation_ms: u64,
    suppress_ms: u64,
    delta_px: i32,
) -> bool {
    if next.last_input_tick == prev.last_input_tick {
        return false;
    }
    if delta_px <= 0 {
        return false;
    }
    if sq_dist(prev.cursor, next.cursor) < (delta_px as i64) * (delta_px as i64) {
        return false;
    }
    next.now_ms.saturating_sub(last_automation_ms) > suppress_ms
}

#[derive(Clone, Debug)]
pub struct EmergencyWatcher {
    config: EmergencyConfig,
    anchor: Option<(i32, i32)>,
    prev: Option<Sample>,
    last_automation_ms: u64,
}

impl EmergencyWatcher {
    pub fn new(config: EmergencyConfig) -> Self {
        Self {
            config: config.sanitized(),
            anchor: None,
            prev: None,
            last_automation_ms: 0,
        }
    }

    pub fn config(&self) -> EmergencyConfig {
        self.config
    }

    pub fn set_config(&mut self, config: EmergencyConfig) {
        self.config = config.sanitized();
    }

    pub fn set_cursor_threshold(&mut self, threshold_px: i32) {
        self.config.cursor_distance_px = threshold_px.max(0);
    }

    /// Begin monitoring a task. `initial` is the first OS sample.
    pub fn start_task(&mut self, initial: Sample) {
        self.rebase(initial);
    }

    /// Forget earlier input/cursor history and treat `sample` as the new base.
    ///
    /// Called while the user is interacting with an approval card or while the
    /// automation itself is driving input: those events are expected parts of
    /// the workflow, not a human takeover. The anchor moves to the current
    /// cursor and the takeover suppression window restarts from `now_ms`.
    pub fn rebase(&mut self, sample: Sample) {
        self.anchor = Some(sample.cursor);
        self.prev = Some(sample);
        self.last_automation_ms = sample.now_ms;
    }

    pub fn stop_task(&mut self) {
        self.anchor = None;
        self.prev = None;
    }

    pub fn is_active(&self) -> bool {
        self.anchor.is_some()
    }

    /// Record an AI-driven action so its own cursor motion does not trigger
    /// mouse-away/takeover, and move the anchor to the automation position.
    pub fn note_automation(&mut self, now_ms: u64, cursor: (i32, i32)) {
        self.last_automation_ms = now_ms;
        if self.anchor.is_some() {
            self.anchor = Some(cursor);
        }
    }

    /// Feed one poll sample; returns an abort reason when a route triggers.
    pub fn observe(&mut self, sample: Sample) -> Option<AbortReason> {
        let anchor = self.anchor?;
        let reason = if cursor_moved_away(sample.cursor, anchor, self.config.cursor_distance_px) {
            Some(AbortReason::MouseAway)
        } else if let Some(prev) = self.prev.as_ref() {
            if is_user_takeover(
                prev,
                &sample,
                self.last_automation_ms,
                self.config.automation_suppress_ms,
                self.config.takeover_delta_px,
            ) {
                Some(AbortReason::UserTakeover)
            } else {
                None
            }
        } else {
            None
        };
        self.prev = Some(sample);
        reason
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(now_ms: u64, cursor: (i32, i32), tick: u32) -> Sample {
        Sample {
            now_ms,
            cursor,
            last_input_tick: tick,
        }
    }

    #[test]
    fn cursor_away_threshold_is_adjustable() {
        assert!(!cursor_moved_away((100, 100), (0, 0), 0));
        assert!(!cursor_moved_away((30, 40), (0, 0), 50)); // exactly 50
        assert!(cursor_moved_away((31, 40), (0, 0), 50));
        assert!(cursor_moved_away((451, 0), (0, 0), 450));
        assert!(!cursor_moved_away((450, 0), (0, 0), 450));
    }

    #[test]
    fn watcher_triggers_mouse_away_from_anchor() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 100,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (100, 100), 10));
        assert_eq!(watcher.observe(sample(1_100, (120, 100), 10)), None);
        let reason = watcher.observe(sample(1_200, (260, 100), 10));
        assert_eq!(reason, Some(AbortReason::MouseAway));
    }

    #[test]
    fn watcher_disabled_when_threshold_zero() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 0,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (0, 0), 0));
        assert_eq!(watcher.observe(sample(1_100, (5000, 5000), 0)), None);
    }

    #[test]
    fn changing_threshold_takes_effect_immediately() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 1000,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (0, 0), 0));
        assert_eq!(watcher.observe(sample(1_100, (300, 0), 0)), None);
        watcher.set_cursor_threshold(50);
        assert_eq!(
            watcher.observe(sample(1_200, (300, 0), 0)),
            Some(AbortReason::MouseAway)
        );
    }

    #[test]
    fn automation_activity_moves_anchor_and_suppresses_takeover() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 100,
            automation_suppress_ms: 300,
            takeover_delta_px: 10,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (0, 0), 0));
        // AI moves cursor far; note_automation updates anchor and suppression.
        watcher.note_automation(1_000, (500, 500));
        assert_eq!(watcher.observe(sample(1_050, (500, 500), 7)), None);
        // 100ms later user moves cursor > delta: still within suppression.
        assert_eq!(watcher.observe(sample(1_100, (530, 500), 8)), None);
        // After suppression window, another real input + move triggers.
        assert_eq!(
            watcher.observe(sample(1_500, (560, 500), 9)),
            Some(AbortReason::UserTakeover)
        );
    }

    #[test]
    fn takeover_requires_input_tick_and_cursor_movement() {
        let prev = sample(2_000, (100, 100), 5);
        // No input tick change.
        let next = sample(2_400, (300, 100), 5);
        assert!(!is_user_takeover(&prev, &next, 0, 300, 10));
        // Input changed but cursor did not move enough.
        let next = sample(2_400, (104, 100), 6);
        assert!(!is_user_takeover(&prev, &next, 0, 300, 10));
        // Both changed and outside suppression.
        let next = sample(2_400, (120, 100), 6);
        assert!(is_user_takeover(&prev, &next, 0, 300, 10));
        // Inside suppression.
        assert!(!is_user_takeover(&prev, &next, 2_200, 300, 10));
    }

    #[test]
    fn stop_task_clears_monitoring() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig::default());
        watcher.start_task(sample(0, (0, 0), 0));
        assert!(watcher.is_active());
        watcher.stop_task();
        assert!(!watcher.is_active());
        assert_eq!(watcher.observe(sample(10, (1000, 1000), 1)), None);
    }

    #[test]
    fn rebase_moves_anchor_and_ignores_approval_click_motion() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 100,
            automation_suppress_ms: 300,
            takeover_delta_px: 10,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (0, 0), 0));
        // User moves the mouse to an approval card and clicks far away.
        watcher.rebase(sample(2_000, (400, 400), 5));
        // The click's own tick/cursor change is inside the suppress window.
        assert_eq!(watcher.observe(sample(2_100, (420, 400), 6)), None);
        // A later real pickup still triggers after the window.
        assert_eq!(
            watcher.observe(sample(2_500, (450, 400), 7)),
            Some(AbortReason::UserTakeover)
        );
    }

    #[test]
    fn automation_motion_far_from_old_anchor_is_ignored_after_rebase() {
        let mut watcher = EmergencyWatcher::new(EmergencyConfig {
            cursor_distance_px: 100,
            ..Default::default()
        });
        watcher.start_task(sample(1_000, (0, 0), 0));
        // Automation moved the pointer to (900, 900); supervisor rebases.
        watcher.rebase(sample(1_100, (900, 900), 3));
        assert_eq!(watcher.observe(sample(1_200, (900, 900), 3)), None);
    }

    #[test]
    fn config_is_sanitized() {
        let cfg = EmergencyConfig {
            poll_ms: 1,
            cursor_distance_px: -5,
            takeover_delta_px: 0,
            automation_suppress_ms: 99_999,
        }
        .sanitized();
        assert_eq!(cfg.poll_ms, 50);
        assert_eq!(cfg.cursor_distance_px, 0);
        assert_eq!(cfg.takeover_delta_px, 2);
        assert_eq!(cfg.automation_suppress_ms, 2000);
    }
}
