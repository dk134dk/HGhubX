//! SubtitleCat fetch command (fork feature).
//!
//! The frontend cannot fetch subtitlecat.com directly (CORS), so this
//! command fetches search pages, entry pages and .srt files on its behalf.
//! Security boundary: host is locked to subtitlecat.com (incl. redirects),
//! HTTPS only, response size capped, bytes returned base64-encoded so the
//! frontend can decode GBK/Big5 subtitles itself.

use base64::Engine;
use std::time::Duration;
use url::Url;

const MAX_SUBTITLE_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const SUBTITLE_TIMEOUT_SECS: u64 = 30;
const MAX_REDIRECTS: usize = 5;
const ALLOWED_HOSTS: [&str; 2] = ["subtitlecat.com", "www.subtitlecat.com"];

fn validate_subtitle_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "SUBTITLE_INVALID_URL".to_string())?;
    if url.scheme() != "https" {
        return Err("SUBTITLE_INVALID_URL".into());
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if !ALLOWED_HOSTS.contains(&host.as_str()) {
        return Err("SUBTITLE_INVALID_URL".into());
    }
    let path = url.path();
    let path_ok = path == "/index.php"
        || (path.starts_with("/subs/") && (path.ends_with(".html") || path.ends_with(".srt")));
    if !path_ok || path.contains("..") {
        return Err("SUBTITLE_INVALID_URL".into());
    }
    Ok(url)
}

/// Fetch one SubtitleCat URL and return the body as base64.
#[tauri::command]
pub async fn subtitle_fetch(url: String) -> Result<String, String> {
    let mut current = validate_subtitle_url(&url)?;
    let strict = crate::network_policy::strict_security();
    let timeout = Duration::from_secs(SUBTITLE_TIMEOUT_SECS);

    for hop in 0..=MAX_REDIRECTS {
        let host = current.host_str().unwrap_or("").to_string();
        let proxy_cfg = crate::proxy::snapshot();
        let snap = if proxy_cfg.mode == crate::proxy::Mode::System {
            Some(crate::net_pool::warm_proxy_snapshot().await)
        } else {
            None
        };
        let route = crate::net::ProxyRoute::for_config_with_snapshot(
            &proxy_cfg,
            &current,
            snap.as_deref(),
        );
        let use_public_dns = !route.active && crate::net::prefers_public_dns(&host);
        let (_, client) = route
            .client_for_target(current.clone(), strict, &proxy_cfg, use_public_dns)
            .await?;

        let mut resp = client
            .get(current.clone())
            .timeout(timeout)
            .header("User-Agent", "HGhubX/1.0")
            .header("Accept", "text/html, text/plain, */*")
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "NET_TIMEOUT".to_string()
                } else {
                    format!("NET_CONN ({host})")
                }
            })?;

        let status = resp.status();
        if status.is_redirection() {
            if hop >= MAX_REDIRECTS {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "NET_REDIRECT_MISSING".to_string())?;
            let next = current
                .join(loc)
                .map_err(|_| "SUBTITLE_INVALID_URL".to_string())?;
            current = validate_subtitle_url(next.as_str())?;
            continue;
        }
        if !status.is_success() {
            return Err(format!("SUBTITLE_HTTP_{}", status.as_u16()));
        }
        if let Some(len) = resp.content_length() {
            if len as usize > MAX_SUBTITLE_RESPONSE_BYTES {
                return Err("SUBTITLE_TOO_LARGE".into());
            }
        }
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            if e.is_timeout() {
                "NET_TIMEOUT".to_string()
            } else {
                format!("NET_CONN ({host})")
            }
        })? {
            if buf.len().saturating_add(chunk.len()) > MAX_SUBTITLE_RESPONSE_BYTES {
                return Err("SUBTITLE_TOO_LARGE".into());
            }
            buf.extend_from_slice(&chunk);
        }
        return Ok(base64::engine::general_purpose::STANDARD.encode(&buf));
    }
    Err("NET_REDIRECT_LIMIT".into())
}

#[cfg(test)]
mod tests {
    use super::validate_subtitle_url;

    #[test]
    fn allows_subtitlecat_paths() {
        assert!(validate_subtitle_url("https://subtitlecat.com/index.php?search=XXX-001").is_ok());
        assert!(validate_subtitle_url("https://www.subtitlecat.com/subs/1/a.html").is_ok());
        assert!(validate_subtitle_url("https://subtitlecat.com/subs/1/a-zh-CN.srt").is_ok());
    }

    #[test]
    fn rejects_other_hosts_and_paths() {
        assert!(validate_subtitle_url("https://example.com/subs/1/a.srt").is_err());
        assert!(validate_subtitle_url("http://subtitlecat.com/subs/1/a.srt").is_err());
        assert!(validate_subtitle_url("https://subtitlecat.com/admin").is_err());
        assert!(validate_subtitle_url("https://subtitlecat.com.evil.com/subs/1/a.srt").is_err());
    }
}
