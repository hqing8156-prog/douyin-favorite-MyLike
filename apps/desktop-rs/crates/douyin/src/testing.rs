//! `FakeHost` / `FakeHostFactory` for engine unit tests without WebView2.

use crate::engine::{HostFactory, HostKind, PageEvent, PageHost};
use crate::page_request::{parse_engine_script_request, parse_poll_script_id};
use crate::page_state::PageState;
use crate::BoxFuture;
use base64::Engine as Base64Engine;
use mylike_core::AppError;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
pub enum FakeReply {
    Immediate {
        status: u16,
        body: String,
        after_page_state: Option<PageState>,
    },
    Hang,
    SlotError(String),
    StartError(AppError),
}

#[derive(Debug, Clone)]
pub enum FakeFetchReply {
    Bytes {
        status: u16,
        content_type: Option<String>,
        bytes: Vec<u8>,
    },
    SlotError(String),
    StartError(AppError),
    Hang,
}

struct FakeShared {
    plans: Mutex<HashMap<String, VecDeque<FakeReply>>>,
    fetch_replies: Mutex<VecDeque<FakeFetchReply>>,
    fail_loads: Mutex<Vec<(String, AppError)>>,
    page_states: Mutex<HashMap<String, Arc<Mutex<PageState>>>>,
}

#[derive(Clone)]
pub struct CreatedHost {
    pub account_id: String,
    pub profile_dir: PathBuf,
    pub kind: HostKind,
    pub host: Arc<FakeHost>,
}

struct HostState {
    current_url: String,
    loaded_urls: Vec<String>,
    visible: bool,
    closed: bool,
    slots: HashMap<String, Value>,
    in_flight: Vec<String>,
    event_handler: Option<Arc<dyn Fn(PageEvent) + Send + Sync>>,
    show_count: usize,
    hide_count: usize,
    focus_count: usize,
    abort_calls: usize,
    clear_data_calls: usize,
    clear_cache_calls: usize,
    eval_count: usize,
    request_calls: usize,
}

pub struct FakeHost {
    pub account_id: String,
    pub kind: HostKind,
    profile_dir: PathBuf,
    shared: Arc<FakeShared>,
    page_state: Arc<Mutex<PageState>>,
    state: Mutex<HostState>,
}

