use super::*;
use crate::traits::{FakeCloud, FixedIdentity, RecordingSink, SystemClock};
use mylike_core::ResourceOrigin;
use std::sync::Mutex;

struct FakeLlm {
    requests: Mutex<Vec<LlmRequest>>,
    handler: Box<dyn Fn(&LlmRequest) -> Result<Value, AppError> + Send + Sync>,
}
impl FakeLlm {
    fn new(
        handler: impl Fn(&LlmRequest) -> Result<Value, AppError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        }
    }
    fn requests(&self) -> Vec<LlmRequest> {
        self.requests.lock().unwrap().clone()
    }
}
impl LlmClient for FakeLlm {
    fn request<'a>(&'a self, request: LlmRequest) -> BoxFuture<'a, Result<Value, AppError>> {
        self.requests.lock().unwrap().push(request.clone());
        Box::pin(async move { (self.handler)(&request) })
    }
}

#[derive(Default)]
struct FakeMedia {
    frames: Mutex<Vec<Result<VideoFrames, AppError>>>,
    audio: Mutex<Vec<Result<Vec<u8>, AppError>>>,
    frame_calls: Mutex<usize>,
    audio_calls: Mutex<usize>,
}
impl FakeMedia {
    fn fail_frame(error: AppError) -> Self {
        Self {
            frames: Mutex::new(vec![Err(error)]),
            ..Default::default()
        }
    }
    fn fallback_frame(reason: &str) -> Self {
        Self {
            frames: Mutex::new(vec![Ok(VideoFrames {
                frames: vec![vec![1, 2, 3]],
                fallback_reason: Some(reason.to_string()),
            })]),
            ..Default::default()
        }
    }
}
impl AiMedia for FakeMedia {
    fn video_frames<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Result<VideoFrames, AppError>> {
        *self.frame_calls.lock().unwrap() += 1;
        let mut frames = self.frames.lock().unwrap();
        let result = if frames.len() > 1 {
            frames.remove(0)
        } else {
            frames.first().cloned().unwrap_or(Ok(VideoFrames {
                frames: vec![vec![1, 2, 3]],
                fallback_reason: None,
            }))
        };
        Box::pin(async move { result })
    }
    fn audio<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Result<Vec<u8>, AppError>> {
        *self.audio_calls.lock().unwrap() += 1;
        let mut audio = self.audio.lock().unwrap();
        let result = if audio.len() > 1 {
            audio.remove(0)
        } else {
            audio.first().cloned().unwrap_or(Ok(vec![1, 2, 3]))
        };
        Box::pin(async move { result })
    }
}

struct TestStore(Arc<Mutex<mylike_storage::Storage>>);
impl Store for TestStore {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError> {
        self.0.lock().unwrap().call(method, input)
    }
}

struct Fixture {
    _root: tempfile::TempDir,
    store: Arc<Mutex<mylike_storage::Storage>>,
    cloud: Arc<FakeCloud>,
    sink: Arc<RecordingSink>,
    progress: Arc<Mutex<Vec<AiClassificationProgress>>>,
}
impl Fixture {
    fn new() -> Self {
        Self::with_folders(
            json!({ "status_code": 0, "collects_list": [{ "collects_id_str": "5", "collects_name": "旅行", "aweme_count": 0, "status": 1 }], "has_more": 0, "cursor": "0" }),
        )
    }
    fn with_folders(folders: Value) -> Self {
        let root = tempfile::Builder::new()
            .prefix("mylike-ai-classifier-")
            .tempdir()
            .unwrap();
        let mut storage =
            mylike_storage::Storage::open(root.path().join("db.sqlite"), ResourceOrigin::Scheme)
                .unwrap();
        storage
            .call("createAccount", json!({ "id": "a", "name": "账号 A" }))
            .unwrap();
        storage.call("bindAccount", json!({ "accountId": "a", "remoteId": "remote-a", "nickname": "账号 A", "avatarUrl": null })).unwrap();
        let cloud = Arc::new(FakeCloud::new());
        cloud.reply(Operation::Folders, folders);
        Self {
            _root: root,
            store: Arc::new(Mutex::new(storage)),
            cloud,
            sink: Arc::new(RecordingSink::new()),
            progress: Arc::new(Mutex::new(Vec::new())),
        }
    }
    fn preferences(&self, preferences: Value) {
        self.store
            .lock()
            .unwrap()
            .call("appPreferences", json!({ "preferences": preferences }))
            .unwrap();
    }
    fn seed(&self, works: &[Value]) {
        for work in works {
            self.store
                .lock()
                .unwrap()
                .call(
                    "favoriteConfirm",
                    json!({ "accountId": "a", "remoteId": "remote-a", "work": work }),
                )
                .unwrap();
        }
    }
    fn classifier(&self, llm: Arc<dyn LlmClient>, media: Arc<dyn AiMedia>) -> AiClassifier {
        let sink: Arc<dyn EventSink> = self.sink.clone();
        let identity: Arc<dyn Identity> = Arc::new(FixedIdentity::remote("a", "remote-a"));
        let clock: Arc<dyn Clock> = Arc::new(SystemClock);
        let progress = self.progress.clone();
        let store: Arc<dyn Store> = Arc::new(TestStore(self.store.clone()));
        AiClassifier::new(store, self.cloud.clone(), llm, media, identity, sink, clock)
            .with_progress(Arc::new(move |state| progress.lock().unwrap().push(state)))
    }
    fn cloud(&self, operation: Operation, value: Value) {
        self.cloud.reply(operation, value);
    }
}

