//! WebDAV backup sync transport (fork feature).
//!
//! Thin PROPFIND/GET/PUT client for a user-configured WebDAV server.
//! The frontend owns the backup bundle format and merge logic; this module
//! only moves bytes with Basic auth, size/timeout caps, ETag reporting and
//! If-Match conditional writes. Reuses the app proxy route/pool like
//! subtitle.rs. Errors are stable machine-readable codes the frontend maps
//! to localized text: WEBDAV_INVALID_URL, WEBDAV_HTTP_<status>,
//! WEBDAV_NOT_FOUND, WEBDAV_CONFLICT, WEBDAV_TOO_LARGE, NET_TIMEOUT,
//! NET_CONN (<host>), NET_REDIRECT_LIMIT.

use base64::Engine;
use serde::Serialize;
use std::io::{Read, Write};
use std::time::Duration;
use url::Url;

const MAX_WEBDAV_BYTES: usize = 32 * 1024 * 1024;
const WEBDAV_TIMEOUT_SECS: u64 = 60;
/// Uploads carry the whole bundle (source packages included) and can be
/// slow on weak links; a timed-out PUT leaves a 0-byte locked file on
/// some servers (Caddy v1 webdav), so give PUT much more room.
const WEBDAV_PUT_TIMEOUT_SECS: u64 = 300;
const MAX_REDIRECTS: usize = 5;

#[derive(Serialize)]
pub struct WebDavGetResult {
    pub found: bool,
    pub etag: Option<String>,
    /// Response body as UTF-8 text (the bundle is JSON).
    pub body: String,
}

#[derive(Serialize)]
pub struct WebDavPutResult {
    pub etag: Option<String>,
}

fn validate_webdav_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "WEBDAV_INVALID_URL".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("WEBDAV_INVALID_URL".into());
    }
    if url.host_str().unwrap_or("").is_empty() {
        return Err("WEBDAV_INVALID_URL".into());
    }
    // Credentials travel in the Authorization header, never in the URL.
    if !url.username().is_empty() || url.password().is_some() {
        return Err("WEBDAV_INVALID_URL".into());
    }
    Ok(url)
}

/// The bundle (source packages included) is ~MBs of JSON; uploading it
/// raw got truncated mid-PUT on weak links / Caddy v1 webdav (0B/32KB/
/// 96KB partial files), so the stored file is gzip-compressed. The
/// frontend still sends/receives the plain JSON string.
fn gzip_compress(text: &str) -> Result<Vec<u8>, String> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    enc.write_all(text.as_bytes())
        .map_err(|_| "WEBDAV_INVALID_BODY".to_string())?;
    enc.finish().map_err(|_| "WEBDAV_INVALID_BODY".to_string())
}

/// Decode a downloaded backup file: gzip (magic 1f 8b, current format)
/// or plain UTF-8 JSON (files written before compression existed).
fn decode_body(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(bytes)
            .take((MAX_WEBDAV_BYTES + 1) as u64)
            .read_to_end(&mut out)
            .map_err(|_| "WEBDAV_INVALID_BODY".to_string())?;
        if out.len() > MAX_WEBDAV_BYTES {
            return Err("WEBDAV_TOO_LARGE".into());
        }
        String::from_utf8(out).map_err(|_| "WEBDAV_INVALID_BODY".to_string())
    } else {
        String::from_utf8(bytes.to_vec()).map_err(|_| "WEBDAV_INVALID_BODY".to_string())
    }
}

fn basic_auth(username: &str, password: &str) -> String {
    let raw = format!("{username}:{password}");
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
    )
}

async fn client_for(url: &Url) -> Result<std::sync::Arc<reqwest::Client>, String> {
    let strict = crate::network_policy::strict_security();
    let host = url.host_str().unwrap_or("").to_string();
    let proxy_cfg = crate::proxy::snapshot();
    let snap = if proxy_cfg.mode == crate::proxy::Mode::System {
        Some(crate::net_pool::warm_proxy_snapshot().await)
    } else {
        None
    };
    let route =
        crate::net::ProxyRoute::for_config_with_snapshot(&proxy_cfg, url, snap.as_deref());
    let use_public_dns = !route.active && crate::net::prefers_public_dns(&host);
    let (_, client) = route
        .client_for_target(url.clone(), strict, &proxy_cfg, use_public_dns)
        .await?;
    Ok(client)
}

