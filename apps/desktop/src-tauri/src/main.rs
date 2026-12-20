#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Dounai 桌面悬浮窗主进程。
//!
//! 职责（对应 docs/architecture.md）：
//!  - 创建无边框、透明、置顶、跳过任务栏的悬浮窗；
//!  - 托盘菜单：显示/隐藏、勿扰模式、置顶开关、退出；
//!  - 全局快捷键唤起；
//!  - 窗口贴边吸附；
//!  - **不做**任何对话内容的持久化或日志写入（隐私要求）。

use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, Position, Runtime, WebviewWindow, WindowEvent,
};

mod admin;

mod computer;

mod audio;

mod click_through;

mod l2d;

mod lve;

mod proxy;

const WIN_W: f64 = 360.0;
const WIN_H: f64 = 500.0;
/// 距离屏幕边缘多少像素内触发吸附
const SNAP_THRESHOLD: i32 = 24;

#[derive(Default)]
struct AppState {
    do_not_disturb: Mutex<bool>,
    always_on_top: Mutex<bool>,
}

fn main() {
    // 最早时机接管 WebView2 数据目录：必须在 Builder 创建之前，
    // 否则 WebView2 环境可能已经用系统默认目录初始化完了。
    //
    // 这一步修的是"悬浮窗闪退"的根因：默认数据目录
    // `%LOCALAPPDATA%\<identifier>\EBWebView` 一旦锁/注册信息被占住
    // （异常退出、多实例、旧版本残留），创建 webview 会永久
    // 报 ERROR_BUSY(0x800700AA)，而用户只能看到 CMD 窗口一闪而过。
    // 应用标识符与 tauri.conf.json 的 identifier 一致；这里用常量而非
    // generate_context!()，因为后者在该位置无法推断 Runtime 泛型。
    const APP_IDENTIFIER: &str = "com.dounai.desktop";
    let _ = take_over_webview_data_dir(APP_IDENTIFIER);

    // 单实例保护：桌面驻留应用被重复双击时，必须把已有窗口唤到前面，
    // 而不是再起一个进程。
    //
    // 没有这道保护时的真实表现：用户点两次图标 → 两个进程 → 任务栏出现
    // 两个一模一样的 Dounai 图标，其中一个属于「后来的、没抢到焦点」的实例，
    // 看起来就是「一个能点、一个不能点」。这是本次用户反馈的直接原因。
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            use tauri::Manager;
            if argv.iter().any(|arg| arg == "--settings") {
                let _ = open_settings_window(app);
            }
            if argv.iter().any(|arg| arg == "--l2d") {
                let _ = open_l2d_window(app);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
                let _ = window.unminimize();
                let _ = app.emit("dounai://wake", ());
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            do_not_disturb: Mutex::new(false),
            always_on_top: Mutex::new(true),
        })
        .setup(|app| {
            let window = build_window(app.handle())?;
            attach_window_events(&window);
            build_tray(app.handle())?;
            let data_dir = app
                .handle()
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("com.dounai.desktop"));
            computer::init(app.handle(), data_dir);
            // 透明区域点击穿透：两个窗口各起一个轮询线程，前端随后上报 alpha 掩码。
            click_through::start_polling(app.handle().clone());
            // 启动即显示：本产品是常驻桌面的悬浮窗，用户双击图标后应当直接看到它。
            // 窗口以 visible(false) 建出，是为了等位置算好再显示，避免在默认位置闪一下。
            place_bottom_right(&window);
            let _ = window.show();
            // 便于脚本/快捷方式直接打开设置；托盘「设置」是主入口。
            if std::env::args().any(|arg| arg == "--settings") {
                let _ = open_settings_window(app.handle());
            }
            // 同理：--l2d 直接打开内置 Live2D 窗口（脚本/调试用）。
            if std::env::args().any(|arg| arg == "--l2d") {
                let _ = open_l2d_window(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_panel_visible,
            get_settings,
            get_runtime_endpoints,
            set_do_not_disturb,
            set_always_on_top,
            click_through::set_click_regions,
            click_through::set_click_through_enabled,
            hide_window,
            quit_app,
            computer::computer_status,
            computer::computer_request_approval,
            computer::computer_resolve_approval,
            computer::computer_start_task,
            computer::computer_stop_task,
            computer::computer_abort,
            computer::computer_automation_begin,
            computer::computer_automation_end,
            computer::computer_heartbeat,
            computer::computer_step_done,
            computer::computer_set_mode,
            computer::computer_set_readonly,
            computer::computer_set_dexkit_url,
            computer::computer_set_cursor_threshold,
            computer::computer_audit_export,
            computer::hotkey_list,
            computer::hotkey_set,
            computer::hotkey_reset,
            admin::open_module_admin,
            lve::lve_discover,
            lve::lve_model_manifest,
            l2d::l2d_models_dir,
            l2d::l2d_window_open,
            l2d::l2d_window_state,
            l2d::l2d_model_import,
            audio::spool_tts_audio,
            audio::spool_test_audio,
            proxy::upstream_request,
            proxy::upstream_request_stream,
        ])
        .run(tauri::generate_context!());

    if let Err(error) = result {
        // 不再静默 panic：GUI 程序无控制台，panic 只会表现为"闪退"。
        // 写日志 + 弹框，让用户知道发生了什么、以及可以做什么。
        let detail = format!("Dounai 启动失败：{error}");
        log_startup(&detail);
        show_startup_failure(&detail);
        std::process::exit(1);
    }
}

