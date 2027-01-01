//! Fork Windows 便携版应用内更新：下载 portable zip、校验、只替换 exe 与
//! libmpv dll，旧文件改名 `.bak` 备份（保留到下次更新再清），失败回滚。
//! 绝不触碰 `data/`；exe 目录不可写时报错，由前端回退浏览器下载。

use super::fork::{
    canonical_asset, fetch_github_json, format_fork_version, parse_dk_tag, parse_fork_version,
    FORK_REPO,
};
use super::{download_candidates, stream_apk, ApkTransfer, DownloadControl, MAX_APK_BYTES};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
static SINGLE_DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn cancel() {
    DOWNLOAD.begin();
}

async fn fork_portable_asset(expected_tag: &str) -> Result<(String, url::Url, u64, String), String> {
    let expected = parse_dk_tag(expected_tag)
        .ok_or_else(|| crate::i18n_err::key("error.updateStaleRelease"))?;
    let current = parse_fork_version(env!("CARGO_PKG_VERSION")).unwrap_or((0, 0, 0, 0));
    if expected <= current {
        return Err(crate::i18n_err::key("error.updateAlreadyLatest"));
    }
    // 前端只传 tag；资产元数据重新从自己仓库拉取并严格校验，不信任 WebView。
    let url = format!("https://api.github.com/repos/{FORK_REPO}/releases?per_page=30");
    let list = fetch_github_json(&url).await?;
    let release = list
        .as_array()
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("draft").and_then(Value::as_bool) != Some(true)
                    && item.get("tag_name").and_then(Value::as_str) == Some(expected_tag)
            })
        })
        .ok_or_else(|| crate::i18n_err::key("error.updateStaleRelease"))?;
    let asset = canonical_asset(release, FORK_REPO, expected_tag, |name| {
        let n = name.to_ascii_lowercase();
        n.contains("portable") && n.ends_with(".zip")
    })
    .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .filter(|size| (1..=MAX_APK_BYTES).contains(size))
        .ok_or_else(|| crate::i18n_err::key("error.updateInvalidAssetSize"))?;
    let sha256 = asset
        .get("sha256")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| crate::i18n_err::key("error.updateInvalidDigest"))?;
    let download_url = asset
        .get("url")
        .and_then(Value::as_str)
        .and_then(|raw| url::Url::parse(raw).ok())
        .ok_or_else(|| crate::i18n_err::key("error.updateInvalidAssetUrl"))?;
    Ok((format_fork_version(expected), download_url, size, sha256))
}

fn exe_dir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|_| crate::i18n_err::key("error.updateReplaceFailed"))?;
    exe.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| crate::i18n_err::key("error.updateReplaceFailed"))
}

/// 目录可写探测：写一个临时文件再删。不可写（Program Files 等）直接报错，
/// 前端据此回退到浏览器下载便携包。
fn ensure_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(".hghubx-update-probe");
    let ok = std::fs::File::create(&probe)
        .and_then(|mut f| f.write_all(b"ok"))
        .is_ok();
    let _ = std::fs::remove_file(&probe);
    if ok {
        Ok(())
    } else {
        Err(crate::i18n_err::key("error.updateDirNotWritable"))
    }
}

