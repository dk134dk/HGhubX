//! Fork 双仓库手动检查更新（dk134dk/HGhubX 自用版 + zxsos/HGhubX 上游）。
//!
//! 与上游自动更新完全独立：只由设置→关于的手动检查触发，不恢复自动提示/红点。
//! 自己仓库的 dk tag 是 prerelease，`/releases/latest` 取不到，必须列 releases
//! 过滤 `vX.Y.Z-dk.N` 取最大版本；上游只展示最新正式版与更新日志，不提供安装。
//! 所有资产 URL 严格限定两个仓库的 canonical 下载地址。

use super::{
    get_with_doh_fallback, is_github_rate_limited, parse_sha256_digest, stable_version,
    standard_release_version, MAX_RELEASE_NOTES_CHARS, REPO,
};
use serde_json::{json, Value};
use std::time::Duration;

pub(crate) const FORK_REPO: &str = "dk134dk/HGhubX";

/// 解析 `X.Y.Z` / `X.Y.Z-dk.N`（可带 `v` 前缀与 `+build`）为可比较元组。
/// 无 dk 后缀视为 dk.0；其它预发布后缀不认（返回 None）。
pub(crate) fn parse_fork_version(raw: &str) -> Option<(u64, u64, u64, u64)> {
    let text = raw.trim().trim_start_matches(['v', 'V']);
    let (core, _build) = match text.split_once('+') {
        Some((core, build)) => (core, Some(build)),
        None => (text, None),
    };
    let (base, dk) = match core.split_once('-') {
        Some((base, suffix)) => {
            let n = suffix.strip_prefix("dk.")?;
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (base, n.parse::<u64>().ok()?)
        }
        None => (core, 0),
    };
    if !stable_version(base) {
        return None;
    }
    let mut parts = base.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch, dk))
}

/// 自己仓库 Release tag 必须是 `vX.Y.Z-dk.N` 形状。
pub(crate) fn parse_dk_tag(tag: &str) -> Option<(u64, u64, u64, u64)> {
    if !tag.starts_with('v') || !tag.contains("-dk.") {
        return None;
    }
    parse_fork_version(tag)
}

pub(crate) fn format_fork_version(v: (u64, u64, u64, u64)) -> String {
    if v.3 == 0 {
        format!("{}.{}.{}", v.0, v.1, v.2)
    } else {
        format!("{}.{}.{}-dk.{}", v.0, v.1, v.2, v.3)
    }
}

pub(crate) async fn fetch_github_json(url: &str) -> Result<Value, String> {
    let resp = get_with_doh_fallback(
        url,
        Duration::from_secs(12),
        Some("application/vnd.github+json"),
    )
    .await?;
    let status = resp.status();
    if is_github_rate_limited(status) || !status.is_success() {
        return Err(crate::i18n_err::fmt1(
            "error.updateGithubHttp",
            status.as_u16(),
        ));
    }
    resp.json().await.map_err(|e| crate::net::err_text(&e))
}

/// 在 release 资产里找 canonical URL 严格匹配 `repo` 的资产。
pub(crate) fn canonical_asset<'a>(
    release: &'a Value,
    repo: &str,
    tag: &str,
    mut accept: impl FnMut(&str) -> bool,
) -> Option<Value> {
    release
        .get("assets")?
        .as_array()?
        .iter()
        .find_map(|asset| {
            let name = asset.get("name").and_then(Value::as_str)?;
            if !accept(name) {
                return None;
            }
            let expected = format!("https://github.com/{repo}/releases/download/{tag}/{name}");
            if asset.get("browser_download_url").and_then(Value::as_str) != Some(expected.as_str())
            {
                return None;
            }
            Some(json!({
                "name": name,
                "url": expected,
                "size": asset.get("size").and_then(Value::as_u64),
                "sha256": asset.get("digest").and_then(Value::as_str).and_then(parse_sha256_digest),
            }))
        })
}

fn release_notes(release: &Value) -> String {
    release
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(MAX_RELEASE_NOTES_CHARS)
        .collect()
}

