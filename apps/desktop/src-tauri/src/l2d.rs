//! 内置 Live2D 窗口支持：模型导入与窗口状态。
//!
//! 职责：
//!  - 把用户选中的 VTS 格式模型包（.zip）或模型文件夹复制到应用数据目录
//!    `l2d-models/<名称>/`，扫描出 `.model3.json`；
//!  - 查询 l2d 窗口是否存在/可见（供 driver 健康检查）；
//!  - 不解析模型内容、不写配置——清单与映射由前端读取 model3.json 自行维护。

use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};

/// 单个 zip / 目录导入的大小上限（300 MB）：防止误选超大包拖垮磁盘。
const MAX_IMPORT_BYTES: u64 = 300 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedL2dModel {
    /// 模型目录名（l2d-models 下的相对目录）
    pub name: String,
    /// 导入后的绝对目录
    pub dir: String,
    /// 扫描到的 .model3.json 相对路径（相对 dir）
    pub model_json: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L2dWindowState {
    pub exists: bool,
    pub visible: bool,
}

/// 模型根目录：`<app_data_dir>/l2d-models`。
///
/// 必须与 tauri.conf.json assetProtocol scope 的 `$APPDATA/l2d-models/**`
/// 保持一致，否则 WebView 无法加载模型贴图。
pub fn models_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{e}"))?;
    Ok(base.join("l2d-models"))
}

#[tauri::command]
pub fn l2d_models_dir<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    let root = models_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| format!("创建模型目录失败：{e}"))?;
    Ok(root.display().to_string())
}

#[tauri::command]
pub fn l2d_window_state<R: Runtime>(app: AppHandle<R>) -> L2dWindowState {
    match app.get_webview_window("l2d") {
        None => L2dWindowState {
            exists: false,
            visible: false,
        },
        Some(window) => L2dWindowState {
            exists: true,
            visible: window.is_visible().unwrap_or(false),
        },
    }
}

/// 打开（或唤起）l2d 窗口。窗口本体在 main.rs 的 open_l2d_window 创建。
///
/// 必须是 async 命令：窗口创建要走主线程事件循环；同步命令在这里
/// 实测会互锁（调用方 WebView 等 command 返回，command 又等主线程）。
#[tauri::command(async)]
pub async fn l2d_window_open<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    crate::open_l2d_window(&app).map_err(|e| e.to_string())
}

/// 导入一个 VTS / Cubism 模型包。
///
/// `path` 可以是 `.zip`（Cubism 导出的标准包，也是 VTube Studio 用户拿到模型
/// 的常见形态）或一个模型文件夹。两种都复制进应用数据目录，之后 WebView 通过
/// asset protocol 加载，路径不再依赖原始位置。
#[tauri::command]
pub fn l2d_model_import<R: Runtime>(app: AppHandle<R>, path: String) -> Result<ImportedL2dModel, String> {
    let source = PathBuf::from(path.trim());
    if !source.exists() {
        return Err(format!("路径不存在：{}", source.display()));
    }
    let root = models_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| format!("创建模型目录失败：{e}"))?;

    let name = safe_dir_name(&source);
    let target = root.join(&name);
    if target.exists() {
        // 重复导入同名模型：覆盖旧目录，保证与来源一致
        fs::remove_dir_all(&target).map_err(|e| format!("清理旧目录失败：{e}"))?;
    }
    fs::create_dir_all(&target).map_err(|e| format!("创建模型目录失败：{e}"))?;

    let is_zip = source
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("zip"))
        .unwrap_or(false);

    if is_zip {
        extract_zip(&source, &target)?;
    } else if source.is_dir() {
        copy_dir(&source, &target)?;
    } else {
        return Err("只支持 .zip 模型包或模型文件夹".into());
    }

    let model_json = find_model_json(&target, &name)?;
    // 拒绝 Cubism 2：.moc 只在旧格式出现，渲染库同样不支持
    if has_cubism2_only(&target) {
        let _ = fs::remove_dir_all(&target);
        return Err(
            "检测到 Cubism 2 旧格式（.moc / .model.json）；只支持 Cubism 3 及以上（.moc3）".into(),
        );
    }
    Ok(ImportedL2dModel {
        name,
        dir: target.display().to_string(),
        model_json,
    })
}

