//! R4 plumbing: HTTP client + cookie injection for cover/media downloads.
//!
//! S3 proved that an in-page `fetch` of a signed CDN cover fails (CORS /
//! auth), so bytes must be fetched outside the page. This module keeps that
//! decision behind traits:
//!
//! * [`crate::traits::HttpClient`] — the byte transport (reqwest in production,
//!   a fake in tests);
//! * [`crate::traits::CookieProvider`] — the account's WebView2 cookie header
//!   (S5 wires `ICoreWebView2CookieManager::GetCookies`; tests use
//!   [`StaticCookieProvider`]);
//! * [`CookieHttpClient`] — composes both and adds the Douyin `Referer` /
//!   `User-Agent` defaults the Electron session fetch used.

use crate::traits::{CookieProvider, HttpClient, HttpRequest, HttpResponse};
use crate::BoxFuture;
use mylike_core::AppError;
use std::sync::Arc;

pub const DEFAULT_REFERER: &str = "https://www.douyin.com/";
pub const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";

/// Cookie provider backed by a fixed header (tests, or a cookie exported by a
/// spike into a file).
#[derive(Debug, Clone, Default)]
pub struct StaticCookieProvider {
    header: Option<String>,
}

impl StaticCookieProvider {
    pub fn new(header: Option<String>) -> Self {
        Self { header }
    }
    pub fn from_env(var: &str) -> Self {
        Self {
            header: std::env::var(var)
                .ok()
                .filter(|value| !value.trim().is_empty()),
        }
    }
}

impl CookieProvider for StaticCookieProvider {
    fn cookie_header<'a>(
        &'a self,
        _account_id: &'a str,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        let header = self.header.clone();
        Box::pin(async move {
            // A fixed header cannot perform per-cookie domain/path matching.
            // Restrict it to first-party Douyin destinations; the production
            // provider uses WebView2's cookies_for_url for exact matching.
            let allowed = url::Url::parse(url)
                .map(|target| {
                    [
                        "douyin.com",
                        "douyinpic.com",
                        "douyincdn.com",
                        "douyinstatic.com",
                        "douyinvod.com",
                        "byteimg.com",
                        "bytecdn.cn",
                    ]
                    .iter()
                    .any(|suffix| {
                        target.host_str().is_some_and(|host| {
                            host == *suffix || host.ends_with(&format!(".{suffix}"))
                        })
                    })
                })
                .unwrap_or(false);
            Ok(if allowed { header } else { None })
        })
    }
}

/// Adds the account cookie plus Douyin `Referer` / `User-Agent` defaults to
/// every request. Explicit headers on the request win.
pub struct CookieHttpClient {
    inner: Arc<dyn HttpClient>,
    cookies: Arc<dyn CookieProvider>,
    referer: Option<String>,
    user_agent: Option<String>,
}

impl CookieHttpClient {
    pub fn new(inner: Arc<dyn HttpClient>, cookies: Arc<dyn CookieProvider>) -> Self {
        Self {
            inner,
            cookies,
            referer: Some(DEFAULT_REFERER.to_string()),
            user_agent: Some(DEFAULT_USER_AGENT.to_string()),
        }
    }
    pub fn without_defaults(mut self) -> Self {
        self.referer = None;
        self.user_agent = None;
        self
    }
}

impl HttpClient for CookieHttpClient {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        Box::pin(async move {
            let request = self.prepare(request).await?;
            self.inner.get(request).await
        })
    }

    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        on_event: crate::traits::StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        Box::pin(async move {
            let request = self.prepare(request).await?;
            self.inner.get_stream(request, on_event).await
        })
    }
}

impl CookieHttpClient {
    /// Adds the account cookie plus the Douyin `Referer` / `User-Agent` defaults
    /// unless the request already carries them.
    async fn prepare(&self, request: HttpRequest) -> Result<HttpRequest, AppError> {
        let mut request = request;
        let has = |name: &str, headers: &[(String, String)]| {
            headers
                .iter()
                .any(|(key, _)| key.eq_ignore_ascii_case(name))
        };
        if let Some(referer) = &self.referer {
            if !has("referer", &request.headers) {
                request.headers.push(("Referer".into(), referer.clone()));
            }
        }
        if let Some(user_agent) = &self.user_agent {
            if !has("user-agent", &request.headers) {
                request
                    .headers
                    .push(("User-Agent".into(), user_agent.clone()));
            }
        }
        if !has("cookie", &request.headers) {
            let account = request
                .headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("x-mylike-account"))
                .map(|(_, value)| value.clone())
                .unwrap_or_default();
            if let Some(cookie) = self.cookies.cookie_header(&account, &request.url).await? {
                request.headers.push(("Cookie".into(), cookie));
            }
        }
        Ok(request)
    }
}

/// reqwest errors include the full request URL (signed query tokens). Keep
/// that text only in the local diagnostic channel.
#[cfg(feature = "http")]
pub(crate) fn network_error(prefix: &str, error: &reqwest::Error) -> AppError {
    if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
        eprintln!("[http] diagnostic: {error}");
    }
    AppError::new("NETWORK_ERROR", format!("{prefix}，请检查网络后重试。"))
        .with_diagnostic(error.to_string())
}

#[cfg(feature = "http")]
pub mod reqwest_client {
    use super::*;
    use std::time::Duration;