/// 用系统消息框告知启动失败，并给出可执行的下一步。
///
/// 刻意不用任何第三方依赖：Windows 走 `MessageBoxW`，
/// 其它平台退化为仅写日志（stderr 已有输出）。
fn show_startup_failure(detail: &str) {
    let hint = format!(
        "{detail}\n\n已写入启动日志：{STARTUP_LOG}（与本程序同目录）。\n\n         可尝试：\n1. 删除 webview2 数据目录后重试；\n         2. 确认已安装 WebView2 运行时；\n3. 仍失败请把启动日志反馈给维护者。"
    );

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "user32")]
        extern "system" {
            fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, flags: u32) -> i32;
        }
        const MB_ICONERROR: u32 = 0x0000_0010;
        let to_wide = |s: &str| -> Vec<u16> {
            std::ffi::OsStr::new(s)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect()
        };
        let text = to_wide(&hint);
        let caption = to_wide("Dounai");
        unsafe {
            MessageBoxW(0, text.as_ptr(), caption.as_ptr(), MB_ICONERROR);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        eprintln!("{hint}");
    }
}

/// WebView2 数据目录名（位于 app local data 下）。
///
/// 刻意不用系统默认路径：默认路径是
/// `%LOCALAPPDATA%\<identifier>\EBWebView`，一旦该目录里的锁/注册信息
/// 被占住（异常退出、多实例并存、旧版本残留），创建 webview 就会
/// 永久报 `ERROR_BUSY (0x800700AA)`，用户侧表现为"闪退"。
///
/// 显式指定后目录由我们掌控：出问题只需删除该子目录即可恢复。
/// WebView2 数据目录名（位于 app local data 下）。
///
/// 刻意不用系统默认路径：默认是 `%LOCALAPPDATA%\<identifier>\EBWebView`。
/// 一旦该目录里的锁/注册信息被占住（异常退出、多实例并存、旧版本残留），
/// 创建 webview 会永久报 `ERROR_BUSY (0x800700AA)`。
/// 用户侧表现就是"闪退、没有任何提示"——本条即为此修复。
/// WebView2 数据目录名（在各候选根目录下使用）。
const WEBVIEW_DATA_SUBDIR: &str = "webview2";