fn work(id: &str, title: &str) -> Value {
    json!({ "id": id, "title": title, "author": "作者", "publishedAt": 1, "coverUrl": null, "mediaType": "video", "isLive": false })
}
fn chat(content: &str) -> Value {
    json!({ "choices": [{ "message": { "content": content } }] })
}
fn ids(set: &[&str]) -> HashSet<String> {
    set.iter().map(|s| s.to_string()).collect()
}
fn opts(folder_ids: &[&str], names: &[&str]) -> ClassificationOptions {
    ClassificationOptions {
        folder_ids: folder_ids.iter().map(|s| s.to_string()).collect(),
        create_ai_folders: !names.is_empty(),
        ai_folder_names: names.iter().map(|s| s.to_string()).collect(),
        source: None,
        only_unclassified: false,
    }
}

#[test]
fn normalizes_multiple_categories_and_invalid_assignments() {
    let value = json!({ "assignments": [
        { "workId": "1", "categories": ["旅行", "回忆", "旅行"] },
        { "workId": "1", "category": "回忆" }, { "workId": "2", "categories": ["  音乐   分享 "] },
        { "workId": "unknown", "categories": ["跳过"] }, { "workId": "1", "categories": [null, " "] }
    ] });
    assert_eq!(
        normalize_assignments(&value, &ids(&["1", "2"])),
        vec![
            Assignment {
                work_id: "1".into(),
                category: "旅行".into()
            },
            Assignment {
                work_id: "1".into(),
                category: "回忆".into()
            },
            Assignment {
                work_id: "2".into(),
                category: "音乐 分享".into()
            }
        ]
    );
    assert_eq!(
        normalize_assignments(
            &json!({ "assignments": [{ "workId": 9007199254740993i64, "category": "x" }] }),
            &ids(&["9007199254740993"])
        ),
        vec![Assignment {
            work_id: "9007199254740993".into(),
            category: "x".into()
        }]
    );
}

#[test]
fn parses_markdown_think_and_balanced_json() {
    for content in [
        "```json\n{\"assignments\":[{\"workId\":\"1\",\"category\":\"旅行\"}]}\n```",
        "<think>Let me consider.</think>\n分类如下：{\"assignments\":[{\"workId\":\"1\",\"category\":\"旅行\"}]}",
    ] { assert_eq!(parse_model_assignments(content, &ids(&["1"])).unwrap(), vec![Assignment { work_id: "1".into(), category: "旅行".into() }]); }
    assert_eq!(
        parse_model_assignments(
            "err {bad} then {\"assignments\":[{\"workId\":\"1\",\"category\":\"旅行\"}]}",
            &ids(&["1"])
        )
        .unwrap()
        .len(),
        1
    );
    assert!(parse_model_assignments("not-json", &ids(&["1"])).is_err());
}

#[test]
fn parses_folder_names_and_descriptions() {
    assert_eq!(
        parse_folder_name_suggestions(
            "```json\n{\"folders\":[\"旅行\",\"AI-美食\",\"旅行\",\"\",12]}\n```"
        )
        .unwrap(),
        vec!["旅行", "美食"]
    );
    assert!(parse_folder_name_suggestions("{\"folders\":[]}").is_err());
    let descriptions = parse_video_descriptions("{\"descriptions\":[{\"workId\":\"W1\",\"description\":\"室内打羽毛球\"},{\"workId\":\"W2\",\"description\":\"海边日落\"},{\"workId\":\"W99\",\"description\":\"忽略\"}]}", &ids(&["W1", "W2"])).unwrap();
    assert_eq!(descriptions["W1"], "室内打羽毛球");
    assert_eq!(descriptions["W2"], "海边日落");
    assert!(parse_video_descriptions("{\"descriptions\":[]}", &ids(&["W1"])).is_err());
}

