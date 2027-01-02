//! Page request operations and the in-page request script (`douyin/page-request.ts`).

use crate::json::jsonbig_parse;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Operation {
    #[serde(rename = "self")]
    SelfProfile,
    #[serde(rename = "likes")]
    Likes,
    #[serde(rename = "detail")]
    Detail,
    #[serde(rename = "favorites")]
    Favorites,
    #[serde(rename = "folders")]
    Folders,
    #[serde(rename = "folderItems")]
    FolderItems,
    #[serde(rename = "mixList")]
    MixList,
    #[serde(rename = "mixItems")]
    MixItems,
    #[serde(rename = "comments")]
    Comments,
    #[serde(rename = "commentReplies")]
    CommentReplies,
    #[serde(rename = "danmaku")]
    Danmaku,
    #[serde(rename = "unlike")]
    Unlike,
    #[serde(rename = "favoriteRemove")]
    FavoriteRemove,
    #[serde(rename = "favoriteAdd")]
    FavoriteAdd,
    #[serde(rename = "favoriteFolderAdd")]
    FavoriteFolderAdd,
    #[serde(rename = "favoriteFolderRemove")]
    FavoriteFolderRemove,
    #[serde(rename = "favoriteFolderCreate")]
    FavoriteFolderCreate,
}

pub const READ_OPERATIONS: &[Operation] = &[
    Operation::SelfProfile,
    Operation::Likes,
    Operation::Detail,
    Operation::Favorites,
    Operation::Folders,
    Operation::FolderItems,
    Operation::MixList,
    Operation::MixItems,
    Operation::Comments,
    Operation::CommentReplies,
    Operation::Danmaku,
];

pub const WRITE_OPERATIONS: &[Operation] = &[
    Operation::Unlike,
    Operation::FavoriteRemove,
    Operation::FavoriteAdd,
    Operation::FavoriteFolderAdd,
    Operation::FavoriteFolderRemove,
    Operation::FavoriteFolderCreate,
];

impl Operation {
    pub fn as_str(&self) -> &'static str {
        match self {
            Operation::SelfProfile => "self",
            Operation::Likes => "likes",
            Operation::Detail => "detail",
            Operation::Favorites => "favorites",
            Operation::Folders => "folders",
            Operation::FolderItems => "folderItems",
            Operation::MixList => "mixList",
            Operation::MixItems => "mixItems",
            Operation::Comments => "comments",
            Operation::CommentReplies => "commentReplies",
            Operation::Danmaku => "danmaku",
            Operation::Unlike => "unlike",
            Operation::FavoriteRemove => "favoriteRemove",
            Operation::FavoriteAdd => "favoriteAdd",
            Operation::FavoriteFolderAdd => "favoriteFolderAdd",
            Operation::FavoriteFolderRemove => "favoriteFolderRemove",
            Operation::FavoriteFolderCreate => "favoriteFolderCreate",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        READ_OPERATIONS
            .iter()
            .chain(WRITE_OPERATIONS.iter())
            .copied()
            .find(|op| op.as_str() == value)
    }
    pub fn is_write(&self) -> bool {
        WRITE_OPERATIONS.contains(self)
    }
}

impl std::fmt::Display for Operation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

pub fn is_write_operation(operation: Operation) -> bool {
    operation.is_write()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageRequest {
    pub id: String,
    pub operation: Operation,
    pub parameters: BTreeMap<String, String>,
    pub timeout: u64,
}

impl PageRequest {
    pub fn new(
        id: impl Into<String>,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        timeout: u64,
    ) -> Self {
        Self {
            id: id.into(),
            operation,
            parameters,
            timeout,
        }
    }
    pub fn param(&self, key: &str) -> Option<&str> {
        self.parameters.get(key).map(String::as_str)
    }
}

/// Source of `requestInPage` executed in the page's MAIN world. It must not
/// capture imports, Node objects, IPC, or application services.
pub const REQUEST_IN_PAGE_JS: &str = include_str!("js/request_in_page.js");

/// `serializeForScript(value)`: JSON stringify with HTML/line-separator escaping.
pub fn serialize_for_script(value: &Value) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "null".to_string())
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

pub fn request_to_value(request: &PageRequest) -> Value {
    serde_json::to_value(request).unwrap_or(Value::Null)
}

/// Pure in-page script matching TS `buildPageScript` (returns the request Promise).
pub fn build_page_script(request: &PageRequest) -> String {
    let function = REQUEST_IN_PAGE_JS.trim_end();
    let args = serialize_for_script(&request_to_value(request));
    format!("({function})({args})")
}