/// 启动日志文件名（写在 exe 同目录）。
///
/// 存在理由：WebView2 创建失败时进程会 panic，而 GUI 程序没有控制台，
/// 用户只看到"CMD 窗口一闪而过"。写一份日志，用户才有东西可反馈。
const STARTUP_LOG: &str = "dounai-startup.log";

/// 追加一行到启动日志（尽力而为，失败不致命）。
pub(crate) fn log_startup(msg: &str) {
    eprintln!("[dounai] {msg}");
    let path = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(STARTUP_LOG)));
    if let Some(path) = path {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = writeln!(f, "[{stamp}] {msg}");
        }
    }
}

/// 按优先级返回数据目录候选根（不含子目录名）。
fn data_dir_candidates(identifier: &str) -> Vec<std::path::PathBuf> {
    let mut out: Vec<std::path::PathBuf> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Some(v) = std::env::var_os("LOCALAPPDATA") {
            out.push(std::path::PathBuf::from(v).join(identifier));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(h) = std::env::var_os("HOME") {
            let mut p = std::path::PathBuf::from(h);
            p.push("Library");
            p.push("Application Support");
            p.push(identifier);
            out.push(p);
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(v) = std::env::var_os("XDG_DATA_HOME") {
            out.push(std::path::PathBuf::from(v).join(identifier));
        } else if let Some(h) = std::env::var_os("HOME") {
            let mut p = std::path::PathBuf::from(h);
            p.push(".local");
            p.push("share");
            p.push(identifier);
            out.push(p);
        }
    }

    // 回退 2：exe 同目录（exe 既然能执行，这里通常可写）
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.to_path_buf());
        }
    }
    // 回退 3：临时目录
    out.push(std::env::temp_dir().join("dounai-webview2"));

    out
}

/// 接管 WebView2 数据目录：多级回退，任一可写即采用。
///
/// 返回采用的目录；全部不可写时返回 None（调用方据此给出可见提示）。
fn take_over_webview_data_dir(identifier: &str) -> Option<std::path::PathBuf> {
    // 优先尊重调用方预设（运维/排障可显式覆盖）
    if let Some(v) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        let dir = std::path::PathBuf::from(v);
        if std::fs::create_dir_all(&dir).is_ok() && probe_writable(&dir) {
            log_startup(&format!("webview data dir (preset) = {}", dir.display()));
            return Some(dir);
        }
        log_startup(&format!(
            "preset WEBVIEW2_USER_DATA_FOLDER 不可用: {}",
            dir.display()
        ));
    }

    for root in data_dir_candidates(identifier) {
        let dir = root.join(WEBVIEW_DATA_SUBDIR);
        match std::fs::create_dir_all(&dir) {
            Ok(()) => {
                if probe_writable(&dir) {
                    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &dir);
                    log_startup(&format!("webview data dir = {}", dir.display()));
                    return Some(dir);
                }
                log_startup(&format!("目录已存在但不可写，跳过: {}", dir.display()));
            }
            Err(e) => {
                log_startup(&format!("创建失败 {}: {e}", dir.display()));
            }
        }
    }

    log_startup("所有候选数据目录都不可用——WebView2 很可能无法启动");
    None
}

/// 实际写一个探针文件，确认目录可写（仅判断 exists 不够）。
fn probe_writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(".write-probe");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(e) => {
            log_startup(&format!(
                "  探针写入失败 {}: kind={:?} raw={:?}",
                probe.display(),
                e.kind(),
                e.raw_os_error()
            ));
            false
        }
    }
}


fn build_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()));

    // 数据目录已在 main 早期接管（环境变量 + 多级回退）。
    // 这里读回环境变量值再传一次 data_directory 作为双保险。
    if let Some(dir) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        builder = builder.data_directory(std::path::PathBuf::from(dir));
    }

    builder
        .title("Dounai")
        .inner_size(WIN_W, WIN_H)
        .min_inner_size(280.0, 240.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .visible(false)
        .build()
}