/// 目标目录名：取路径最后一段，去掉 zip 扩展名，替换非法字符。
fn safe_dir_name(source: &Path) -> String {
    let raw = source
        .file_stem()
        .or_else(|| source.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("model");
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || !c.is_ascii() {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim().to_string();
    if trimmed.is_empty() {
        "model".into()
    } else {
        trimmed
    }
}

/// 递归复制目录；跳过符号链接，防止把模型目录外的文件链进来。
fn copy_dir(source: &Path, target: &Path) -> Result<(), String> {
    let entries = fs::read_dir(source).map_err(|e| format!("读取目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.file_type().is_symlink() {
            continue;
        }
        let dest = target.join(entry.file_name());
        if metadata.is_dir() {
            fs::create_dir_all(&dest).map_err(|e| format!("创建目录失败：{e}"))?;
            copy_dir(&path, &dest)?;
        } else {
            fs::copy(&path, &dest).map_err(|e| format!("复制 {} 失败：{e}", path.display()))?;
        }
    }
    Ok(())
}

/// 解压 zip 到目标目录，防御 zip-slip 与超大包。
fn extract_zip(archive_path: &Path, target: &Path) -> Result<(), String> {
    let file =
        fs::File::open(archive_path).map_err(|e| format!("打开 zip 失败：{e}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("读取 zip 失败：{e}"))?;

    let target_canonical = canonical_dir(target)?;
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("读取 zip 条目失败：{e}"))?;
        let Some(relative) = entry.enclosed_name().map(|path| path.to_path_buf()) else {
            // 非法路径（绝对路径 / 越界 ../）：跳过而不是中断整个导入
            continue;
        };
        let dest = target.join(&relative);
        if entry.is_dir() {
            fs::create_dir_all(&dest).map_err(|e| format!("创建目录失败：{e}"))?;
            continue;
        }
        total += entry.size();
        if total > MAX_IMPORT_BYTES {
            return Err(format!("模型包超过 {} MB 上限", MAX_IMPORT_BYTES / 1024 / 1024));
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        // 解压后再做一次包含校验，双保险防 zip-slip
        let dest_canonical = canonical_dir(&dest)?;
        if !dest_canonical.starts_with(&target_canonical) {
            return Err(format!("zip 内路径越界：{}", relative.display()));
        }
        let mut out = fs::File::create(&dest).map_err(|e| format!("写入失败：{e}"))?;
        io::copy(&mut entry, &mut out).map_err(|e| format!("解压失败：{e}"))?;
    }
    Ok(())
}

/// Windows 下 canonicalize 返回 `\\?\` 前缀路径；统一成普通路径便于比较。
fn canonical_dir(path: &Path) -> Result<PathBuf, String> {
    let prefix = path
        .parent()
        .ok_or_else(|| format!("非法路径：{}", path.display()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("非法路径：{}", path.display()))?;
    let canonical = prefix
        .canonicalize()
        .map_err(|e| format!("解析路径失败：{e}"))?;
    Ok(canonical.join(file_name))
}

/// 在模型目录里找 `.model3.json`，返回相对路径；多候选时取最浅的。
fn find_model_json(root: &Path, name: &str) -> Result<String, String> {
    let mut candidates: Vec<(usize, String)> = Vec::new();
    collect_model_json(root, root, 0, &mut candidates)?;
    if candidates.is_empty() {
        let _ = fs::remove_dir_all(root);
        return Err(format!(
            "在 {name} 里没有找到 .model3.json。请确认这是 Cubism 3 及以上的模型包"
        ));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    Ok(candidates.remove(0).1)
}

fn collect_model_json(
    dir: &Path,
    root: &Path,
    depth: usize,
    out: &mut Vec<(usize, String)>,
) -> Result<(), String> {
    if depth > 8 {
        return Ok(()); // 防御异常深的目录
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("读取目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_model_json(&path, root, depth + 1, out)?;
            continue;
        }
        let is_model3 = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.to_ascii_lowercase().ends_with(".model3.json"))
            .unwrap_or(false);
        if is_model3 {
            let relative = path
                .strip_prefix(root)
                .map_err(|e| format!("计算相对路径失败：{e}"))?;
            out.push((depth, relative.display().to_string().replace('\\', "/")));
        }
    }
    Ok(())
}

/// 目录里是否只有 Cubism 2 模型（有 .model.json 而没有任何 .model3.json）。
fn has_cubism2_only(root: &Path) -> bool {
    let mut has_old = false;
    fn walk(dir: &Path, has_old: &mut bool) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, has_old);
                continue;
            }
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.to_ascii_lowercase())
                .unwrap_or_default();
            if name.ends_with(".model.json") {
                *has_old = true;
            }
        }
    }
    walk(root, &mut has_old);
    has_old
}