fn net_error(e: &reqwest::Error, host: &str) -> String {
    if e.is_timeout() {
        "NET_TIMEOUT".to_string()
    } else {
        format!("NET_CONN ({host})")
    }
}

fn etag_of(resp: &reqwest::Response) -> Option<String> {
    resp.headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// One request with manual redirect handling. Redirects stay on the same
/// host (WebDAV servers commonly 301 to a trailing-slash path); cross-host
/// redirects are refused so credentials never leak to another origin.
async fn send(
    method: reqwest::Method,
    url: Url,
    username: &str,
    password: &str,
    body: Option<Vec<u8>>,
    if_match: Option<&str>,
) -> Result<reqwest::Response, String> {
    let timeout = Duration::from_secs(if method == reqwest::Method::PUT {
        WEBDAV_PUT_TIMEOUT_SECS
    } else {
        WEBDAV_TIMEOUT_SECS
    });
    let origin_host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let mut current = url;
    for hop in 0..=MAX_REDIRECTS {
        let host = current.host_str().unwrap_or("").to_string();
        let client = client_for(&current).await?;
        let mut req = client
            .request(method.clone(), current.clone())
            .timeout(timeout)
            .header("User-Agent", "HGhubX/1.0")
            .header(reqwest::header::AUTHORIZATION, basic_auth(username, password));
        if method == reqwest::Method::from_bytes(b"PROPFIND").unwrap() {
            req = req.header("Depth", "0");
        }
        if let Some(tag) = if_match {
            req = req.header(reqwest::header::IF_MATCH, tag);
        }
        if let Some(payload) = &body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/gzip")
                // No manual Content-Length: reqwest sets it from the
                // body, and a duplicate header makes some servers
                // (Caddy v1 webdav) store an empty file.
                .body(payload.clone());
        }
        let resp = req.send().await.map_err(|e| net_error(&e, &host))?;
        let status = resp.status();
        if status.is_redirection() {
            if hop >= MAX_REDIRECTS {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            // 303 would change semantics; only follow 301/302/307/308.
            if !matches!(status.as_u16(), 301 | 302 | 307 | 308) {
                return Ok(resp);
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "NET_REDIRECT_MISSING".to_string())?;
            let next = current
                .join(loc)
                .map_err(|_| "WEBDAV_INVALID_URL".to_string())?;
            if next.host_str().unwrap_or("").to_ascii_lowercase() != origin_host {
                return Err("WEBDAV_INVALID_URL".into());
            }
            current = validate_webdav_url(next.as_str())?;
            continue;
        }
        return Ok(resp);
    }
    Err("NET_REDIRECT_LIMIT".into())
}

/// Test connectivity + credentials via PROPFIND on the configured URL
/// (usually the collection that will hold the backup file).
#[tauri::command]
pub async fn webdav_test(url: String, username: String, password: String) -> Result<(), String> {
    let url = validate_webdav_url(&url)?;
    let method = reqwest::Method::from_bytes(b"PROPFIND")
        .map_err(|_| "WEBDAV_INVALID_URL".to_string())?;
    let resp = send(method, url, &username, &password, None, None).await?;
    let status = resp.status();
    if status.is_success() || status.as_u16() == 207 {
        return Ok(());
    }
    if status.as_u16() == 404 {
        return Err("WEBDAV_NOT_FOUND".into());
    }
    Err(format!("WEBDAV_HTTP_{}", status.as_u16()))
}

/// GET the backup file. 404 is a normal first-sync result (found=false).
#[tauri::command]
pub async fn webdav_get(
    url: String,
    username: String,
    password: String,
) -> Result<WebDavGetResult, String> {
    let url = validate_webdav_url(&url)?;
    let host = url.host_str().unwrap_or("").to_string();
    let resp = send(reqwest::Method::GET, url, &username, &password, None, None).await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(WebDavGetResult {
            found: false,
            etag: None,
            body: String::new(),
        });
    }
    if !status.is_success() {
        return Err(format!("WEBDAV_HTTP_{}", status.as_u16()));
    }
    let etag = etag_of(&resp);
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_WEBDAV_BYTES {
            return Err("WEBDAV_TOO_LARGE".into());
        }
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut resp = resp;
    while let Some(chunk) = resp.chunk().await.map_err(|e| net_error(&e, &host))? {
        if buf.len().saturating_add(chunk.len()) > MAX_WEBDAV_BYTES {
            return Err("WEBDAV_TOO_LARGE".into());
        }
        buf.extend_from_slice(&chunk);
    }
    let body = decode_body(&buf)?;
    Ok(WebDavGetResult {
        found: true,
        etag,
        body,
    })
}