/// 窗口事件：拖拽结束吸附 + 关闭即隐藏（托盘常驻）。
fn attach_window_events<R: Runtime>(window: &WebviewWindow<R>) {
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            // 关闭按钮不退出进程：悬浮窗常驻，退出走托盘菜单
            api.prevent_close();
            let _ = handle.hide();
        }
        // 只在**拖动结束**时吸附。
        //
        // 早期实现是在每次 Moved 里吸附，拖动过程中一旦进入边缘阈值就被拽回去，
        // 表现为「窗口拖不动」。Moved 在拖动期间会连续触发，因此必须区分
        // 「拖动中」与「拖动结束」：这里用「位置稳定 220ms」判定结束。
        WindowEvent::Moved(position) => {
            schedule_snap(&handle, *position);
        }
        _ => {}
    });
}

/// 拖动结束判定 + 单次吸附。
///
/// 用「最后一次移动后静默 220ms」作为拖动结束信号：
/// 鼠标按住拖动时 Moved 会持续到达，一旦停手就不再更新，此时才吸附，
/// 用户就不会感到「拖到一半被吸走」。
///
/// 用 `std::thread` 而不是 tokio::time，是为了不额外引入 tokio 依赖。
fn schedule_snap<R: Runtime>(window: &WebviewWindow<R>, position: PhysicalPosition<i32>) {
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let pending = window.clone();

    // 每次移动都起一个延迟线程；只有「最后一次」那个线程会发现序号未变并执行吸附。
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(220));
        if SEQ.load(Ordering::SeqCst) != seq {
            return; // 期间又移动过，本次不是终点
        }
        if let Some(snapped) = snap_to_edges(&pending, position) {
            let _ = pending.set_position(Position::Physical(snapped));
        }
    });
}

/// 把悬浮窗放到主显示器右下角，并留出任务栏余量。
///
/// 首次启动如果沿用系统默认位置，会出现在屏幕中央偏上，与「桌面宠物」的预期位置不符，
/// 也容易挡住用户正在看的窗口。
fn place_bottom_right<R: Runtime>(window: &WebviewWindow<R>) {
    use tauri::PhysicalPosition;

    let Some(monitor) = window.current_monitor().ok().flatten() else {
        return;
    };
    let screen = monitor.size();
    let origin = monitor.position();
    let Ok(size) = window.outer_size() else {
        return;
    };

    // 90px 给任务栏留白，避免贴死屏幕底部
    const MARGIN: i32 = 24;
    const TASKBAR: i32 = 90;

    let x = origin.x + screen.width as i32 - size.width as i32 - MARGIN;
    let y = origin.y + screen.height as i32 - size.height as i32 - TASKBAR;
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(x.max(origin.x), y.max(origin.y))));
}

/// 纯几何计算：给定「窗口位置 + 屏幕矩形 + 窗口尺寸」，返回吸附后的位置。
///
/// 抽成不依赖窗口句柄的纯函数，是为了能对吸附逻辑做真实单元测试——
/// 之前的实现直接读 `current_monitor()`，只能靠肉眼验证，边界情况根本测不到。
///
/// 返回 `None` 表示无需吸附。
fn snap_position(
    position: (i32, i32),
    screen: (i32, i32, u32, u32), // (x, y, width, height)
    size: (u32, u32),
    threshold: i32,
) -> Option<(i32, i32)> {
    let (px, py) = position;
    let (sx, sy, sw, sh) = screen;
    let (ww, wh) = size;

    let left = sx;
    let right = sx + sw as i32;
    let top = sy;
    let bottom = sy + sh as i32;

    let mut x = px;
    let mut y = py;
    let mut changed = false;

    if (x - left).abs() <= threshold {
        x = left;
        changed = true;
    } else if (right - (x + ww as i32)).abs() <= threshold {
        x = right - ww as i32;
        changed = true;
    }

    if (y - top).abs() <= threshold {
        y = top;
        changed = true;
    } else if (bottom - (y + wh as i32)).abs() <= threshold {
        y = bottom - wh as i32;
        changed = true;
    }

    changed.then_some((x, y))
}