#[test]
fn ai_prefix_strips_ascii_and_full_width_colons() {
    assert_eq!(strip_ai_prefix("AI-美食"), Some("美食"));
    assert_eq!(strip_ai_prefix("ai: 美食"), Some("美食"));
    assert_eq!(strip_ai_prefix("AI：美食"), Some("美食"));
    assert_eq!(strip_ai_prefix("AI："), Some(""));
    assert_eq!(strip_ai_prefix("美食"), None);
    // Folder names suggested by the model drop every supported prefix spelling.
    let names = parse_folder_name_suggestions(
        "{\"folders\":[\"AI：美食\",\"AI: 旅行\",\"AI-读书\",\"Ai:电影\",\"旅行\"]}",
    )
    .unwrap();
    assert_eq!(names, vec!["美食", "旅行", "读书", "电影"]);
}

#[test]
fn strip_think_handles_lowercase_length_changes_without_panicking() {
    // U+212A KELVIN SIGN lowercases to ASCII 'k' (3 bytes -> 1 byte); byte offsets
    // from a lowercased copy must never be used to slice the original text.
    let text = "x\u{212A} \x3cthink\x3esecret\x3c/think\x3eanswer";
    assert_eq!(strip_think(text), "x\u{212A} answer");
    let unclosed = "x\u{212A} \x3cthink\x3esecret";
    assert_eq!(strip_think(unclosed), unclosed);
    assert_eq!(strip_think("A\x3cTHINK\x3eb\x3c/THINK\x3eB"), "AB");
    assert_eq!(strip_think("plain \u{212A} text"), "plain \u{212A} text");
}

#[test]
fn parses_unique_log_assignments_with_large_ids() {
    let parsed = parse_classification_log("[AI] 写入失败：作品 1234567890123456789 → 舞蹈：失败\n作品 1234567890123456790 → 舞蹈：失败\n作品 1234567890123456789 → 恋爱：失败\n作品 1234567890123456789 → 舞蹈：重复");
    assert_eq!(
        parsed,
        vec![
            Assignment {
                work_id: "1234567890123456789".into(),
                category: "舞蹈".into()
            },
            Assignment {
                work_id: "1234567890123456790".into(),
                category: "舞蹈".into()
            },
            Assignment {
                work_id: "1234567890123456789".into(),
                category: "恋爱".into()
            }
        ]
    );
    assert!(parse_classification_log("作品 123 → 舞蹈：太短").is_empty());
}

#[tokio::test]
async fn creates_private_folders_and_splits_invalid_batch() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key", "syncFavoritesToCloud": true }));
    fixture.seed(&[
        work("1234567890123456789", "旅行记录"),
        work("1234567890123456790", "周末城市漫步"),
    ]);
    let llm = Arc::new(FakeLlm::new(|request| {
        let LlmRequest::Chat { body, .. } = request else {
            panic!("unexpected")
        };
        let user = body["messages"][1]["content"].as_str().unwrap();
        let payload: Value = serde_json::from_str(user.split('\n').next().unwrap()).unwrap();
        if payload["works"].as_array().unwrap().len() > 1 {
            return Ok(chat("not-json"));
        }
        let assignments = payload["targetFolders"].as_array().unwrap().iter().map(|folder| json!({ "workId": payload["works"][0]["id"], "categories": [folder["id"]] })).collect::<Vec<_>>();
        Ok(chat(&json!({ "assignments": assignments }).to_string()))
    }));
    let classifier = fixture.classifier(llm.clone(), Arc::new(FakeMedia::default()));
    let result = classifier
        .run_classification("a", opts(&["5"], &["创意-回忆"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(
        (
            result.classified,
            result.failed,
            result.folders_created,
            result.folders_used,
            result.unmatched
        ),
        (4, 0, 1, 2, 0)
    );
    assert_eq!(
        result.folder_counts,
        vec![
            FolderCount {
                title: "旅行".into(),
                count: 2
            },
            FolderCount {
                title: "AI-创意-回忆".into(),
                count: 2
            }
        ]
    );
    assert!(fixture
        .progress
        .lock()
        .unwrap()
        .iter()
        .any(|p| p.phase == "AI 返回格式异常，正在拆分 2 条批次重试"
            && p.current == 0
            && p.total == 2));
    assert_eq!(
        fixture.progress.lock().unwrap().last().unwrap().status,
        "completed"
    );
    let operations: Vec<Value> = fixture
        .store
        .lock()
        .unwrap()
        .call("favoriteWriteOps", json!({ "accountId": "a" }))
        .unwrap()
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(
        operations
            .iter()
            .filter(|op| op["kind"] == "folder-create")
            .count(),
        1
    );
    assert_eq!(
        operations
            .iter()
            .filter(|op| op["kind"] == "folder-add")
            .count(),
        4
    );
    assert!(fixture
        .cloud
        .calls()
        .iter()
        .all(|(_, op, _, _)| *op != Operation::FavoriteAdd && *op != Operation::FolderItems));
    let requests = llm.requests();
    let body = requests
        .iter()
        .find_map(|request| {
            if let LlmRequest::Chat { body, .. } = request {
                Some(body)
            } else {
                None
            }
        })
        .unwrap();
    let user = body["messages"][1]["content"].as_str().unwrap();
    let payload: Value = serde_json::from_str(user.split('\n').next().unwrap()).unwrap();
    assert!(payload["rule"]
        .as_str()
        .unwrap()
        .contains("羽毛球、篮球、乒乓球、一般健身"));
    assert!(payload["rule"]
        .as_str()
        .unwrap()
        .contains("categories 必须返回空数组"));
}

#[tokio::test]
async fn only_one_target_with_any_work_aborts_before_creation() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let error = fixture
        .classifier(llm, Arc::new(FakeMedia::default()))
        .run_classification("a", opts(&["5"], &["新分类"]), Check::noop())
        .await
        .unwrap_err();
    assert_eq!(error.code, "AI_RESPONSE_INVALID");
    assert!(error.message.contains("未创建收藏夹且未写入任何作品"));
    assert!(fixture
        .store
        .lock()
        .unwrap()
        .call("favoriteFolders", json!({ "accountId": "a" }))
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["title"] != "AI-新分类"));
}

