//! R4 probe: can a signed Douyin CDN cover/video URL be fetched outside the
//! page (no WebView2 cookies), and does a Cookie header change the answer?
//!
//! Usage:
//! ```bash
//! MYLIKE_R4_URLS=target/cover-urls.txt \
//! MYLIKE_R4_COOKIE="sessionid=..." \        # optional
//! MYLIKE_R4_REPORT=target/r4-report.json \   # optional
//!   cargo run -p mylike-services --features http --example r4_http_probe
//! ```
//!
//! Each URL is requested four ways: bare, `Referer`, `Referer`+`User-Agent`,
//! and (when a cookie is supplied) `Referer`+`User-Agent`+`Cookie`. The report
//! records status, content type and byte length per variant.

use mylike_services::http::{
    CookieHttpClient, StaticCookieProvider, DEFAULT_REFERER, DEFAULT_USER_AGENT,
};
use mylike_services::traits::{HttpClient, HttpRequest};
use serde_json::json;
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let urls_path = std::env::var("MYLIKE_R4_URLS")
        .map_err(|_| "set MYLIKE_R4_URLS to a file with one cover/video URL per line")?;
    let raw = std::fs::read_to_string(&urls_path)?;
    let urls: Vec<String> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_string)
        .collect();
    if urls.is_empty() {
        return Err("no URLs in MYLIKE_R4_URLS".into());
    }
    let cookie = std::env::var("MYLIKE_R4_COOKIE")
        .ok()
        .filter(|v| !v.trim().is_empty());

    let inner = Arc::new(mylike_services::http::reqwest_client::ReqwestHttpClient::new()?);
    let with_cookie = Arc::new(CookieHttpClient::new(
        inner.clone(),
        Arc::new(StaticCookieProvider::new(cookie.clone())),
    ));

    let mut results = Vec::new();
    for url in &urls {
        let mut variants = Vec::new();
        // 1. bare request
        variants.push((
            "bare",
            probe(inner.as_ref(), HttpRequest::new(url.clone())).await,
        ));
        // 2. referer only
        variants.push((
            "referer",
            probe(
                inner.as_ref(),
                HttpRequest::new(url.clone()).header("Referer", DEFAULT_REFERER),
            )
            .await,
        ));
        // 3. referer + UA
        variants.push((
            "referer+ua",
            probe(
                inner.as_ref(),
                HttpRequest::new(url.clone())
                    .header("Referer", DEFAULT_REFERER)
                    .header("User-Agent", DEFAULT_USER_AGENT),
            )
            .await,
        ));
        // 4. referer + UA + cookie (only when a cookie was supplied)
        if cookie.is_some() {
            variants.push((
                "referer+ua+cookie",
                probe(with_cookie.as_ref(), HttpRequest::new(url.clone())).await,
            ));
        }
        println!("{url}");
        for (name, value) in &variants {
            println!("  {name:<20} {value}");
        }
        results.push(json!({
            "url": url,
            "variants": variants
                .iter()
                .map(|(name, value)| json!({ "variant": name, "result": value }))
                .collect::<Vec<_>>(),
        }));
    }

    let report = json!({
        "cookieSupplied": cookie.is_some(),
        "urls": results,
    });
    if let Ok(path) = std::env::var("MYLIKE_R4_REPORT") {
        std::fs::write(&path, serde_json::to_string_pretty(&report)?)?;
        println!("report written to {path}");
    }
    Ok(())
}

async fn probe(client: &dyn HttpClient, request: HttpRequest) -> serde_json::Value {
    match client.get(request).await {
        Ok(response) => json!({
            "status": response.status,
            "contentType": response.content_type,
            "bytes": response.body.len(),
            "ok": response.ok(),
        }),
        Err(error) => json!({
            "error": error.code,
            "message": error.message,
        }),
    }
}