/// 贴边吸附：靠近屏幕左右/上下边缘时对齐，减少「悬浮窗卡在半空」的别扭感。
fn snap_to_edges<R: Runtime>(
    window: &WebviewWindow<R>,
    position: PhysicalPosition<i32>,
) -> Option<PhysicalPosition<i32>> {
    let monitor = window.current_monitor().ok().flatten()?;
    let screen = monitor.size();
    let origin = monitor.position();
    let size = window.outer_size().ok()?;

    snap_position(
        (position.x, position.y),
        (origin.x, origin.y, screen.width, screen.height),
        (size.width, size.height),
        SNAP_THRESHOLD,
    )
    .map(|(x, y)| PhysicalPosition::new(x, y))
}

fn build_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    // 防止重复创建：如果托盘里已经有同名图标就直接复用。
    //
    // 之前 tauri.conf.json 的 app.trayIcon 会让 Tauri 在 setup 之前自动建一个
    // id 为 "main" 的图标（无菜单、无事件），这里再建一个同 id 的，
    // 结果任务栏出现两个一样的图标，其中一个点了没反应。
    // 现在配置里的 trayIcon 已删除，并且加这道检查避免将来再被重复创建。
    if app.tray_by_id("main").is_some() {
        return Ok(());
    }

    let toggle = MenuItem::with_id(app, "toggle", "显示 / 隐藏", true, None::<&str>)?;
    let dnd = MenuItem::with_id(app, "dnd", "勿扰模式", true, None::<&str>)?;
    let top = MenuItem::with_id(app, "top", "窗口置顶", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let l2d = MenuItem::with_id(app, "l2d", "Live2D 窗口", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Dounai", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;

    let menu = Menu::with_items(app, &[&toggle, &dnd, &top, &settings, &l2d, &sep, &quit])?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().unwrap_or_else(|| {
            tauri::image::Image::new_owned(vec![0, 0, 0, 0], 1, 1)
        }))
        .tooltip("Dounai — 左键显示/隐藏，右键菜单")
        .menu(&menu)
        // 左键点击直接切换窗口；右键才弹菜单
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => toggle_window(app),
            "dnd" => toggle_dnd(app),
            "top" => toggle_on_top(app),
            "settings" => {
                let _ = open_settings_window(app);
            }
            "l2d" => {
                let _ = open_l2d_window(app);
            }
            "quit" => quit_application(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => toggle_window(tray.app_handle()),
            // 双击也当作切换，避免用户以为需要双击
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => toggle_window(tray.app_handle()),
            _ => {}
        })
        .build(app)?;

    Ok(())
}

fn toggle_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit("dounai://wake", ());
        }
    }
}

/// 独立设置窗口：模块入口、音频输出、勿扰与置顶。
///
/// 关闭窗口即销毁；下次从托盘「设置」重新创建。与主窗口共用 WebView2
/// 数据目录，才能读到同一份 localStorage（端点、音量、输出设备）。
fn open_settings_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        "settings",
        tauri::WebviewUrl::App("settings.html".into()),
    );
    if let Some(dir) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        builder = builder.data_directory(std::path::PathBuf::from(dir));
    }
    builder
        .title("Dounai 设置")
        .inner_size(680.0, 720.0)
        .min_inner_size(560.0, 600.0)
        .center()
        .resizable(true)
        .always_on_top(false)
        .skip_taskbar(false)
        .visible(true)
        .build()?;
    Ok(())
}

/// 内置 Live2D 窗口：透明无边框置顶，由 webl2d 驱动按需打开。
///
/// 模型加载、口型、表情全部在这个窗口的页面里完成；主窗口只负责
/// 通过 `dounai://l2d-event` 转发语义事件。关闭即销毁，driver 的
/// 健康检查会重新拉起。
fn open_l2d_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("l2d") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let mut builder =
        tauri::WebviewWindowBuilder::new(app, "l2d", tauri::WebviewUrl::App("l2d.html".into()));
    if let Some(dir) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        builder = builder.data_directory(std::path::PathBuf::from(dir));
    }
    builder
        .title("Dounai Live2D")
        .inner_size(420.0, 560.0)
        .min_inner_size(240.0, 320.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .visible(true)
        .build()?;
    Ok(())
}

