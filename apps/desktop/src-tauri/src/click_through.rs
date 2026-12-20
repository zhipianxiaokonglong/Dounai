//! 透明窗口区域点击穿透。
//!
//! Windows 下 WebView2 的输入由独立子进程的子窗口先接管，宿主窗口的
//! `WM_NCHITTEST` 子类化够不到；Tauri 的 `set_ignore_cursor_events` 又是整窗
//! 开关，没有按像素自动穿透的接口。所以这里让前端上报降采样 alpha 掩码，
//! Rust 侧轮询全局光标，命中透明格时切换整窗穿透状态。
//!
//! 安全边界：查询失败、掩码过期、光标在窗口外一律穿透——宁可让点击落到
//! 下层窗口，也不能把光标锁死在透明窗口上。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// 掩码网格上限（每轴）。防止异常上报放大内存与 CPU。
pub const MAX_GRID: u32 = 256;
/// 每格对应的逻辑像素数，必须与前端 MASK_SCALE 一致。
pub const MASK_CELL_PX: f64 = 4.0;
/// 掩码有效期；超时按“无掩码”处理，转为全穿透。
pub const MASK_TTL: Duration = Duration::from_millis(2_000);
/// 轮询间隔。
const POLL_INTERVAL: Duration = Duration::from_millis(40);
/// 状态翻转需要的连续判定次数；抑制模型边缘动画引起的抖动。
const FLIP_CONFIRM: u8 = 2;
/// 参与穿透的透明窗口标签。
pub const TARGETS: [&str; 2] = ["main", "l2d"];

/// 降采样 alpha 掩码。每格 1 bit：1 = 不透明（可交互），0 = 透明（穿透）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HitMask {
    pub width: u32,
    pub height: u32,
    /// bit-packed 行优先，低位在前。
    pub bits: Vec<u8>,
}

impl HitMask {
    /// 解码并校验前端上报的掩码。尺寸与字节数不匹配时拒绝，避免越界读取。
    pub fn decode(width: u32, height: u32, encoded: &str) -> Result<Self, String> {
        if width == 0 || height == 0 {
            return Err("掩码尺寸不能为 0".into());
        }
        if width > MAX_GRID || height > MAX_GRID {
            return Err(format!("掩码尺寸超过 {MAX_GRID}"));
        }
        let expected = (width as usize)
            .saturating_mul(height as usize)
            .div_ceil(8);
        let bits = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| format!("掩码 base64 解码失败：{error}"))?;
        if bits.len() != expected {
            return Err(format!(
                "掩码长度不符：期望 {expected} 字节，实际 {}",
                bits.len()
            ));
        }
        Ok(Self {
            width,
            height,
            bits,
        })
    }

    /// 逻辑坐标命中判定；非有限值或越界一律视为透明。
    pub fn hit(&self, x: f64, y: f64) -> bool {
        if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
            return false;
        }
        let gx = x.floor() as u32;
        let gy = y.floor() as u32;
        if gx >= self.width || gy >= self.height {
            return false;
        }
        let index = (gy * self.width + gx) as usize;
        (self.bits[index / 8] >> (index % 8)) & 1 == 1
    }
}

/// 全局物理光标 → 窗口内逻辑坐标。
///
/// 必须用 `inner_position`：Windows 11 无边框窗的 `outer_position` 含不可见
/// resize 边框，拿它换算会整体偏移。副屏负坐标直接相减即可。
pub fn window_logical_position(
    cursor: (f64, f64),
    inner: (i32, i32),
    scale: f64,
) -> (f64, f64) {
    if !scale.is_finite() || scale <= 0.0 {
        return (f64::NAN, f64::NAN);
    }
    (
        (cursor.0 - inner.0 as f64) / scale,
        (cursor.1 - inner.1 as f64) / scale,
    )
}

#[derive(Default)]
struct Tracker {
    mask: Mutex<Option<HitMask>>,
    updated_ms: AtomicU64,
    /// 当前是否已整窗穿透。
    ignoring: AtomicBool,
    /// 与当前值不同的连续判定次数；达到阈值才翻转。
    pending: AtomicU8,
}

