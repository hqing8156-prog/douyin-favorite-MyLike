//! `douyin/mix-link.ts`: collection link / share text classification.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum MixLink {
    #[serde(rename = "mix")]
    Mix {
        #[serde(rename = "mixId")]
        mix_id: String,
    },
    #[serde(rename = "favoriteMixes")]
    FavoriteMixes,
    #[serde(rename = "work")]
    Work {
        #[serde(rename = "workId")]
        work_id: String,
    },
    #[serde(rename = "short")]
    Short { url: String },
    #[serde(rename = "invalid")]
    Invalid { reason: String },
}

impl MixLink {
    pub fn is_invalid(&self) -> bool {
        matches!(self, MixLink::Invalid { .. })
    }
    pub fn is_short(&self) -> bool {
        matches!(self, MixLink::Short { .. })
    }
    pub fn kind(&self) -> &'static str {
        match self {
            MixLink::Mix { .. } => "mix",
            MixLink::FavoriteMixes => "favoriteMixes",
            MixLink::Work { .. } => "work",
            MixLink::Short { .. } => "short",
            MixLink::Invalid { .. } => "invalid",
        }
    }
}

const URL_PATTERN: &str = r#"(?i)https?://[^\s"'<>，。！？；：、（）()【】《》]+"#;
const BARE_URL_PATTERN: &str =
    r#"(?i)(?:www\.|v\.)?(?:douyin\.com|iesdouyin\.com)/[^\s"'<>，。！？；：、（）()【】《》]+"#;
const MIX_ID_PATTERN: &str = r#"^\d{8,30}$"#;
const MIX_PATH_PATTERN: &str = r#"(?i)(?:^|/)(?:collection|collections|mix/detail|share/mix/detail|share/collection)/(\d{8,30})(?:/|$)"#;
const WORK_PATH_PATTERN: &str =
    r#"(?i)(?:^|/)(?:video|note|share/video|share/note)/(\d{8,30})(?:/|$)"#;
const FAVORITE_PAGE_PATH: &str = r#"^/user/(?:self|[A-Za-z0-9_-]{8,200})/?$"#;
const MIX_QUERY_KEYS: &[&str] = &["mix_id", "mixId", "collection_id", "collectionId"];
const WORK_QUERY_KEYS: &[&str] = &["modal_id", "aweme_id", "item_id"];

const MAX_REDIRECTS: usize = 6;

fn regex(pattern: &'static str) -> &'static Regex {
    static CACHE: OnceLock<
        std::sync::Mutex<std::collections::HashMap<&'static str, &'static Regex>>,
    > = OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = cache.lock().unwrap();
    if let Some(found) = guard.get(pattern) {
        return found;
    }
    let compiled: &'static Regex =
        Box::leak(Box::new(Regex::new(pattern).expect("valid static regex")));
    guard.insert(pattern, compiled);
    compiled
}

pub fn is_douyin_host(host: &str) -> bool {
    let value = host.to_ascii_lowercase();
    value == "douyin.com"
        || value.ends_with(".douyin.com")
        || value == "iesdouyin.com"
        || value.ends_with(".iesdouyin.com")
}

fn decode_uri_component_safe(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return value.to_string();
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            let Some(byte) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) else {
                return value.to_string();
            };
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| value.to_string())
}