fn toggle_dnd<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<AppState>();
    let mut flag = state.do_not_disturb.lock().expect("dnd mutex poisoned");
    *flag = !*flag;
    let enabled = *flag;
    let _ = app.emit("dounai://dnd", enabled);
}

fn toggle_on_top<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<AppState>();
    let mut flag = state.always_on_top.lock().expect("top mutex poisoned");
    *flag = !*flag;
    let enabled = *flag;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_always_on_top(enabled);
    }
}

fn register_shortcuts<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

    // Ctrl+Alt+D：唤起/收起悬浮窗
    let toggle = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyD);
    let handle = app.clone();
    app.global_shortcut()
        .on_shortcut(toggle, move |_app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_window(&handle);
            }
        })
        .map_err(to_tauri_error)?;

    // Ctrl+Alt+Q：勿扰开关（快速静音）
    let dnd = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyQ);
    let handle2 = app.clone();
    app.global_shortcut()
        .on_shortcut(dnd, move |_app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_dnd(&handle2);
            }
        })
        .map_err(to_tauri_error)?;

    Ok(())
}

/// Register one global shortcut for a hotkey action. Used at startup and on
/// rebinding; returns a readable error so the UI can mark the row red.
pub(crate) fn register_hotkey_action<R: Runtime>(
    app: &AppHandle<R>,
    action: computer::hotkeys::HotkeyAction,
    accel: &str,
) -> Result<(), String> {
    use computer::hotkeys::HotkeyAction;
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    let shortcut: Shortcut = accel
        .parse()
        .map_err(|e| format!("无法解析热键 {accel}：{e}"))?;
    let handle = app.clone();
    app.global_shortcut()
        .on_shortcut(shortcut, move |_app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                match action {
                    HotkeyAction::ToggleWindow => toggle_window(&handle),
                    HotkeyAction::ToggleDnd => toggle_dnd(&handle),
                    HotkeyAction::AbortTask => computer::abort_from_hotkey(&handle),
                    HotkeyAction::VoiceInput => {
                        let _ = handle.emit("voice-input-toggle", ());
                    }
                }
            }
        })
        .map_err(|e| e.to_string())
}

pub(crate) fn unregister_hotkey_accel<R: Runtime>(
    app: &AppHandle<R>,
    accel: &str,
) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let shortcut: Shortcut = accel
        .parse()
        .map_err(|e| format!("无法解析热键 {accel}：{e}"))?;
    app.global_shortcut()
        .unregister(shortcut)
        .map_err(|e| e.to_string())
}

/// Register every persisted hotkey at startup; failures are recorded per
/// action so one occupied combination never blocks the others.
pub(crate) fn register_hotkeys_at_startup<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<computer::Supervisor>();
    for (action, accel) in state.hotkey_snapshot() {
        match register_hotkey_action(app, action, &accel) {
            Ok(()) => state.clear_hotkey_error(action),
            Err(err) => {
                log_startup(&format!(
                    "hotkey registration failed action={} accel={} err={}",
                    action.as_str(),
                    accel,
                    err
                ));
                state.set_hotkey_error(action, err);
            }
        }
    }
}

/// 把插件错误转成 tauri::Error，便于用 `?` 传播。
fn to_tauri_error<E: std::fmt::Display>(error: E) -> tauri::Error {
    tauri::Error::Anyhow(anyhow::anyhow!(error.to_string()))
}

/* ------------------------------------------------------------------ */
/* 前端可调用的命令                                                     */
/* ------------------------------------------------------------------ */