#[tokio::test]
async fn long_caption_requires_explicit_or_existing_literature_folder() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[work("1234567890123456789", &"长".repeat(201))]);
    let llm = Arc::new(FakeLlm::new(|_| panic!("no AI call expected")));
    let classifier = fixture.classifier(llm, Arc::new(FakeMedia::default()));
    let error = classifier
        .run_classification("a", opts(&[], &[]), Check::noop())
        .await
        .unwrap_err();
    assert!(error.message.contains("请至少选择一个已有收藏夹"));
    let result = classifier
        .run_classification("a", opts(&[], &["文学"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(
        (result.classified, result.folders_created, result.unmatched),
        (1, 1, 0)
    );
    assert_eq!(result.folder_counts[0].title, "AI-文学");
}

#[tokio::test]
async fn identity_and_missing_key_failures_keep_phase_and_rule() {
    let fixture = Fixture::new();
    fixture.preferences(json!({}));
    let llm = Arc::new(FakeLlm::new(|_| panic!("no AI call")));
    let sink: Arc<dyn EventSink> = fixture.sink.clone();
    let store: Arc<dyn Store> = Arc::new(TestStore(fixture.store.clone()));
    let classifier = AiClassifier::new(
        store,
        fixture.cloud.clone(),
        llm,
        Arc::new(FakeMedia::default()),
        Arc::new(FixedIdentity::remote("a", "remote-a")),
        sink,
        Arc::new(SystemClock),
    );
    let error = classifier
        .run_classification("a", ClassificationOptions::default(), Check::noop())
        .await
        .unwrap_err();
    assert_eq!(error.code, "AI_DEEPSEEK_KEY_REQUIRED");
    let events = fixture.sink.events();
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0].1["message"],
        "AI 自动分类在“读取本地收藏”阶段失败。"
    );
    assert_eq!(fixture.progress.lock().unwrap().len(), 0);
    struct BadIdentity;
    impl Identity for BadIdentity {
        fn identity<'a>(&'a self, _: &'a str, _: Check) -> BoxFuture<'a, Result<Value, AppError>> {
            Box::pin(async {
                Err(AppError::new("AUTH_REQUIRED", "尚未取得登录身份。")
                    .with_rule("payload.identity"))
            })
        }
    }
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    let store: Arc<dyn Store> = Arc::new(TestStore(fixture.store.clone()));
    let classifier = AiClassifier::new(
        store,
        fixture.cloud.clone(),
        Arc::new(FakeLlm::new(|_| panic!("no AI"))),
        Arc::new(FakeMedia::default()),
        Arc::new(BadIdentity),
        Arc::new(RecordingSink::new()),
        Arc::new(SystemClock),
    );
    assert_eq!(
        classifier
            .run_classification("a", ClassificationOptions::default(), Check::noop())
            .await
            .unwrap_err()
            .code,
        "AUTH_REQUIRED"
    );
}

#[tokio::test]
async fn siliconflow_key_is_required_only_for_short_title_video() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[work("1234567890123456789", "猫")]);
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "video": { "play_addr": { "url_list": ["https://p3.douyinpic.com/v.mp4"] } } } }));
    let media = Arc::new(FakeMedia::default());
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let error = fixture
        .classifier(llm, media)
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap_err();
    assert_eq!(error.code, "AI_SILICONFLOW_KEY_REQUIRED");
}