fn query_value(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn mix_id_from_url(url: &Url) -> Option<String> {
    for key in MIX_QUERY_KEYS {
        if let Some(value) = query_value(url, key) {
            if regex(MIX_ID_PATTERN).is_match(&value) {
                return Some(value);
            }
        }
    }
    let path = decode_uri_component_safe(url.path());
    regex(MIX_PATH_PATTERN)
        .captures(&path)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn work_id_from_url(url: &Url) -> Option<String> {
    for key in WORK_QUERY_KEYS {
        if let Some(value) = query_value(url, key) {
            if regex(MIX_ID_PATTERN).is_match(&value) {
                return Some(value);
            }
        }
    }
    let path = decode_uri_component_safe(url.path());
    regex(WORK_PATH_PATTERN)
        .captures(&path)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn is_favorite_mixes_page(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "douyin.com" && host != "www.douyin.com" {
        return false;
    }
    if !regex(FAVORITE_PAGE_PATH).is_match(url.path()) {
        return false;
    }
    query_value(url, "showTab").as_deref() == Some("favorite_collection")
}

fn classify_url(raw: &str) -> MixLink {
    let url = match Url::parse(raw) {
        Ok(url) => url,
        Err(_) => {
            return MixLink::Invalid {
                reason: "链接格式不正确，请粘贴完整的抖音链接。".to_string(),
            }
        }
    };
    if url.scheme() != "https" && url.scheme() != "http" {
        return MixLink::Invalid {
            reason: "仅支持 http 或 https 链接。".to_string(),
        };
    }
    let host = url.host_str().unwrap_or("").to_string();
    if !is_douyin_host(&host) {
        return MixLink::Invalid {
            reason: "仅支持抖音链接，请粘贴抖音合集页链接或分享文本。".to_string(),
        };
    }
    if let Some(mix_id) = mix_id_from_url(&url) {
        return MixLink::Mix { mix_id };
    }
    if is_favorite_mixes_page(&url) {
        return MixLink::FavoriteMixes;
    }
    if host.eq_ignore_ascii_case("v.douyin.com") {
        return MixLink::Short {
            url: url.to_string(),
        };
    }
    if let Some(work_id) = work_id_from_url(&url) {
        return MixLink::Work { work_id };
    }
    MixLink::Invalid {
        reason: "这个链接不是抖音合集或收藏页，请打开合集页面复制链接，或粘贴“我的主页 → 收藏”页地址栏链接。"
            .to_string(),
    }
}

/// Extracts and classifies the collection link contained in pasted text.
pub fn parse_mix_link(text: &str) -> MixLink {
    let mut matches: Vec<String> = regex(URL_PATTERN)
        .find_iter(text)
        .map(|m| m.as_str().to_string())
        .collect();
    if matches.is_empty() {
        matches = regex(BARE_URL_PATTERN)
            .find_iter(text)
            .map(|m| format!("https://{}", m.as_str()))
            .collect();
    }
    if matches.is_empty() {
        return MixLink::Invalid {
            reason: "没有找到链接，请粘贴抖音合集链接、收藏页链接或分享文本。".to_string(),
        };
    }
    let mut last = MixLink::Invalid {
        reason: "没有找到抖音合集链接。".to_string(),
    };
    for candidate in matches {
        let parsed = classify_url(&candidate);
        if !parsed.is_invalid() {
            return parsed;
        }
        last = parsed;
    }
    last
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShortLinkResponse {
    pub status: u16,
    pub location: Option<String>,
    pub url: String,
}

/// Short-link resolver used by `favorite-actions`.
///
/// `Send + Sync` so the service that owns an `Arc<dyn ShortLinkFetcher>` can be
/// shared across `tokio` tasks (S5's `AppState` requires it).
pub trait ShortLinkFetcher: Send + Sync {
    /// Fetch without automatically following redirects (`follow = false` for
    /// `redirect: 'manual'`, `true` for `redirect: 'follow'`). The response URL
    /// is the final URL after any redirects the transport followed.
    fn fetch(&self, url: &str, follow: bool) -> Result<ShortLinkResponse, String>;
}

impl<F> ShortLinkFetcher for F
where
    F: Fn(&str, bool) -> Result<ShortLinkResponse, String> + Send + Sync,
{
    fn fetch(&self, url: &str, follow: bool) -> Result<ShortLinkResponse, String> {
        self(url, follow)
    }
}

/// Follows a `v.douyin.com` short link's redirects (only Douyin hosts) and
/// classifies the resulting collection / work link.
pub fn resolve_mix_short_link(short_url: &str, fetcher: &dyn ShortLinkFetcher) -> MixLink {
    let mut current = short_url.to_string();
    for _hop in 0..MAX_REDIRECTS {
        let response = match fetcher.fetch(&current, false) {
            Ok(response) => response,
            Err(_) => {
                return MixLink::Invalid {
                    reason: "短链接无法访问，请检查网络后重试，或直接粘贴合集页链接。".to_string(),
                }
            }
        };
        let location = response.location.clone().filter(|value| !value.is_empty());
        if (300..400).contains(&response.status) && location.is_some() {
            let next = match Url::parse(&current)
                .ok()
                .and_then(|base| base.join(location.as_deref().unwrap()).ok())
            {
                Some(next) => next,
                None => {
                    return MixLink::Invalid {
                        reason: "短链接跳转地址无效，请直接粘贴合集页链接。".to_string(),
                    }
                }
            };
            if !is_douyin_host(next.host_str().unwrap_or("")) {
                return MixLink::Invalid {
                    reason: "短链接跳转到了非抖音页面，已停止解析。".to_string(),
                };
            }
            current = next.to_string();
            let parsed = classify_url(&current);
            if !parsed.is_short() {
                return parsed;
            }
            continue;
        }
        // Some network stacks follow redirects despite manual mode or omit the
        // location header; a follow request then exposes the final URL instead.
        if !response.url.is_empty() && response.url != current {
            let parsed = classify_url(&response.url);
            if !parsed.is_short() {
                return parsed;
            }
        }
        if (300..400).contains(&response.status) {
            if let Ok(followed) = fetcher.fetch(&current, true) {
                if !followed.url.is_empty() && followed.url != current {
                    let parsed = classify_url(&followed.url);
                    if !parsed.is_short() {
                        return parsed;
                    }
                }
            }
        }
        break;
    }
    MixLink::Invalid {
        reason: "短链接没有指向抖音合集，请打开合集页面复制地址栏链接后再试。".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn url_of(link: &MixLink) -> Option<String> {
        match link {
            MixLink::Short { url } => Some(url.clone()),
            _ => None,
        }
    }

    #[test]
    fn parses_collection_links_and_share_text() {
        for link in [
            "https://www.douyin.com/collection/7300000000000000001",
            "https://www.douyin.com/user/MS4wLjABAAAAabc/collection/7300000000000000001?from_tab=collection",
            "https://www.iesdouyin.com/share/mix/detail/7300000000000000001/?region=CN",
            "https://www.douyin.com/share/collection/7300000000000000001/",
        ] {
            assert_eq!(
                parse_mix_link(link),
                MixLink::Mix {
                    mix_id: "7300000000000000001".into()
                },
                "{link}"
            );
        }
        assert_eq!(
            parse_mix_link(
                "8.97 复制打开抖音，看看【他的合集】 https://www.douyin.com/collection/7300000000000000001 复制此链接"
            ),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
        assert_eq!(
            parse_mix_link("https://www.douyin.com/collection?mix_id=7300000000000000001"),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
    }

    #[test]
    fn short_and_invalid_links() {
        assert_eq!(
            url_of(&parse_mix_link("https://v.douyin.com/iRNBho6u/")).as_deref(),
            Some("https://v.douyin.com/iRNBho6u/")
        );
        for bad in [
            "",
            "没有链接的文本",
            "https://example.com/collection/7300000000000000001",
        ] {
            assert!(parse_mix_link(bad).is_invalid(), "{bad}");
        }
    }

    #[test]
    fn favorite_mixes_page_and_bare_hosts() {
        assert_eq!(
            parse_mix_link("https://www.douyin.com/user/self?showSubTab=compilation&showTab=favorite_collection"),
            MixLink::FavoriteMixes
        );
        assert_eq!(
            parse_mix_link("https://www.douyin.com/user/self?showTab=favorite_collection"),
            MixLink::FavoriteMixes
        );
        assert_eq!(
            parse_mix_link("www.douyin.com/user/self?showTab=favorite_collection"),
            MixLink::FavoriteMixes
        );
        assert!(parse_mix_link(
            "https://example.com/user/self?showSubTab=compilation&showTab=favorite_collection"
        )
        .is_invalid());
    }

    #[test]
    fn work_links_and_mix_precedence() {
        for link in [
            "https://www.douyin.com/video/7339921738781723958",
            "https://www.douyin.com/note/7339921738781723958?from=web",
            "https://www.douyin.com/user/self?modal_id=7339921738781723958&showSubTab=compilation",
            "https://www.iesdouyin.com/share/video/7339921738781723958/",
        ] {
            assert_eq!(
                parse_mix_link(link),
                MixLink::Work {
                    work_id: "7339921738781723958".into()
                }
            );
        }
        assert_eq!(
            parse_mix_link(
                "https://www.douyin.com/video/7339921738781723958?mix_id=7300000000000000001"
            ),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
    }

    #[test]
    fn resolves_short_link_redirects() {
        let visited = std::sync::Mutex::new(Vec::new());
        let fetcher = |input: &str, _follow: bool| {
            visited.lock().unwrap().push(input.to_string());
            if visited.lock().unwrap().len() == 1 {
                Ok(ShortLinkResponse {
                    status: 302,
                    location: Some(
                        "https://www.iesdouyin.com/share/collection/7300000000000000001/".into(),
                    ),
                    url: String::new(),
                })
            } else {
                Ok(ShortLinkResponse {
                    status: 200,
                    location: None,
                    url: String::new(),
                })
            }
        };
        assert_eq!(
            resolve_mix_short_link("https://v.douyin.com/iRNBho6u/", &fetcher),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
        assert_eq!(visited.lock().unwrap().len(), 1);
        let external = |_url: &str, _follow: bool| {
            Ok(ShortLinkResponse {
                status: 302,
                location: Some("https://evil.example.com/collection/7300000000000000001".into()),
                url: String::new(),
            })
        };
        assert!(resolve_mix_short_link("https://v.douyin.com/x/", &external).is_invalid());
        let video = |_url: &str, _follow: bool| {
            Ok(ShortLinkResponse {
                status: 302,
                location: Some("https://www.iesdouyin.com/share/video/7300000000000000002/".into()),
                url: String::new(),
            })
        };
        assert_eq!(
            resolve_mix_short_link("https://v.douyin.com/x/", &video),
            MixLink::Work {
                work_id: "7300000000000000002".into()
            }
        );
        let loop_fetcher = |_url: &str, _follow: bool| {
            Ok(ShortLinkResponse {
                status: 302,
                location: Some("https://v.douyin.com/x/".into()),
                url: String::new(),
            })
        };
        assert!(resolve_mix_short_link("https://v.douyin.com/x/", &loop_fetcher).is_invalid());
    }

    #[test]
    fn follows_final_url_or_followed_request() {
        let followed = |_url: &str, _follow: bool| {
            Ok(ShortLinkResponse {
                status: 200,
                location: None,
                url: "https://www.douyin.com/collection/7300000000000000001".into(),
            })
        };
        assert_eq!(
            resolve_mix_short_link("https://v.douyin.com/x/", &followed),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
        let follow_calls = std::sync::atomic::AtomicUsize::new(0);
        let fetcher = |_url: &str, follow: bool| {
            if follow {
                follow_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(ShortLinkResponse {
                    status: 200,
                    location: None,
                    url: "https://www.douyin.com/collection/7300000000000000001".into(),
                })
            } else {
                Ok(ShortLinkResponse {
                    status: 302,
                    location: None,
                    url: String::new(),
                })
            }
        };
        assert_eq!(
            resolve_mix_short_link("https://v.douyin.com/x/", &fetcher),
            MixLink::Mix {
                mix_id: "7300000000000000001".into()
            }
        );
        assert_eq!(follow_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
