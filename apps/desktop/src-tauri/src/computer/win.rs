//! Windows sampling/monitoring helpers (polling only, no global hooks).
//!
//! `GetCursorPos` / `GetLastInputInfo` come from the `windows` crate. The
//! remaining Win32 calls are small FFI bindings so the rest of the supervisor
//! does not depend on extra feature flags.

use super::emergency::Sample;

#[cfg(target_os = "windows")]
pub fn cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT::default();
    unsafe {
        GetCursorPos(&mut point).ok()?;
    }
    Some((point.x, point.y))
}

#[cfg(not(target_os = "windows"))]
pub fn cursor_pos() -> Option<(i32, i32)> {
    None
}

#[cfg(target_os = "windows")]
pub fn last_input_tick() -> Option<u32> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    let result = unsafe { GetLastInputInfo(&mut info) };
    if result.as_bool() {
        Some(info.dwTime)
    } else {
        None
    }
}

#[cfg(not(target_os = "windows"))]
pub fn last_input_tick() -> Option<u32> {
    None
}

#[cfg(target_os = "windows")]
pub fn tick_count_ms() -> u64 {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount64() -> u64;
    }
    unsafe { GetTickCount64() }
}

#[cfg(not(target_os = "windows"))]
pub fn tick_count_ms() -> u64 {
    0
}

/// Take one polling sample. `None` when the OS cannot provide cursor/input.
pub fn sample_now() -> Option<Sample> {
    let cursor = cursor_pos()?;
    let tick = last_input_tick()?;
    Some(Sample {
        now_ms: tick_count_ms(),
        cursor,
        last_input_tick: tick,
    })
}

#[cfg(target_os = "windows")]
fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// Current foreground window: `(process_name_or_path, title)`.
#[cfg(target_os = "windows")]
pub fn foreground_info() -> (Option<String>, Option<String>) {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowTextW(hwnd: *mut c_void, text: *mut u16, max: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            process: *mut c_void,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return (None, None);
        }
        let mut title_buf = [0u16; 512];
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        let title = if title_len > 0 {
            Some(wide_to_string(&title_buf[..title_len as usize]))
        } else {
            None
        };

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let mut process = None;
        if pid != 0 {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                let mut path_buf = [0u16; 1024];
                let mut size = path_buf.len() as u32;
                if QueryFullProcessImageNameW(handle, 0, path_buf.as_mut_ptr(), &mut size) != 0 {
                    let full = wide_to_string(&path_buf[..size as usize]);
                    let name = full
                        .rsplit(['\\', '/'])
                        .next()
                        .unwrap_or(&full)
                        .to_string();
                    if !name.is_empty() {
                        process = Some(name);
                    }
                }
                CloseHandle(handle);
            }
        }
        (process, title)
    }
}

#[cfg(not(target_os = "windows"))]
pub fn foreground_info() -> (Option<String>, Option<String>) {
    (None, None)
}

/// Force-release modifier keys and mouse buttons that an automation run may
/// have left pressed. Best effort and safe to call repeatedly.
#[cfg(target_os = "windows")]
pub fn release_all_inputs() {
    #[link(name = "user32")]
    extern "system" {
        fn keybd_event(vk: u8, scan: u8, flags: u32, extra: usize);
        fn mouse_event(flags: u32, dx: i32, dy: i32, data: u32, extra: usize);
    }
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const VK_SHIFT: u8 = 0x10;
    const VK_CONTROL: u8 = 0x11;
    const VK_MENU: u8 = 0x12; // Alt
    const VK_LWIN: u8 = 0x5B;
    const VK_RWIN: u8 = 0x5C;
    const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
    const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
    const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
    unsafe {
        for vk in [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN] {
            keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
        }
        for flag in [MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_MIDDLEUP] {
            mouse_event(flag, 0, 0, 0, 0);
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn release_all_inputs() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_is_optional_and_consistent_on_non_windows() {
        // On Windows host this returns a valid sample; on other OSes None.
        let sample = sample_now();
        #[cfg(not(target_os = "windows"))]
        assert!(sample.is_none());
        if let Some(sample) = sample {
            let _ = sample.cursor;
        }
    }

    #[test]
    fn release_all_inputs_is_safe_to_call() {
        release_all_inputs();
        release_all_inputs();
    }
}