static REGISTRY: OnceLock<HashMap<&'static str, Arc<Tracker>>> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(true);

fn registry() -> &'static HashMap<&'static str, Arc<Tracker>> {
    REGISTRY.get_or_init(|| {
        TARGETS
            .iter()
            .map(|&label| (label, Arc::new(Tracker::default())))
            .collect()
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
    // 开关变化后立即清掉翻转计数，避免沿用旧状态的待确认值。
    for tracker in registry().values() {
        tracker.pending.store(0, Ordering::Relaxed);
    }
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// 开关变化时立即把状态作用到窗口，不等轮询的确认延迟。
///
/// 关闭：当前可能正处于穿透态，轮询要 2 拍（80ms）才翻回来；这里直接恢复，
/// 并把 ignoring 同步为 false，避免下一拍轮询又按旧值判断。
/// 开启：清掉计数，让下一拍按当前光标位置重新决定穿透与否。
pub fn apply_enabled_now<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    set_enabled(enabled);
    for label in TARGETS {
        let Some(tracker) = registry().get(label) else {
            continue;
        };
        if !enabled {
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.set_ignore_cursor_events(false);
            }
            tracker.ignoring.store(false, Ordering::Relaxed);
        }
        tracker.pending.store(0, Ordering::Relaxed);
    }
}

/// 前端上报当前可交互区域的 alpha 掩码。
#[tauri::command]
pub fn set_click_regions(window: String, width: u32, height: u32, bits: String) -> Result<(), String> {
    let tracker = registry()
        .get(window.as_str())
        .ok_or_else(|| format!("未知窗口：{window}"))?;
    let mask = HitMask::decode(width, height, &bits)?;
    *tracker
        .mask
        .lock()
        .map_err(|_| "掩码锁被占用".to_string())? = Some(mask);
    tracker.updated_ms.store(now_ms(), Ordering::Relaxed);
    Ok(())
}

/// 设置总开关；默认启用，关闭时两个窗口都恢复整窗可交互。
#[tauri::command]
pub fn set_click_through_enabled<R: Runtime>(app: AppHandle<R>, enabled: bool) {
    apply_enabled_now(&app, enabled);
}

/// 在 setup 阶段启动两个窗口各自的轮询线程。
pub fn start_polling<R: Runtime>(app: AppHandle<R>) {
    for label in TARGETS {
        let app = app.clone();
        let tracker = registry()[label].clone();
        let name = format!("click-through-{label}");
        let Ok(_) = std::thread::Builder::new().name(name).spawn(move || {
            poll_loop(app, label, tracker);
        }) else {
            continue;
        };
    }
}

fn poll_loop<R: Runtime>(app: AppHandle<R>, label: &'static str, tracker: Arc<Tracker>) {
    loop {
        std::thread::sleep(POLL_INTERVAL);
        let Some(window) = app.get_webview_window(label) else {
            continue;
        };
        let want = decide(&app, &window, &tracker);
        let current = tracker.ignoring.load(Ordering::Relaxed);
        if want == current {
            tracker.pending.store(0, Ordering::Relaxed);
            continue;
        }
        let pending = tracker.pending.fetch_add(1, Ordering::Relaxed) + 1;
        if pending < FLIP_CONFIRM {
            continue;
        }
        if window.set_ignore_cursor_events(want).is_ok() {
            tracker.ignoring.store(want, Ordering::Relaxed);
        }
        tracker.pending.store(0, Ordering::Relaxed);
    }
}

/// 计算本轮期望的穿透状态。所有查询失败都返回 true（穿透）。
fn decide<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>, tracker: &Tracker) -> bool {
    if !enabled() {
        return false;
    }
    if !window.is_visible().unwrap_or(false) {
        return false;
    }
    // 按住左键期间冻结状态：否则窗口会从光标下被抽走，拖动直接中断。
    if left_button_down() {
        return tracker.ignoring.load(Ordering::Relaxed);
    }
    let Ok(mask) = tracker.mask.lock().map(|guard| guard.clone()) else {
        return true;
    };
    let Some(mask) = mask else {
        return true;
    };
    if now_ms().saturating_sub(tracker.updated_ms.load(Ordering::Relaxed)) > MASK_TTL.as_millis() as u64
    {
        return true;
    }
    let Ok(cursor) = app.cursor_position() else {
        return true;
    };
    let Ok(inner) = window.inner_position() else {
        return true;
    };
    let Ok(scale) = window.scale_factor() else {
        return true;
    };
    let (x, y) = window_logical_position((cursor.x, cursor.y), (inner.x, inner.y), scale);
    // 前端掩码按每 4 逻辑像素一格生成；这里必须换算到网格坐标再查表。
    // 直接用像素坐标会让 y 远超网格高度，判定恒为透明——表现为全穿透。
    let hit = mask.hit(x / MASK_CELL_PX, y / MASK_CELL_PX);
    !hit
}