/// Engine protocol script: synchronously returns `'started'`, asynchronously
/// writes the reply into `window.__mylike[requestId]`; `window.__mylikeAbort()`
/// settles the current slot with `TIMEOUT` even when page `fetch` never settles.
pub fn build_engine_script(request: &PageRequest) -> String {
    let function = REQUEST_IN_PAGE_JS.trim_end();
    let args = serialize_for_script(&request_to_value(request));
    format!(
        "(() => {{\n\
         const __mylikeRequest = {args};\n\
         const slots = (globalThis.__mylike = globalThis.__mylike || {{}});\n\
         const key = __mylikeRequest.id;\n\
         let settled = false;\n\
         const finish = (result) => {{ if (!settled) {{ settled = true; slots[key] = result; }} }};\n\
         const abort = () => {{\n\
           try {{ const controllers = globalThis.__mylikeRequests; const c = controllers && controllers.get ? controllers.get(key) : null; if (c) c.abort(); }} catch (e) {{}}\n\
           finish({{ id: key, error: 'TIMEOUT' }});\n\
         }};\n\
         globalThis.__mylikeAbort = abort;\n\
         globalThis.__mylikeAborts = globalThis.__mylikeAborts || {{}};\n\
         globalThis.__mylikeAborts[key] = abort;\n\
         const timer = setTimeout(() => abort(), __mylikeRequest.timeout);\n\
         Promise.resolve(({function})(__mylikeRequest)).then(\n\
           (result) => {{ clearTimeout(timer); finish(result); }},\n\
           () => {{ clearTimeout(timer); finish({{ id: key, error: 'NETWORK_ERROR' }}); }}\n\
         );\n\
         return 'started';\n\
         }})()"
    )
}

pub fn poll_slot_script(id: &str) -> String {
    format!(
        "(() => {{ const s = globalThis.__mylike; return (s && s[{}]) || null; }})()",
        serialize_for_script(&Value::String(id.to_string()))
    )
}

pub fn delete_slot_script(id: &str) -> String {
    format!(
        "(() => {{ const s = globalThis.__mylike; if (s) delete s[{}]; return true; }})()",
        serialize_for_script(&Value::String(id.to_string()))
    )
}

pub const ABORT_SCRIPT: &str =
    "(() => { if (typeof globalThis.__mylikeAbort === 'function') { globalThis.__mylikeAbort(); return 'aborted'; } return 'none'; })()";

/// Parse the request object embedded by [`build_engine_script`] (used by FakeHost).
pub fn parse_engine_script_request(script: &str) -> Option<PageRequest> {
    let marker = "const __mylikeRequest = ";
    let index = script.find(marker)?;
    let rest = &script[index + marker.len()..];
    let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
    let value = stream.next()?.ok()?;
    let request: PageRequest = serde_json::from_value(value).ok()?;
    // Validate the JSON matches our operation names.
    Operation::parse(request.operation.as_str())?;
    Some(request)
}

/// Parse the request id embedded in a poll script (used by FakeHost).
pub fn parse_poll_script_id(script: &str) -> Option<String> {
    let marker = "s[";
    let index = script.find(marker)?;
    let rest = &script[index + marker.len()..];
    let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
    let value = stream.next()?.ok()?;
    value.as_str().map(str::to_string)
}

#[allow(dead_code)]
pub fn parse_body_as_object(body: &str) -> Option<Map<String, Value>> {
    jsonbig_parse(body)
        .ok()
        .and_then(|v| v.as_object().cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialize_for_script_escapes_hostile_characters() {
        let value = Value::String("');globalThis.injected=true;//</script>\u{2028}".into());
        let out = serialize_for_script(&value);
        assert!(!out.contains('<'));
        assert!(!out.contains('\u{2028}'));
        assert!(out.contains("\\u003c/script>"));
    }

    #[test]
    fn operation_names_and_write_split() {
        assert_eq!(Operation::parse("self"), Some(Operation::SelfProfile));
        assert_eq!(
            Operation::parse("commentReplies"),
            Some(Operation::CommentReplies)
        );
        assert!(Operation::FavoriteAdd.is_write());
        assert!(!Operation::Detail.is_write());
        assert_eq!(Operation::parse("nope"), None);
    }

    #[test]
    fn engine_script_roundtrips_request_for_fake_host() {
        let mut params = BTreeMap::new();
        params.insert("max_cursor".into(), "10".into());
        let request = PageRequest::new("req-1", Operation::Likes, params, 12_000);
        let script = build_engine_script(&request);
        assert!(script.contains("return 'started'"));
        let parsed = parse_engine_script_request(&script).unwrap();
        assert_eq!(parsed, request);
        let poll = poll_slot_script("req-1");
        assert_eq!(parse_poll_script_id(&poll).as_deref(), Some("req-1"));
    }
}