#[tokio::test]
async fn video_inspection_skips_one_bad_video_and_honors_setting() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key", "siliconFlowApiKey": "sf-key", "aiVideoInspection": true }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "video": { "play_addr": { "url_list": ["https://p3.douyinpic.com/v.mp4"] } } } }));
    let llm = Arc::new(FakeLlm::new(|request| {
        if let LlmRequest::Chat { body, .. } = request {
            if body["model"] == "Qwen/Qwen3-VL-8B-Instruct" {
                return Ok(chat(
                    "{\"descriptions\":[{\"workId\":\"W1\",\"description\":\"城市夜景\"}]}",
                ));
            }
        }
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let media = Arc::new(FakeMedia::fail_frame(AppError::new(
        "AI_VIDEO_TOO_LARGE",
        "视频文件超过 512 MB，已跳过画面识别。",
    )));
    let result = fixture
        .classifier(llm, media)
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(result.classified, 1);
    let logs = fixture.sink.logs().join("\n");
    assert!(logs.contains("跳过视频画面") && logs.contains("已按标题和作者继续分类"));

    let off = Fixture::new();
    off.preferences(json!({ "deepseekApiKey": "test-key", "siliconFlowApiKey": "sf-key", "aiVideoInspection": false }));
    off.seed(&[work("1234567890123456789", "旅行记录")]);
    let media = Arc::new(FakeMedia::default());
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    off.classifier(llm, media.clone())
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(*media.frame_calls.lock().unwrap(), 0);
}

#[tokio::test]
async fn missing_ffmpeg_is_fatal_and_network_errors_hide_keys() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key", "siliconFlowApiKey": "sf-key", "aiVideoInspection": true }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "video": { "play_addr": { "url_list": ["https://p3.douyinpic.com/v.mp4"] } } } }));
    let error = fixture
        .classifier(
            Arc::new(FakeLlm::new(|_| panic!("no AI"))),
            Arc::new(FakeMedia::fail_frame(AppError::new(
                "AI_FFMPEG_REQUIRED",
                "视频画面识别需要在电脑上安装 FFmpeg，并确保 ffmpeg 命令可用。",
            ))),
        )
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap_err();
    assert_eq!(error.code, "AI_FFMPEG_REQUIRED");

    let network = Fixture::new();
    network.preferences(json!({ "deepseekApiKey": "test-secret-key" }));
    network.seed(&[work("1234567890123456789", "旅行记录")]);
    let error = network.classifier(Arc::new(FakeLlm::new(|_| Err(AppError::new("AI_NETWORK_ERROR", "无法连接 AI 服务，请检查网络连接和 API Key 格式后重试。（诊断代码：ECONNRESET）").with_diagnostic("test-secret-key")))), Arc::new(FakeMedia::default())).run_classification("a", opts(&[], &["其他"]), Check::noop()).await.unwrap_err();
    assert_eq!(error.code, "AI_NETWORK_ERROR");
    assert!(error.message.contains("ECONNRESET"));
    assert!(!error.message.contains("test-secret-key"));
    assert!(network.sink.events()[0].1["message"]
        .as_str()
        .unwrap()
        .contains("网络原因：ECONNRESET"));
}

#[tokio::test]
async fn test_connection_checks_saved_key_and_success() {
    let fixture = Fixture::new();
    fixture.preferences(
        json!({ "deepseekApiKey": "saved-deepseek-key", "siliconFlowApiKey": "sf-key" }),
    );
    let llm = Arc::new(FakeLlm::new(|_| Ok(json!({}))));
    let classifier = fixture.classifier(llm.clone(), Arc::new(FakeMedia::default()));
    classifier
        .test_connection(AiProvider::DeepSeek)
        .await
        .unwrap();
    classifier
        .test_connection(AiProvider::SiliconFlow)
        .await
        .unwrap();
    assert_eq!(llm.requests().len(), 2);
    assert!(
        matches!(&llm.requests()[0], LlmRequest::TestConnection { provider: AiProvider::DeepSeek, api_key } if api_key == "saved-deepseek-key")
    );
    let error = fixture.classifier(Arc::new(FakeLlm::new(|_| Err(AppError::new("AI_AUTH_REJECTED", "DeepSeek 拒绝了 API Key（HTTP 401）。请确认使用该平台签发的有效 Key，且账户可用。")))), Arc::new(FakeMedia::default())).test_connection(AiProvider::DeepSeek).await.unwrap_err();
    assert_eq!(error.code, "AI_AUTH_REJECTED");
    let empty = Fixture::new();
    assert_eq!(
        empty
            .classifier(
                Arc::new(FakeLlm::new(|_| panic!("no request"))),
                Arc::new(FakeMedia::default())
            )
            .test_connection(AiProvider::SiliconFlow)
            .await
            .unwrap_err()
            .code,
        "AI_SILICONFLOW_KEY_REQUIRED"
    );
}

#[tokio::test]
async fn malformed_model_output_updates_failed_progress() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    let error = fixture
        .classifier(
            Arc::new(FakeLlm::new(|_| Ok(chat("not-json")))),
            Arc::new(FakeMedia::default()),
        )
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap_err();
    assert_eq!(error.code, "AI_RESPONSE_INVALID");
    assert_eq!(
        fixture.sink.events()[0].1["message"],
        "AI 自动分类在“调用 AI 分类”阶段失败。"
    );
    let progress = fixture.progress.lock().unwrap();
    assert_eq!(progress.last().unwrap().status, "failed");
    assert_eq!(progress.last().unwrap().phase, "调用 AI 分类失败");
    assert!(progress
        .last()
        .unwrap()
        .error
        .as_deref()
        .unwrap()
        .contains("不是有效 JSON"));
}