#[cfg(windows)]
fn left_button_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    // 最高位表示当前（不是“曾经”）按下。
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn left_button_down() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(bits: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bits)
    }

    #[test]
    fn decode_rejects_invalid_dimensions() {
        assert!(HitMask::decode(0, 10, &encode(&[0])).is_err());
        assert!(HitMask::decode(10, 0, &encode(&[0])).is_err());
        assert!(HitMask::decode(MAX_GRID + 1, 1, &encode(&[0])).is_err());
    }

    #[test]
    fn decode_rejects_wrong_length() {
        // 9 格需要 2 字节，只给 1 字节必须拒绝。
        assert!(HitMask::decode(3, 3, &encode(&[0])).is_err());
        assert!(HitMask::decode(3, 3, &encode(&[0, 0])).is_ok());
    }

    #[test]
    fn hit_reads_bit_packed_mask() {
        // 宽 10、高 2 共 20 格，需 3 字节：
        // index0 → byte0/bit0；index9 → byte1/bit1；index19 → byte2/bit3。
        let mask = HitMask::decode(10, 2, &encode(&[0b0000_0001, 0b0000_0010, 0b0000_1000])).unwrap();
        assert!(mask.hit(0.0, 0.0));
        assert!(mask.hit(9.0, 0.0));
        assert!(mask.hit(9.0, 1.0));
        assert!(!mask.hit(1.0, 0.0));
        assert!(!mask.hit(0.0, 1.0));
    }

    #[test]
    fn out_of_bounds_and_non_finite_are_transparent() {
        let mask = HitMask::decode(2, 2, &encode(&[0b1111_1111])).unwrap();
        assert!(!mask.hit(2.0, 0.0));
        assert!(!mask.hit(0.0, 2.0));
        assert!(!mask.hit(-1.0, 0.0));
        assert!(!mask.hit(f64::NAN, 0.0));
    }

    #[test]
    fn pixel_position_must_be_divided_by_cell_size() {
        // 回归：90x125 掩码对应 360x500 逻辑窗口，每 4 像素一格。
        // 光标在头像中心（逻辑 180,444）应命中网格 (45,111)；
        // 直接用像素坐标查表会因 y 越界而恒为透明，正是全穿透的根因。
        let mut bits = vec![0u8; (90usize * 125).div_ceil(8)];
        let index = 111 * 90 + 45;
        bits[index / 8] |= 1 << (index % 8);
        let mask = HitMask::decode(90, 125, &encode(&bits)).unwrap();
        assert!(mask.hit(180.0 / MASK_CELL_PX, 444.0 / MASK_CELL_PX));
        assert!(!mask.hit(180.0, 444.0)); // 不除就是越界，证明这层换算不可省
    }

    #[test]
    fn logical_position_handles_scale_and_negative_origin() {
        let (x, y) = window_logical_position((100.0, 50.0), (-200, -100), 1.5);
        assert!((x - 200.0).abs() < f64::EPSILON);
        assert!((y - 100.0).abs() < f64::EPSILON);
    }

    #[test]
    fn logical_position_rejects_bad_scale() {
        assert!(window_logical_position((1.0, 1.0), (0, 0), 0.0).0.is_nan());
        assert!(window_logical_position((1.0, 1.0), (0, 0), -1.0).0.is_nan());
    }
}