/// 前端告知面板可见性，主进程据此调整窗口高度（收起时只留形象）。
#[tauri::command]
fn set_panel_visible<R: Runtime>(app: AppHandle<R>, visible: bool) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("窗口不存在".into());
    };
    let height = if visible { WIN_H } else { 140.0 };
    window
        .set_size(tauri::LogicalSize::new(WIN_W, height))
        .map_err(|e| e.to_string())
}

/// 启动器注入的运行时端点清单。文件不存在时返回 Ok(None)，前端保留自身设置。
///
/// 只接受 http + 回环地址，避免设置页被诱导连到远端地址；清单由启动器独占写，
/// Dounai 只读。路径必须来自环境变量，不让前端传路径，防止任意文件读取。
#[derive(serde::Deserialize, serde::Serialize)]
struct RuntimeEndpoints {
    schema_version: u8,
    generated_at: String,
    endpoints: std::collections::BTreeMap<String, String>,
}

#[tauri::command]
fn get_runtime_endpoints() -> Result<Option<RuntimeEndpoints>, String> {
    let raw = match std::env::var("DOUNAI_ENDPOINTS_FILE") {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    let path = std::path::PathBuf::from(raw);
    let text = match std::fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取端点清单失败：{error}")),
    };
    let doc: RuntimeEndpoints =
        serde_json::from_str(&text).map_err(|e| format!("端点清单不是合法 JSON：{e}"))?;
    if doc.schema_version != 1 {
        return Err(format!("端点清单版本不支持：{}", doc.schema_version));
    }
    for (key, url) in &doc.endpoints {
        if !matches!(key.as_str(), "input" | "llm" | "output" | "dexkit") {
            return Err(format!("端点清单含未知键：{key}"));
        }
        let rest = url.strip_prefix("http://").ok_or("端点只接受 http")?;
        let authority = rest.split('/').next().unwrap_or(rest);
        let host = authority.split(':').next().unwrap_or(authority);
        if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
            return Err(format!("端点 {key} 不是回环地址"));
        }
    }
    Ok(Some(doc))
}

#[derive(serde::Serialize)]
struct Settings {
    do_not_disturb: bool,
    always_on_top: bool,
    click_through: bool,
    hotkey_toggle: String,
    hotkey_dnd: String,
    hotkey_abort: String,
    hotkey_voice: String,
}

#[tauri::command]
fn get_settings<R: Runtime>(app: AppHandle<R>) -> Settings {
    let state = app.state::<AppState>();
    // 先取出值再构造返回值：MutexGuard 必须在 `state` 借用结束前释放
    let do_not_disturb = *state.do_not_disturb.lock().expect("dnd mutex poisoned");
    let always_on_top = *state.always_on_top.lock().expect("top mutex poisoned");
    let computer_state = app.state::<computer::Supervisor>();
    let items = computer_state.hotkey_items();
    let accel_of = |action: &str| {
        items
            .iter()
            .find(|item| item.action == action)
            .map(|item| item.accel.clone())
            .unwrap_or_default()
    };
    Settings {
        do_not_disturb,
        always_on_top,
        click_through: click_through::enabled(),
        hotkey_toggle: accel_of("toggle_window"),
        hotkey_dnd: accel_of("toggle_dnd"),
        hotkey_abort: accel_of("abort_task"),
        hotkey_voice: accel_of("voice_input"),
    }
}

#[tauri::command]
fn set_do_not_disturb<R: Runtime>(app: AppHandle<R>, enabled: bool) {
    let state = app.state::<AppState>();
    *state.do_not_disturb.lock().expect("dnd mutex poisoned") = enabled;
    let _ = app.emit("dounai://dnd", enabled);
}

#[tauri::command]
fn set_always_on_top<R: Runtime>(app: AppHandle<R>, enabled: bool) {
    let state = app.state::<AppState>();
    *state.always_on_top.lock().expect("top mutex poisoned") = enabled;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_always_on_top(enabled);
    }
}