async fn check_fork(current: (u64, u64, u64, u64)) -> Result<Value, String> {
    let url = format!("https://api.github.com/repos/{FORK_REPO}/releases?per_page=30");
    let list = fetch_github_json(&url).await?;
    let items = list
        .as_array()
        .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    let mut best: Option<((u64, u64, u64, u64), &Value)> = None;
    for item in items {
        if item.get("draft").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(tag) = item.get("tag_name").and_then(Value::as_str) else {
            continue;
        };
        let Some(version) = parse_dk_tag(tag) else {
            continue;
        };
        if best.is_none_or(|(best_version, _)| version > best_version) {
            best = Some((version, item));
        }
    }
    let (version, release) =
        best.ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let apk_asset = canonical_asset(release, FORK_REPO, tag, |name| {
        let n = name.to_ascii_lowercase();
        n.starts_with("hghubx_")
            && n.ends_with(".apk")
            && (n.contains("arm64-v8a") || n.contains("_arm64") || n.contains("aarch64"))
    });
    let portable_asset = canonical_asset(release, FORK_REPO, tag, |name| {
        let n = name.to_ascii_lowercase();
        n.contains("portable") && n.ends_with(".zip")
    });
    Ok(json!({
        "repo": FORK_REPO,
        "latest": format_fork_version(version),
        "tag": tag,
        "has_update": version > current,
        "url": release.get("html_url").and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://github.com/{FORK_REPO}/releases/tag/{tag}")),
        "name": release.get("name").and_then(Value::as_str).unwrap_or(""),
        "published_at": release.get("published_at").and_then(Value::as_str).unwrap_or(""),
        "notes": release_notes(release),
        "apk_asset": apk_asset,
        "portable_asset": portable_asset,
    }))
}

async fn check_upstream(current: (u64, u64, u64, u64)) -> Result<Value, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let release = fetch_github_json(&url).await?;
    let version = standard_release_version(&release)
        .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    let upstream = parse_fork_version(version)
        .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    Ok(json!({
        "repo": REPO,
        "latest": version,
        "tag": tag,
        // 上游只比基础版本：当前 3.10.0-dk.3 与上游 3.10.0 视为同版。
        "has_update": (upstream.0, upstream.1, upstream.2) > (current.0, current.1, current.2),
        "url": release.get("html_url").and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://github.com/{REPO}/releases/tag/{tag}")),
        "name": release.get("name").and_then(Value::as_str).unwrap_or(""),
        "published_at": release.get("published_at").and_then(Value::as_str).unwrap_or(""),
        "notes": release_notes(&release),
    }))
}

/// 手动双仓库检查：两段独立返回，一段失败不影响另一段展示。
#[tauri::command]
pub async fn check_dual_updates() -> Value {
    let current_raw = env!("CARGO_PKG_VERSION");
    let current = parse_fork_version(current_raw).unwrap_or((0, 0, 0, 0));
    let (fork, upstream) = tokio::join!(check_fork(current), check_upstream(current));
    json!({
        "current": current_raw,
        "fork": fork.unwrap_or_else(|error| json!({ "repo": FORK_REPO, "error": error })),
        "upstream": upstream.unwrap_or_else(|error| json!({ "repo": REPO, "error": error })),
    })
}

#[cfg(target_os = "android")]
mod android_download {
    use super::super::{
        apk_cache_filename, download_candidates, remove_stale_apks, stream_apk, ApkTransfer,
        DownloadControl, MAX_APK_BYTES,
    };
    use super::{canonical_asset, fetch_github_json, format_fork_version, parse_dk_tag, parse_fork_version, FORK_REPO};
    use once_cell::sync::Lazy;
    use serde_json::{json, Value};
    use std::time::Duration;
    use tauri::Manager;

    // 与上游 Android 更新共用缓存目录与文件名前缀，原生桥 installCachedUpdate
    // 按 `hghubx-android-update*.apk` 找最新包并校验包名/签名/versionCode。
    const APK_PREFIX: &str = "hghubx-android-update";
    const APK_PART: &str = "hghubx-android-update.apk.part";
    const STANDARD_ID: &str = "com.hghubx.app";

    static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
    static SINGLE_DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    pub fn cancel() {
        DOWNLOAD.begin();
    }