#[tokio::test]
async fn import_log_reapplies_locally_and_marks_missing_work_complete() {
    let fixture = Fixture::new();
    fixture.seed(&[
        work("1234567890123456789", "旅行记录"),
        work("1234567890123456790", "周末城市漫步"),
    ]);
    let llm = Arc::new(FakeLlm::new(|_| panic!("AI must not be called")));
    let classifier = fixture.classifier(llm, Arc::new(FakeMedia::default()));
    let result = classifier.import_classification_log("a", "favorites", "[AI] 写入失败：作品 1234567890123456789 → 舞蹈：失败\n作品 1234567890123456790 → 舞蹈：失败\n作品 1234567890123456789 → 恋爱：失败\n作品 9999999999999999999 → 舞蹈：缺失", Check::noop(), ApplyOptions::new()).await.unwrap();
    assert_eq!(
        (
            result.classified,
            result.failed,
            result.folders_created,
            result.folders_used
        ),
        (3, 1, 2, 2),
        "{result:?}"
    );
    let pending: Vec<Value> = fixture
        .store
        .lock()
        .unwrap()
        .call(
            "aiAssignmentPending",
            json!({ "accountId": "a", "source": "favorites" }),
        )
        .unwrap()
        .as_array()
        .unwrap()
        .clone();
    assert!(pending.is_empty());
    assert!(fixture
        .sink
        .logs()
        .join("\n")
        .contains("作品 9999999999999999999 → 舞蹈"));
    assert_eq!(fixture.cloud.call_count(), 0); // registration is not a request; recovery is fully local
}