/// 只解出白名单条目（exe / libmpv dll / notice），其余一律忽略，
/// 尤其是包里的 `data/`，绝不覆盖用户数据。条目名先规范化再精确匹配，
/// 不存在 zip-slip 路径拼接。
fn extract_whitelist(zip_path: &Path, out_dir: &Path) -> Result<(PathBuf, Option<PathBuf>, Option<PathBuf>), String> {
    let invalid = || crate::i18n_err::key("error.updateInvalidPackage");
    let file = std::fs::File::open(zip_path).map_err(|_| invalid())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| invalid())?;
    let mut exe_out: Option<PathBuf> = None;
    let mut dll_out: Option<PathBuf> = None;
    let mut notice_out: Option<PathBuf> = None;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|_| invalid())?;
        let name = entry.name().map_err(|_| invalid())?.replace('\\', "/");
        let lower = name.to_ascii_lowercase();
        let target = if lower == "hghubx.exe" {
            &mut exe_out
        } else if lower == "lib/libmpv-2.dll" {
            &mut dll_out
        } else if lower == "lib/libmpv-lgpl-notice.txt" {
            &mut notice_out
        } else {
            continue;
        };
        if entry.size() == 0 || entry.size() > MAX_APK_BYTES {
            return Err(invalid());
        }
        let file_name = Path::new(&name)
            .file_name()
            .ok_or_else(invalid)?
            .to_os_string();
        let dest = out_dir.join(file_name);
        let mut out = std::fs::File::create(&dest).map_err(|_| invalid())?;
        let copied = std::io::copy(&mut entry.by_ref().take(MAX_APK_BYTES), &mut out)
            .map_err(|_| invalid())?;
        if copied != entry.size() {
            return Err(invalid());
        }
        *target = Some(dest);
    }
    let exe = exe_out.ok_or_else(invalid)?;
    Ok((exe, dll_out, notice_out))
}