    /// reqwest (rustls) implementation of [`HttpClient`].
    pub struct ReqwestHttpClient {
        client: reqwest::Client,
    }

    impl ReqwestHttpClient {
        pub fn new() -> Result<Self, AppError> {
            // reqwest is built with `rustls-no-provider`, so the process-level
            // crypto provider has to be installed before the first TLS
            // handshake. A second call (tests, examples) is a no-op error.
            let _ = rustls::crypto::ring::default_provider().install_default();
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .map_err(|error| network_error("无法创建网络客户端", &error))?;
            Ok(Self { client })
        }
    }

    impl ReqwestHttpClient {
        fn request(&self, request: HttpRequest) -> reqwest::RequestBuilder {
            let mut builder = self.client.get(&request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some((start, end)) = request.range {
                builder = builder.header("Range", format!("bytes={start}-{end}"));
            }
            builder
        }
    }

    fn response_parts(
        response: &reqwest::Response,
    ) -> (u16, Option<String>, Vec<(String, String)>) {
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    value.to_str().unwrap_or_default().to_string(),
                )
            })
            .collect();
        (status, content_type, headers)
    }

    impl HttpClient for ReqwestHttpClient {
        fn get<'a>(
            &'a self,
            request: HttpRequest,
        ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
            Box::pin(async move {
                let response = self
                    .request(request)
                    .send()
                    .await
                    .map_err(|error| network_error("网络请求失败", &error))?;
                let (status, content_type, headers) = response_parts(&response);
                let body = response
                    .bytes()
                    .await
                    .map_err(|error| network_error("读取响应失败", &error))?;
                Ok(HttpResponse {
                    status,
                    content_type,
                    headers,
                    body: body.to_vec(),
                })
            })
        }

        /// Streams chunk by chunk (`Response::chunk`), so a video download never
        /// buffers the whole body.
        fn get_stream<'a>(
            &'a self,
            request: HttpRequest,
            mut on_event: crate::traits::StreamHandler<'a>,
        ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
            Box::pin(async move {
                let mut response = self
                    .request(request)
                    .send()
                    .await
                    .map_err(|error| network_error("网络请求失败", &error))?;
                let (status, content_type, headers) = response_parts(&response);
                on_event(crate::traits::StreamEvent::Head(
                    crate::traits::ResponseHead {
                        status,
                        content_type: content_type.clone(),
                        headers: headers.clone(),
                    },
                ))
                .await?;
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|error| network_error("读取响应失败", &error))?
                {
                    on_event(crate::traits::StreamEvent::Chunk(&chunk)).await?;
                }
                Ok(HttpResponse {
                    status,
                    content_type,
                    headers,
                    body: Vec::new(),
                })
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct RecordingClient {
        requests: Mutex<Vec<HttpRequest>>,
    }

    impl HttpClient for RecordingClient {
        fn get<'a>(
            &'a self,
            request: HttpRequest,
        ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
            self.requests.lock().unwrap().push(request);
            Box::pin(async {
                Ok(HttpResponse {
                    status: 200,
                    content_type: Some("image/jpeg".into()),
                    headers: Vec::new(),
                    body: vec![1, 2, 3],
                })
            })
        }
    }

    #[tokio::test]
    async fn adds_cookie_referer_and_user_agent() {
        let inner = Arc::new(RecordingClient::default());
        let cookies = Arc::new(StaticCookieProvider::new(Some("sessionid=abc".into())));
        let client = CookieHttpClient::new(inner.clone(), cookies);
        let response = client
            .get(HttpRequest::new("https://p3.douyinpic.com/a.jpeg"))
            .await
            .unwrap();
        assert_eq!(response.status, 200);
        let request = inner.requests.lock().unwrap()[0].clone();
        let header = |name: &str| {
            request
                .headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        };
        assert_eq!(header("cookie").as_deref(), Some("sessionid=abc"));
        assert_eq!(header("referer").as_deref(), Some(DEFAULT_REFERER));
        assert!(header("user-agent").unwrap().contains("Edg/"));
    }

    #[tokio::test]
    async fn fixed_cookie_never_goes_to_unrelated_host() {
        let inner = Arc::new(RecordingClient::default());
        let cookies = Arc::new(StaticCookieProvider::new(Some("sessionid=abc".into())));
        let client = CookieHttpClient::new(inner.clone(), cookies);
        client
            .get(HttpRequest::new("https://evil.example/a"))
            .await
            .unwrap();
        assert!(inner.requests.lock().unwrap()[0]
            .headers
            .iter()
            .all(|(key, _)| !key.eq_ignore_ascii_case("cookie")));
    }

    #[tokio::test]
    async fn explicit_headers_win_and_missing_cookies_are_fine() {
        let inner = Arc::new(RecordingClient::default());
        let cookies = Arc::new(StaticCookieProvider::new(None));
        let client = CookieHttpClient::new(inner.clone(), cookies);
        client
            .get(
                HttpRequest::new("https://p3.douyinpic.com/a.jpeg")
                    .header("Referer", "https://example.com/"),
            )
            .await
            .unwrap();
        let request = inner.requests.lock().unwrap()[0].clone();
        assert!(request
            .headers
            .iter()
            .all(|(key, _)| !key.eq_ignore_ascii_case("cookie")));
        assert_eq!(
            request
                .headers
                .iter()
                .filter(|(key, _)| key.eq_ignore_ascii_case("referer"))
                .count(),
            1
        );
    }
}