#[tokio::test]
async fn resume_is_empty_when_no_pending_and_create_missing_false_fails() {
    let fixture = Fixture::new();
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    let classifier = fixture.classifier(
        Arc::new(FakeLlm::new(|_| panic!("no AI"))),
        Arc::new(FakeMedia::default()),
    );
    assert_eq!(
        classifier
            .resume_classification("a", "favorites", Check::noop(), ApplyOptions::new())
            .await
            .unwrap(),
        AiClassificationResult::default()
    );
    let result = classifier
        .import_classification_log(
            "a",
            "favorites",
            "作品 1234567890123456789 → 新收藏夹：失败",
            Check::noop(),
            ApplyOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!((result.failed, result.folders_created), (1, 0));
    assert_eq!(result.failed_items[0].reason, "收藏夹“新收藏夹”不存在。");
}

#[tokio::test]
async fn suggests_folder_names_with_the_fixed_deepseek_contract() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    let llm = Arc::new(FakeLlm::new(|request| {
        let LlmRequest::Chat { provider, body, .. } = request else {
            panic!("unexpected")
        };
        assert_eq!(*provider, AiProvider::DeepSeek);
        assert_eq!(body["model"], "deepseek-chat");
        assert_eq!(body["temperature"], 0.3);
        assert_eq!(body["response_format"]["type"], "json_object");
        assert!(body["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("收藏夹名称"));
        Ok(chat(
            "```json\n{\"folders\":[\"旅行\",\"AI-美食\",\"旅行\",\"\",12]}\n```",
        ))
    }));
    let result = fixture
        .classifier(llm, Arc::new(FakeMedia::default()))
        .suggest_folder_names("a", None, Check::noop())
        .await
        .unwrap();
    assert_eq!(result["folderNames"], json!(["旅行", "美食"]));
}

#[tokio::test]
async fn only_unclassified_filters_existing_folder_members() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    let first = work("1234567890123456789", "旅行记录");
    fixture.seed(&[first.clone(), work("1234567890123456790", "周末城市漫步")]);
    fixture.store.lock().unwrap().call("favoriteConfirm", json!({ "accountId": "a", "remoteId": "remote-a", "work": first, "folder": { "id": "5", "title": "旅行", "remoteCount": 0, "localCount": 0 } })).unwrap();
    let llm = Arc::new(FakeLlm::new(|request| {
        let LlmRequest::Chat { body, .. } = request else {
            panic!("unexpected")
        };
        let user = body["messages"][1]["content"].as_str().unwrap();
        let payload: Value = serde_json::from_str(user.split('\n').next().unwrap()).unwrap();
        assert_eq!(payload["works"].as_array().unwrap().len(), 1);
        assert_eq!(payload["works"][0]["title"], "周末城市漫步");
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let mut options = opts(&["5"], &[]);
    options.only_unclassified = true;
    let result = fixture
        .classifier(llm, Arc::new(FakeMedia::default()))
        .run_classification("a", options, Check::noop())
        .await
        .unwrap();
    assert_eq!((result.classified, result.unmatched), (1, 0));
}

#[tokio::test]
async fn no_categories_and_existing_literature_folder_match_ts() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key" }));
    fixture.seed(&[
        work("1234567890123456789", "旅行记录"),
        work("1234567890123456790", &"文".repeat(200)),
        work("1234567890123456791", &"长".repeat(201)),
    ]);
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[]}]}",
        ))
    }));
    let result = fixture
        .classifier(llm, Arc::new(FakeMedia::default()))
        .run_classification("a", opts(&["5"], &[]), Check::noop())
        .await
        .unwrap();
    assert_eq!((result.classified, result.unmatched), (0, 3));
    let existing = Fixture::with_folders(
        json!({ "status_code": 0, "collects_list": [{ "collects_id_str": "6", "collects_name": "文学", "aweme_count": 0, "status": 0 }], "has_more": 0, "cursor": "0" }),
    );
    existing.preferences(json!({ "deepseekApiKey": "test-key" }));
    existing.seed(&[
        work("1234567890123456789", "旅行记录"),
        work("1234567890123456790", &"文".repeat(200)),
        work("1234567890123456791", &"长".repeat(201)),
    ]);
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[]}]}",
        ))
    }));
    let result = existing
        .classifier(llm, Arc::new(FakeMedia::default()))
        .run_classification("a", opts(&[], &[]), Check::noop())
        .await
        .unwrap();
    assert_eq!(
        (result.classified, result.unmatched, result.folders_created),
        (1, 2, 0)
    );
    assert_eq!(
        result.folder_counts,
        vec![FolderCount {
            title: "文学".into(),
            count: 1
        }]
    );
}

#[tokio::test]
async fn likes_classification_refreshes_missing_thumbnail_and_queues_no_platform_write() {
    let fixture = Fixture::new();
    fixture.preferences(json!({ "deepseekApiKey": "test-key", "syncFavoritesToCloud": true }));
    fixture.store.lock().unwrap().call("savePage", json!({ "accountId": "a", "remoteId": "remote-a", "items": [work("1234567890123456789", "旅行记录")], "cursor": "0", "hasMore": false })).unwrap();
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "desc": "旅行记录", "author": { "nickname": "作者" }, "collect_stat": 1, "aweme_type": 0, "video": { "cover": { "url_list": ["https://p3.douyinpic.com/refreshed-cover.jpg"] } } } }));
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let mut options = opts(&["5"], &[]);
    options.source = Some("likes".into());
    let result = fixture
        .classifier(llm, Arc::new(FakeMedia::default()))
        .run_classification("a", options, Check::noop())
        .await
        .unwrap();
    assert_eq!(result.classified, 1);
    assert!(fixture
        .cloud
        .calls_of(Operation::Detail)
        .iter()
        .any(|params| params["aweme_id"] == "1234567890123456789"));
    assert!(fixture
        .cloud
        .calls()
        .iter()
        .all(|(_, operation, _, _)| !matches!(
            *operation,
            Operation::FavoriteAdd | Operation::FolderItems
        )));
    let page: Value = fixture.store.lock().unwrap().call("query", json!({ "accountId": "a", "source": "favorites", "folderId": "5", "search": "", "mediaType": "all", "year": null, "month": null, "sort": "collected", "direction": "desc", "offset": 0, "limit": 60 })).unwrap();
    assert_eq!(
        page["items"][0]["coverUrl"],
        "https://p3.douyinpic.com/refreshed-cover.jpg"
    );
}

