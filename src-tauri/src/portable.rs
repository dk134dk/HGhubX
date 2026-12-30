//! Windows 真便携（fork）：exe 旁存在 `data` 文件夹且可写时，
//! App 数据与 WebView2 数据都落在 `data/` 下，不再写 %APPDATA%/%LOCALAPPDATA%。
//! 不存在或不可写（装在 Program Files 等）时保持原行为。
//!
//! 布局镜像 Windows 默认结构，保证 cache.rs 的清理/统计假设不变：
//! - `data/app/`   ≈ %APPDATA%\<id>（app_data_dir）
//! - `data/cache/` ≈ %LOCALAPPDATA%\<id>（app_cache_dir，EBWebView 在其下）
//!
//! 深链协议注册写注册表、无法便携，保持原样（register_all 照常执行）。

use std::path::PathBuf;
use std::sync::OnceLock;

use tauri::Manager;

/// 便携根目录（exe 旁 `data`），仅 Windows 探测；其余平台恒 None。
pub fn root() -> Option<PathBuf> {
    static ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
    ROOT.get_or_init(detect).clone()
}

#[cfg(target_os = "windows")]
fn detect() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let data = exe.parent()?.join("data");
    if !data.is_dir() {
        return None;
    }
    // 可写探测：建临时文件再删；失败（无写权限）回退 AppData。
    let probe = data.join(".hghubx-write-probe");
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            Some(data)
        }
        Err(_) => None,
    }
}

#[cfg(not(target_os = "windows"))]
fn detect() -> Option<PathBuf> {
    None
}

/// app_data_dir 的便携感知替代：便携时 `data/app`，否则系统目录。
pub fn app_data_dir(app: &tauri::AppHandle) -> tauri::Result<PathBuf> {
    match root() {
        Some(data) => Ok(data.join("app")),
        None => app.path().app_data_dir(),
    }
}

/// app_cache_dir 的便携感知替代：便携时 `data/cache`，否则系统目录。
pub fn app_cache_dir(app: &tauri::AppHandle) -> tauri::Result<PathBuf> {
    match root() {
        Some(data) => Ok(data.join("cache")),
        None => app.path().app_cache_dir(),
    }
}

/// 主窗口 WebView2 数据目录（便携时与 app_cache_dir 同根，EBWebView 落在其下）。
#[cfg(target_os = "windows")]
pub fn webview_data_dir() -> Option<PathBuf> {
    root().map(|data| data.join("cache"))
}

/// Windows 主窗口改代码创建（tauri.windows.conf.json 中 create:false），
/// 以便便携时注入 data_directory；非便携时与配置自动创建等价。
#[cfg(target_os = "windows")]
pub fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
    else {
        return Ok(());
    };
    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    if let Some(dir) = webview_data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        builder = builder.data_directory(dir);
    }
    builder.build()?;
    Ok(())
}