    async fn fork_asset(expected_tag: &str) -> Result<(String, url::Url, u64, String), String> {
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
            n.starts_with("hghubx_")
                && n.ends_with(".apk")
                && (n.contains("arm64-v8a") || n.contains("_arm64") || n.contains("aarch64"))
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

    pub async fn download(
        app: &tauri::AppHandle,
        expected_tag: &str,
        on_progress: tauri::ipc::Channel<Value>,
    ) -> Result<Value, String> {
        if app.config().identifier != STANDARD_ID {
            return Err(crate::i18n_err::key("error.updateAndroidStandardOnly"));
        }
        let _download = SINGLE_DOWNLOAD
            .try_lock()
            .map_err(|_| crate::i18n_err::key("error.updateAlreadyInProgress"))?;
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
        let (version, asset_url, size, sha256) = tokio::select! {
            _ = DOWNLOAD.cancelled(seq) => return Err(crate::i18n_err::key("tv.downloadCanceled")),
            result = tokio::time::timeout(Duration::from_secs(20), fork_asset(expected_tag)) => {
                result.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??
            }
        };
        let cache = crate::portable::app_cache_dir(app)
            .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
        let dir = cache.join("updates");
        std::fs::create_dir_all(&dir)
            .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
        let part_path = dir.join(APK_PART);
        let candidates = download_candidates(&asset_url);
        let total_attempts = candidates.len();
        let mut failures = Vec::with_capacity(total_attempts);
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
                    remove_stale_apks(&dir);
                    let final_name = apk_cache_filename(APK_PREFIX, &version, &digest);
                    std::fs::rename(&part_path, dir.join(&final_name))
                        .map_err(|_| crate::i18n_err::key("error.updatePreparePackageFailed"))?;
                    transfer.progress("ready", bytes, Some(bytes), Some(100));
                    return Ok(json!({"ok": true, "size": bytes, "sha256": digest, "source": source_label}));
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
        Err(crate::i18n_err::fmt1(
            "error.updateDownloadFailed",
            crate::i18n_err::join(&failures),
        ))
    }
}

/// Android 应用内下载自己仓库 APK（下载后由前端调原生桥 installCachedUpdate 安装）。
#[tauri::command]
pub async fn download_fork_android_update(
    app: tauri::AppHandle,
    expected_tag: String,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        android_download::download(&app, &expected_tag, on_progress).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, expected_tag, on_progress);
        Err(crate::i18n_err::key("error.updateAndroidStandardOnly"))
    }
}

#[tauri::command]
pub fn cancel_fork_android_update() {
    #[cfg(target_os = "android")]
    android_download::cancel();
}

/// Windows 便携版应用内更新：下载 portable zip 并替换 exe/dll（旧文件留 .bak）。
#[tauri::command]
pub async fn download_fork_desktop_update(
    app: tauri::AppHandle,
    expected_tag: String,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        super::fork_desktop::download_and_install(&app, &expected_tag, on_progress).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, expected_tag, on_progress);
        Err(crate::i18n_err::key("error.updateInstallMethodUnsupported"))
    }
}

#[tauri::command]
pub fn cancel_fork_desktop_update() {
    #[cfg(target_os = "windows")]
    super::fork_desktop::cancel();
}

/// 更新替换完成后重启到新 exe。
#[tauri::command]
pub fn restart_fork_desktop(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        super::fork_desktop::restart(&app)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err(crate::i18n_err::key("error.updateInstallMethodUnsupported"))
    }
}

#[cfg(test)]
mod tests {
    use super::{format_fork_version, parse_dk_tag, parse_fork_version};

    #[test]
    fn compares_dk_versions() {
        assert_eq!(parse_fork_version("3.10.0"), Some((3, 10, 0, 0)));
        assert_eq!(parse_fork_version("3.10.0-dk.3"), Some((3, 10, 0, 3)));
        assert!(parse_dk_tag("v3.10.0-dk.3").unwrap() > parse_fork_version("3.10.0-dk.2").unwrap());
        assert!(parse_dk_tag("v3.10.0-dk.1").unwrap() > parse_fork_version("3.10.0").unwrap());
        assert!(parse_dk_tag("v3.11.0-dk.1").unwrap() > parse_fork_version("3.10.0-dk.9").unwrap());
        assert_eq!(parse_dk_tag("v3.10.0"), None);
        assert_eq!(parse_dk_tag("v3.10.0-beta.1"), None);
        assert_eq!(parse_fork_version("3.10.0+hg.1"), Some((3, 10, 0, 0)));
        assert_eq!(format_fork_version((3, 10, 0, 3)), "3.10.0-dk.3");
        assert_eq!(format_fork_version((3, 10, 0, 0)), "3.10.0");
    }
}