/// Create the backup collection (MKCOL). Already-existing (405 from most
/// servers, some return 204/201) counts as success.
#[tauri::command]
pub async fn webdav_mkcol(url: String, username: String, password: String) -> Result<(), String> {
    let url = validate_webdav_url(&url)?;
    let method = reqwest::Method::from_bytes(b"MKCOL")
        .map_err(|_| "WEBDAV_INVALID_URL".to_string())?;
    let resp = send(method, url, &username, &password, None, None).await?;
    let status = resp.status();
    if status.is_success() || status.as_u16() == 405 {
        return Ok(());
    }
    if status.as_u16() == 404 {
        return Err("WEBDAV_NOT_FOUND".into());
    }
    Err(format!("WEBDAV_HTTP_{}", status.as_u16()))
}

/// PUT the backup file. When `if_match` is given the write is conditional;
/// a 412/409 from the server maps to WEBDAV_CONFLICT so the frontend can
/// re-pull, merge and retry once.
#[tauri::command]
pub async fn webdav_put(
    url: String,
    username: String,
    password: String,
    body: String,
    if_match: Option<String>,
) -> Result<WebDavPutResult, String> {
    if body.len() > MAX_WEBDAV_BYTES {
        return Err("WEBDAV_TOO_LARGE".into());
    }
    let url = validate_webdav_url(&url)?;
    let payload = gzip_compress(&body)?;
    let resp = send(
        reqwest::Method::PUT,
        url,
        &username,
        &password,
        Some(payload),
        if_match.as_deref(),
    )
    .await?;
    let status = resp.status();
    if status.is_success() {
        return Ok(WebDavPutResult {
            etag: etag_of(&resp),
        });
    }
    if matches!(status.as_u16(), 409 | 412) {
        return Err("WEBDAV_CONFLICT".into());
    }
    if status.as_u16() == 404 {
        return Err("WEBDAV_NOT_FOUND".into());
    }
    Err(format!("WEBDAV_HTTP_{}", status.as_u16()))
}

#[cfg(test)]
mod tests {
    use super::{basic_auth, decode_body, gzip_compress, validate_webdav_url};

    #[test]
    fn accepts_http_and_https() {
        assert!(validate_webdav_url("https://dav.example.com/remote.php/dav/files/u/").is_ok());
        assert!(validate_webdav_url("http://192.168.1.10:5244/dav/").is_ok());
    }

    #[test]
    fn rejects_bad_urls() {
        assert!(validate_webdav_url("ftp://dav.example.com/").is_err());
        assert!(validate_webdav_url("https://user:pass@dav.example.com/").is_err());
        assert!(validate_webdav_url("not a url").is_err());
        assert!(validate_webdav_url("https://:443/path").is_err());
        assert!(validate_webdav_url("https://exa mple.com/").is_err());
    }

    #[test]
    fn gzip_roundtrip() {
        let text = "{\"version\":1,\"sections\":{}}".repeat(1000);
        let packed = gzip_compress(&text).unwrap();
        assert!(packed.starts_with(&[0x1f, 0x8b]));
        assert!(packed.len() < text.len());
        assert_eq!(decode_body(&packed).unwrap(), text);
    }

    #[test]
    fn plain_body_still_readable() {
        assert_eq!(decode_body(b"{\"version\":1}").unwrap(), "{\"version\":1}");
        assert_eq!(decode_body(b"").unwrap(), "");
    }

    #[test]
    fn bad_gzip_rejected() {
        assert_eq!(
            decode_body(&[0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]).unwrap_err(),
            "WEBDAV_INVALID_BODY"
        );
    }

    #[test]
    fn basic_auth_header() {
        assert_eq!(basic_auth("user", "pass"), "Basic dXNlcjpwYXNz");
    }
}
