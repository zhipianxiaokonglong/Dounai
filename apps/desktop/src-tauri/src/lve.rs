//! Live2DViewerEX 本地发现。
//!
//! 只读 Steam 安装信息与 `<LVE>/bin/app_port`，不启动 LVE、不读取模型内容。

use serde::Serialize;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LveDiscovery {
    pub install_dir: String,
    pub port: u16,
    pub url: String,
    pub default_model: Option<String>,
}

#[tauri::command]
pub fn lve_discover() -> Result<LveDiscovery, String> {
    let roots = steam_roots();
    if roots.is_empty() {
        return Err("找不到 Steam 安装目录；可在设置里手动填写 LVE WebSocket 地址".into());
    }

    let mut last_error = String::new();
    for root in roots {
        for library in library_roots(&root) {
            if let Some(install) = find_install(&library) {
                return discover_from_install(&install);
            }
        }
        last_error = format!("已在 {} 下查找，但未找到 Live2DViewerEX", root.display());
    }

    Err(if last_error.is_empty() {
        "未找到 Live2DViewerEX（Steam AppID 616720）".into()
    } else {
        last_error
    })
}

fn discover_from_install(install: &Path) -> Result<LveDiscovery, String> {
    let port_path = install.join("bin").join("app_port");
    let port_text = fs::read_to_string(&port_path).map_err(|e| {
        format!(
            "找到 LVE 目录 {}，但读取 bin/app_port 失败：{e}。请先启动一次 LVE。",
            install.display()
        )
    })?;
    let port: u16 = port_text
        .trim()
        .parse()
        .map_err(|_| format!("bin/app_port 内容不是端口：{}", port_text.trim()))?;

    let default_model = find_default_model(install);

    Ok(LveDiscovery {
        install_dir: install.display().to_string(),
        port,
        url: format!("ws://127.0.0.1:{port}/api"),
        default_model,
    })
}

fn find_default_model(install: &Path) -> Option<String> {
    let haru = install
        .join("bin")
        .join("start")
        .join("haru")
        .join("haru.model.json");
    if haru.is_file() {
        return Some(haru.display().to_string());
    }

    let start = install.join("bin").join("start");
    let entries = fs::read_dir(start).ok()?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        if let Ok(models) = fs::read_dir(&dir) {
            for model in models.flatten() {
                let path = model.path();
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.ends_with(".model.json"))
                    .unwrap_or(false)
                {
                    return Some(path.display().to_string());
                }
            }
        }
    }
    None
}

fn find_install(library: &Path) -> Option<PathBuf> {
    let candidates = [
        library.join("steamapps").join("common").join("Live2DViewerEX"),
        library.join("common").join("Live2DViewerEX"),
    ];
    candidates
        .into_iter()
        .find(|path| path.join("bin").join("app_port").is_file())
}

fn library_roots(steam_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![steam_root.to_path_buf()];
    let vdf = steam_root.join("steamapps").join("libraryfolders.vdf");
    if let Ok(text) = fs::read_to_string(vdf) {
        for line in text.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with("\"path\"") {
                continue;
            }
            let parts: Vec<&str> = trimmed.split('"').collect();
            if let Some(path) = parts.get(3) {
                let value = path.trim().replace("\\\\", "\\");
                if !value.is_empty() {
                    roots.push(PathBuf::from(value));
                }
            }
        }
    }
    roots
}

fn steam_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(path) = env::var("STEAM_PATH") {
        if !path.trim().is_empty() {
            roots.push(PathBuf::from(path));
        }
    }
    for key in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Ok(base) = env::var(key) {
            let candidate = PathBuf::from(base).join("Steam");
            if candidate.is_dir() {
                roots.push(candidate);
            }
        }
    }
    #[cfg(windows)]
    if let Some(path) = registry_steam_path() {
        roots.push(path);
    }

    roots.sort();
    roots.dedup();
    roots
}

#[cfg(windows)]
fn registry_steam_path() -> Option<PathBuf> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    let current_user = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags("Software\\Valve\\Steam", KEY_READ)
        .ok()
        .and_then(|key| key.get_value::<String, _>("SteamPath").ok());
    if let Some(path) = current_user {
        let candidate = PathBuf::from(path);
        if candidate.is_dir() {
            return Some(candidate);
        }
    }

    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags("SOFTWARE\\WOW6432Node\\Valve\\Steam", KEY_READ)
        .ok()
        .and_then(|key| key.get_value::<String, _>("InstallPath").ok())
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
}