#[test]
fn lists_unclassified_favorites() {
    let fixture = Fixture::new();
    let first = work("1234567890123456789", "旅行记录");
    fixture.seed(&[first.clone(), work("1234567890123456790", "周末城市漫步")]);
    fixture.store.lock().unwrap().call("favoriteConfirm", json!({ "accountId": "a", "remoteId": "remote-a", "work": first, "folder": { "id": "8", "title": "旅行", "remoteCount": 0, "localCount": 0 } })).unwrap();
    let unclassified: Vec<String> = fixture
        .store
        .lock()
        .unwrap()
        .call(
            "unclassifiedWorkIds",
            json!({ "accountId": "a", "source": "favorites" }),
        )
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(unclassified, vec!["1234567890123456790"]);
}

#[derive(Default)]
struct NamedSink {
    plain: Mutex<Vec<String>>,
    named: Mutex<Vec<(String, String)>>,
}

impl EventSink for NamedSink {
    fn changed(&self, _committed: bool) {}
    fn record(&self, _account_id: &str, _event: Value) {}
    fn emit(&self, _channel: &str, _payload: Value) {}
    fn log(&self, line: &str) {
        self.plain.lock().unwrap().push(line.to_string());
    }
    fn log_named(&self, file: &str, line: &str) {
        self.named
            .lock()
            .unwrap()
            .push((file.to_string(), line.to_string()));
    }
}

#[tokio::test]
async fn classifier_logs_are_routed_to_ai_classification_file() {
    let fixture = Fixture::new();
    fixture.preferences(json!({
        "deepseekApiKey": "test-key",
        "siliconFlowApiKey": "sf-key",
        "aiVideoInspection": false
    }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "video": { "play_addr": { "url_list": ["https://p3.douyinpic.com/v.mp4"] } } } }));
    let llm = Arc::new(FakeLlm::new(|_| {
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let sink = Arc::new(NamedSink::default());
    let store: Arc<dyn Store> = Arc::new(TestStore(fixture.store.clone()));
    let identity: Arc<dyn Identity> = Arc::new(FixedIdentity::remote("a", "remote-a"));
    let classifier = AiClassifier::new(
        store,
        fixture.cloud.clone(),
        llm,
        Arc::new(FakeMedia::default()),
        identity,
        sink.clone(),
        Arc::new(SystemClock),
    );
    let result = classifier
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(result.classified, 1);

    let named = sink.named.lock().unwrap().clone();
    assert!(!named.is_empty());
    assert!(named.iter().all(|(file, _)| file == AI_CLASSIFICATION_LOG));
    let lines = named
        .iter()
        .map(|(_, line)| line.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(lines.contains("收藏分类：1 条"), "{lines}");
    assert!(lines.contains("AI-其他"), "{lines}");
    assert!(lines.contains("分类完成"), "{lines}");
    assert!(
        sink.plain.lock().unwrap().is_empty(),
        "AI classification logs must not fall back to app.log"
    );
}

#[tokio::test]
async fn video_stream_fallback_logs_original_reason_to_ai_classification_file() {
    let fixture = Fixture::new();
    fixture.preferences(json!({
        "deepseekApiKey": "test-key",
        "siliconFlowApiKey": "sf-key",
        "aiVideoInspection": true
    }));
    fixture.seed(&[work("1234567890123456789", "旅行记录")]);
    fixture.cloud(Operation::Detail, json!({ "aweme_detail": { "aweme_id": "1234567890123456789", "video": { "play_addr": { "url_list": ["https://v.douyin.com/stream.mp4"] } } } }));
    let llm = Arc::new(FakeLlm::new(|request| {
        if let LlmRequest::Chat { body, .. } = request {
            if body["model"] == "Qwen/Qwen3-VL-8B-Instruct" {
                return Ok(chat(
                    "{\"descriptions\":[{\"workId\":\"W1\",\"description\":\"城市夜景\"}]}",
                ));
            }
        }
        Ok(chat(
            "{\"assignments\":[{\"workId\":\"W1\",\"categories\":[\"F1\"]}]}",
        ))
    }));
    let reason = "读取视频画面超时，已跳过该视频。";
    let media = Arc::new(FakeMedia::fallback_frame(reason));
    let result = fixture
        .classifier(llm, media)
        .run_classification("a", opts(&[], &["其他"]), Check::noop())
        .await
        .unwrap();
    assert_eq!(result.classified, 1);

    let named = fixture.sink.named_logs();
    assert!(named.iter().all(|(file, _)| file == AI_CLASSIFICATION_LOG));
    let expected =
        format!("[AI] 直接读取视频流失败，改为下载后重试：作品 1234567890123456789：{reason}");
    let matches = named
        .iter()
        .filter(|(file, line)| file == AI_CLASSIFICATION_LOG && line == &expected)
        .count();
    assert_eq!(matches, 1, "{named:?}");
    assert!(
        !named.iter().any(|(_, line)| line.contains("跳过视频画面")),
        "{named:?}"
    );
}