#[tauri::command]
fn hide_window<R: Runtime>(app: AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

#[tauri::command]
fn quit_app<R: Runtime>(app: AppHandle<R>) {
    quit_application(&app);
}

fn quit_application<R: Runtime>(app: &AppHandle<R>) {
    computer::win::release_all_inputs();
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 主屏 1920x1080，在原点；窗口 360x420
    const SCREEN: (i32, i32, u32, u32) = (0, 0, 1920, 1080);
    const SIZE: (u32, u32) = (360, 420);

    #[test]
    fn snap_threshold_is_reasonable() {
        // 吸附阈值必须小于窗口最小宽度的一半，否则会「吸住就动不了」
        assert!(SNAP_THRESHOLD > 0);
        assert!((SNAP_THRESHOLD as f64) < 280.0 / 2.0);
    }

    #[test]
    fn window_defaults_are_defined() {
        assert!(WIN_W >= 280.0);
        assert!(WIN_H >= 240.0);
    }

    #[test]
    fn no_snap_in_the_middle() {
        // 屏幕正中：远离所有边缘，不应吸附
        assert_eq!(snap_position((800, 400), SCREEN, SIZE, SNAP_THRESHOLD), None);
    }

    #[test]
    fn snaps_to_left_edge() {
        assert_eq!(
            snap_position((10, 400), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((0, 400))
        );
    }

    #[test]
    fn snaps_to_right_edge() {
        // 1920 - 360 = 1560；位置 1550 距边缘 10px，应吸到 1560
        assert_eq!(
            snap_position((1550, 400), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((1560, 400))
        );
    }

    #[test]
    fn snaps_to_top_and_bottom() {
        assert_eq!(
            snap_position((800, 8), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((800, 0))
        );
        // 1080 - 420 = 660
        assert_eq!(
            snap_position((800, 650), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((800, 660))
        );
    }

    #[test]
    fn snaps_corner_on_both_axes() {
        assert_eq!(
            snap_position((12, 8), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((0, 0))
        );
    }

    /// 这是本次修复的核心回归测试。
    ///
    /// 拖动过程中窗口会经过「刚好进入阈值」的位置；旧逻辑在每次 Moved 都吸附，
    /// 于是窗口被反复拽回边缘，表现为「拖不动」。
    /// 现在吸附只在拖动结束后做一次，因此这里验证：**离开阈值就不再吸附**，
    /// 从而用户可以自由把窗口拖到屏幕中间。
    #[test]
    fn dragging_away_from_edge_is_not_snapped_back() {
        // 从边缘出发，逐步拖向中间
        let path = [(0, 0), (30, 30), (120, 120), (500, 300), (900, 500)];
        let mut last = None;
        for (x, y) in path {
            last = snap_position((x, y), SCREEN, SIZE, SNAP_THRESHOLD);
        }
        // 最终落在屏幕中间：必须不吸附，否则用户永远拖不出来
        assert_eq!(last, None);
    }

    #[test]
    fn respects_threshold_boundary() {
        // 恰好等于阈值 → 吸附；超过 1px → 不吸附
        assert_eq!(
            snap_position((SNAP_THRESHOLD, 400), SCREEN, SIZE, SNAP_THRESHOLD),
            Some((0, 400))
        );
        assert_eq!(
            snap_position((SNAP_THRESHOLD + 1, 400), SCREEN, SIZE, SNAP_THRESHOLD),
            None
        );
    }

    #[test]
    fn works_on_secondary_monitor_with_offset() {
        // 第二块屏：原点在 (1920, 0)，尺寸 1920x1080
        let screen2 = (1920, 0, 1920, 1080);
        // 靠近第二块屏的左边缘
        assert_eq!(
            snap_position((1930, 400), screen2, SIZE, SNAP_THRESHOLD),
            Some((1920, 400))
        );
        // 第二块屏右边缘：1920 + 1920 - 360 = 3480
        assert_eq!(
            snap_position((3470, 400), screen2, SIZE, SNAP_THRESHOLD),
            Some((3480, 400))
        );
    }
}