/// 把新文件换到目标位置：旧文件改名 `.bak`（先清上次的 .bak），
/// 新文件复制就位。任一步失败把 .bak 改回原名回滚。
fn replace_with_backup(new_file: &Path, target: &Path) -> Result<(), String> {
    let failed = || crate::i18n_err::key("error.updateReplaceFailed");
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|_| failed())?;
    }
    let bak = target.with_extension(format!(
        "{}.bak",
        target.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    let had_old = target.is_file();
    if had_old {
        let _ = std::fs::remove_file(&bak);
        // Windows 允许重命名运行中的 exe/dll。
        std::fs::rename(target, &bak).map_err(|_| failed())?;
    }
    match std::fs::copy(new_file, target) {
        Ok(_) => Ok(()),
        Err(_) => {
            let _ = std::fs::remove_file(target);
            if had_old {
                let _ = std::fs::rename(&bak, target);
            }
            Err(failed())
        }
    }
}

fn install_package(zip_path: &Path, cache_dir: &Path) -> Result<(), String> {
    let dir = exe_dir()?;
    ensure_writable(&dir)?;
    let lib_dir = dir.join("lib");
    if lib_dir.is_dir() {
        ensure_writable(&lib_dir)?;
    }
    let extract_dir = cache_dir.join("updates").join("fork-desktop-extract");
    let _ = std::fs::remove_dir_all(&extract_dir);
    std::fs::create_dir_all(&extract_dir)
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let (new_exe, new_dll, new_notice) = extract_whitelist(zip_path, &extract_dir)?;

    let exe_path = std::env::current_exe()
        .map_err(|_| crate::i18n_err::key("error.updateReplaceFailed"))?;
    // 先换 dll 再换 exe：exe 换上即视为更新完成，dll 失败时 exe 还没动。
    if let Some(dll) = &new_dll {
        replace_with_backup(dll, &lib_dir.join("libmpv-2.dll"))?;
    }
    if let Some(notice) = &new_notice {
        let _ = std::fs::copy(notice, lib_dir.join("LIBMPV-LGPL-NOTICE.txt"));
    }
    replace_with_backup(&new_exe, &exe_path)?;
    let _ = std::fs::remove_dir_all(&extract_dir);
    Ok(())
}

pub async fn download_and_install(
    app: &tauri::AppHandle,
    expected_tag: &str,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    let _download = SINGLE_DOWNLOAD
        .try_lock()
        .map_err(|_| crate::i18n_err::key("error.updateAlreadyInProgress"))?;
    // 先确认目录可写再下载，避免下完 22MB 才发现换不了。
    ensure_writable(&exe_dir()?)?;
    let seq = DOWNLOAD.begin();
    let pending = ApkTransfer {
        control: &DOWNLOAD,
        seq,
        source: "github.com",
        attempt: 1,
        total_attempts: 1,
        expected_size: None,
        expected_sha256: None,
        on_progress: &on_progress,
    };
    pending.progress("connecting", 0, None, Some(0));
    let (_version, asset_url, size, sha256) = tokio::select! {
        _ = DOWNLOAD.cancelled(seq) => return Err(crate::i18n_err::key("tv.downloadCanceled")),
        result = tokio::time::timeout(Duration::from_secs(20), fork_portable_asset(expected_tag)) => {
            result.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??
        }
    };
    let cache = crate::portable::app_cache_dir(app)
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let dir = cache.join("updates");
    std::fs::create_dir_all(&dir)
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let part_path = dir.join("hghubx-fork-portable.zip.part");
    let zip_path = dir.join("hghubx-fork-portable.zip");
    let candidates = download_candidates(&asset_url);
    let total_attempts = candidates.len();
    let mut failures = Vec::with_capacity(total_attempts);
    let mut downloaded = None;
    for (idx, candidate) in candidates.iter().enumerate() {
        DOWNLOAD.ensure_active(seq)?;
        let _ = std::fs::remove_file(&part_path);
        let source_label = candidate.label();
        let transfer = ApkTransfer {
            control: &DOWNLOAD,
            seq,
            source: source_label,
            attempt: idx + 1,
            total_attempts,
            expected_size: Some(size),
            expected_sha256: Some(&sha256),
            on_progress: &on_progress,
        };
        let result = async {
            let response = transfer
                .connect(candidate.send(Duration::from_secs(300)))
                .await?;
            stream_apk(&transfer, response, &part_path, "error.updateWriteStorageFailed").await
        }
        .await;
        match result {
            Ok((bytes, digest)) => {
                DOWNLOAD.ensure_active(seq)?;
                let _ = std::fs::remove_file(&zip_path);
                std::fs::rename(&part_path, &zip_path)
                    .map_err(|_| crate::i18n_err::key("error.updatePreparePackageFailed"))?;
                downloaded = Some((bytes, digest, source_label.to_string()));
                break;
            }
            Err(err) => {
                let _ = std::fs::remove_file(&part_path);
                if DOWNLOAD.ensure_active(seq).is_err() || err == "tv.downloadCanceled" {
                    return Err(crate::i18n_err::key("tv.downloadCanceled"));
                }
                failures.push(crate::i18n_err::fmt2(
                    "error.remoteSourceAttempt",
                    source_label,
                    &err,
                ));
            }
        }
    }
    let Some((bytes, digest, source_label)) = downloaded else {
        return Err(crate::i18n_err::fmt1(
            "error.updateDownloadFailed",
            crate::i18n_err::join(&failures),
        ));
    };
    DOWNLOAD.ensure_active(seq)?;
    pending.progress("installing", bytes, Some(bytes), Some(100));
    install_package(&zip_path, &cache)?;
    let _ = std::fs::remove_file(&zip_path);
    pending.progress("ready", bytes, Some(bytes), Some(100));
    Ok(json!({"ok": true, "size": bytes, "sha256": digest, "source": source_label, "restartRequired": true}))
}

/// 延迟拉起新 exe 再退出旧进程：单实例插件会把立刻启动的新进程转发给
/// 旧实例后退出，必须等旧进程真正退出后再启动。
#[allow(unreachable_code)]
pub fn restart(app: &tauri::AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|_| crate::i18n_err::key("error.updateReplaceFailed"))?;
    let script = format!(
        "ping -n 3 127.0.0.1 >nul & start \"\" \"{}\"",
        exe.display()
    );
    std::process::Command::new("cmd")
        .args(["/C", &script])
        .spawn()
        .map_err(|_| crate::i18n_err::key("error.updateReplaceFailed"))?;
    app.exit(0);
    Ok(())
}