impl FakeHost {
    fn lock(&self) -> std::sync::MutexGuard<'_, HostState> {
        self.state.lock().unwrap()
    }
    pub fn page_state_handle(&self) -> Arc<Mutex<PageState>> {
        self.page_state.clone()
    }
    pub fn set_page_state(&self, state: PageState) {
        *self.page_state.lock().unwrap() = state;
    }
    pub fn emit_event(&self, event: PageEvent) {
        let handler = self.lock().event_handler.clone();
        if let Some(handler) = handler {
            handler(event);
        }
    }
    pub fn loaded_urls(&self) -> Vec<String> {
        self.lock().loaded_urls.clone()
    }
    pub fn show_count(&self) -> usize {
        self.lock().show_count
    }
    pub fn hide_count(&self) -> usize {
        self.lock().hide_count
    }
    pub fn focus_count(&self) -> usize {
        self.lock().focus_count
    }
    pub fn abort_calls(&self) -> usize {
        self.lock().abort_calls
    }
    pub fn clear_data_calls(&self) -> usize {
        self.lock().clear_data_calls
    }
    pub fn clear_cache_calls(&self) -> usize {
        self.lock().clear_cache_calls
    }
    pub fn eval_count(&self) -> usize {
        self.lock().eval_count
    }
    pub fn request_calls(&self) -> usize {
        self.lock().request_calls
    }
    fn handle_eval(&self, script: &str) -> Result<Value, AppError> {
        self.lock().eval_count += 1;
        if script.contains("inspectPageState") {
            let state = *self.page_state.lock().unwrap();
            return Ok(json!({ "ready": state.ready, "captcha": state.captcha }));
        }
        if script.contains("typeof globalThis.__mylikeAbort === 'function'") {
            let mut guard = self.lock();
            guard.abort_calls += 1;
            let in_flight: Vec<String> = guard.in_flight.drain(..).collect();
            for id in in_flight {
                guard
                    .slots
                    .insert(id.clone(), json!({ "id": id, "error": "TIMEOUT" }));
            }
            return Ok(json!("aborted"));
        }
        if let Some(request) = parse_engine_script_request(script) {
            self.lock().request_calls += 1;
            let plan = {
                let mut plans = self.shared.plans.lock().unwrap();
                plans
                    .get_mut(&self.account_id)
                    .and_then(|queue| queue.pop_front())
            };
            let plan = plan.unwrap_or(FakeReply::Immediate {
                status: 200,
                body: "{\"status_code\":0}".to_string(),
                after_page_state: None,
            });
            let id = request.id.clone();
            return match plan {
                FakeReply::Immediate {
                    status,
                    body,
                    after_page_state,
                } => {
                    if let Some(state) = after_page_state {
                        *self.page_state.lock().unwrap() = state;
                    }
                    self.lock().slots.insert(
                        id.clone(),
                        json!({ "id": id, "status": status, "body": body }),
                    );
                    Ok(json!("started"))
                }
                FakeReply::Hang => {
                    self.lock().in_flight.push(id);
                    Ok(json!("started"))
                }
                FakeReply::SlotError(name) => {
                    self.lock()
                        .slots
                        .insert(id.clone(), json!({ "id": id, "error": name }));
                    Ok(json!("started"))
                }
                FakeReply::StartError(error) => Err(error),
            };
        }
        if let Some(fetch_request) = parse_marker(script, "const __mylikeFetch = ") {
            let id = fetch_request["id"].as_str().unwrap_or("").to_string();
            let plan = self
                .shared
                .fetch_replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(FakeFetchReply::Bytes {
                    status: 200,
                    content_type: Some("application/octet-stream".into()),
                    bytes: Vec::new(),
                });
            return match plan {
                FakeFetchReply::Bytes {
                    status,
                    content_type,
                    bytes,
                } => {
                    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                    self.lock().slots.insert(
                        id.clone(),
                        json!({
                            "id": id,
                            "status": status,
                            "contentType": content_type,
                            "base64": encoded
                        }),
                    );
                    Ok(json!("started"))
                }
                FakeFetchReply::SlotError(name) => {
                    self.lock()
                        .slots
                        .insert(id.clone(), json!({ "id": id, "error": name }));
                    Ok(json!("started"))
                }
                FakeFetchReply::StartError(error) => Err(error),
                FakeFetchReply::Hang => {
                    self.lock().in_flight.push(id);
                    Ok(json!("started"))
                }
            };
        }
        if script.contains("if (s) delete s[") {
            if let Some(id) = parse_poll_script_id(script) {
                self.lock().slots.remove(&id);
            }
            return Ok(json!(true));
        }
        if script.contains("const s = globalThis.__mylike;") {
            if let Some(id) = parse_poll_script_id(script) {
                let value = self.lock().slots.get(&id).cloned().unwrap_or(Value::Null);
                return Ok(value);
            }
            return Ok(Value::Null);
        }
        Ok(Value::Null)
    }
}

impl PageHost for FakeHost {
    fn eval<'a>(&'a self, script: &'a str) -> BoxFuture<'a, Result<Value, AppError>> {
        let result = self.handle_eval(script);
        Box::pin(async move { result })
    }
    fn load<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let failure = {
            let mut fails = self.shared.fail_loads.lock().unwrap();
            fails
                .iter()
                .position(|(pattern, _)| pattern == url || pattern == "*")
                .map(|index| fails.remove(index).1)
        };
        if let Some(error) = failure {
            return Box::pin(async move { Err(error) });
        }
        let mut guard = self.lock();
        guard.current_url = url.to_string();
        guard.loaded_urls.push(url.to_string());
        Box::pin(async move { Ok(()) })
    }
    fn current_url(&self) -> String {
        self.lock().current_url.clone()
    }
    fn show(&self) {
        let mut guard = self.lock();
        guard.visible = true;
        guard.show_count += 1;
    }
    fn hide(&self) {
        let mut guard = self.lock();
        guard.visible = false;
        guard.hide_count += 1;
    }
    fn focus(&self) {
        self.lock().focus_count += 1;
    }
    fn close(&self) {
        let mut guard = self.lock();
        guard.closed = true;
        guard.visible = false;
    }
    fn is_closed(&self) -> bool {
        self.lock().closed
    }
    fn is_visible(&self) -> bool {
        self.lock().visible
    }
    fn clear_data(&self) -> BoxFuture<'_, Result<(), AppError>> {
        self.lock().clear_data_calls += 1;
        self.lock().slots.clear();
        Box::pin(async move { Ok(()) })
    }
    fn clear_cache(&self) -> BoxFuture<'_, Result<(), AppError>> {
        self.lock().clear_cache_calls += 1;
        Box::pin(async move { Ok(()) })
    }
    fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }
    fn set_event_handler(&self, handler: Arc<dyn Fn(PageEvent) + Send + Sync>) {
        self.lock().event_handler = Some(handler);
    }
}

pub struct FakeHostFactory {
    shared: Arc<FakeShared>,
    hosts: Mutex<Vec<Arc<FakeHost>>>,
    created: Mutex<Vec<CreatedHost>>,
    create_errors: Mutex<VecDeque<AppError>>,
}

impl Default for FakeHostFactory {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeHostFactory {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(FakeShared {
                plans: Mutex::new(HashMap::new()),
                fetch_replies: Mutex::new(VecDeque::new()),
                fail_loads: Mutex::new(Vec::new()),
                page_states: Mutex::new(HashMap::new()),
            }),
            hosts: Mutex::new(Vec::new()),
            created: Mutex::new(Vec::new()),
            create_errors: Mutex::new(VecDeque::new()),
        }
    }
    pub fn push_reply(&self, account_id: &str, reply: FakeReply) {
        self.shared
            .plans
            .lock()
            .unwrap()
            .entry(account_id.to_string())
            .or_default()
            .push_back(reply);
    }
    pub fn push_fetch_reply(&self, reply: FakeFetchReply) {
        self.shared.fetch_replies.lock().unwrap().push_back(reply);
    }
    pub fn push_create_error(&self, error: AppError) {
        self.create_errors.lock().unwrap().push_back(error);
    }
    pub fn fail_next_load(&self, url: &str, error: AppError) {
        self.shared
            .fail_loads
            .lock()
            .unwrap()
            .push((url.to_string(), error));
    }
    pub fn page_state_handle(&self, account_id: &str) -> Arc<Mutex<PageState>> {
        let mut map = self.shared.page_states.lock().unwrap();
        map.entry(account_id.to_string())
            .or_insert_with(|| {
                Arc::new(Mutex::new(PageState {
                    ready: true,
                    captcha: false,
                }))
            })
            .clone()
    }
    pub fn set_page_state(&self, account_id: &str, state: PageState) {
        *self.page_state_handle(account_id).lock().unwrap() = state;
    }
    pub fn hosts(&self) -> Vec<Arc<FakeHost>> {
        self.hosts.lock().unwrap().clone()
    }
    pub fn created(&self) -> Vec<CreatedHost> {
        self.created.lock().unwrap().clone()
    }
    pub fn last_host(&self, account_id: &str) -> Option<Arc<FakeHost>> {
        self.hosts
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|host| host.account_id == account_id)
            .cloned()
    }
}

impl HostFactory for FakeHostFactory {
    fn create<'a>(
        &'a self,
        account_id: &'a str,
        profile_dir: &'a Path,
        kind: HostKind,
    ) -> BoxFuture<'a, Result<Arc<dyn PageHost>, AppError>> {
        let error = self.create_errors.lock().unwrap().pop_front();
        if let Some(error) = error {
            return Box::pin(async move { Err(error) });
        }
        let page_state = self.page_state_handle(account_id);
        let host = Arc::new(FakeHost {
            account_id: account_id.to_string(),
            kind,
            profile_dir: profile_dir.to_path_buf(),
            shared: self.shared.clone(),
            page_state,
            state: Mutex::new(HostState {
                current_url: "about:blank".to_string(),
                loaded_urls: Vec::new(),
                visible: false,
                closed: false,
                slots: HashMap::new(),
                in_flight: Vec::new(),
                event_handler: None,
                show_count: 0,
                hide_count: 0,
                focus_count: 0,
                abort_calls: 0,
                clear_data_calls: 0,
                clear_cache_calls: 0,
                eval_count: 0,
                request_calls: 0,
            }),
        });
        self.hosts.lock().unwrap().push(host.clone());
        self.created.lock().unwrap().push(CreatedHost {
            account_id: account_id.to_string(),
            profile_dir: profile_dir.to_path_buf(),
            kind,
            host: host.clone(),
        });
        let trait_host: Arc<dyn PageHost> = host;
        Box::pin(async move { Ok(trait_host) })
    }
}

fn parse_marker(script: &str, marker: &str) -> Option<Value> {
    let index = script.find(marker)?;
    let rest = &script[index + marker.len()..];
    let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
    stream.next()?.ok()
}
