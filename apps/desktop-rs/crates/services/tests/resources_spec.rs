//! Translation of `apps/desktop/tests/unit/sense-voice-model.test.ts` and
//! `apps/desktop/tests/unit/folio-resources.test.ts`.

use flate2::write::DeflateEncoder;
use flate2::Compression;
use mylike_core::AppError;
use mylike_services::folio_resources::{
    download_folio_resources, extract_zip, inspect_folio_resources, resolve_folio_directory,
    FolioDownloadInput, FOLIO_REQUIRED_FILES,
};
use mylike_services::sense_voice_model::{
    download_sense_voice_model, inspect_sense_voice_model, resolve_sense_voice_model_directory,
    SENSE_VOICE_MODEL_SIZE_BYTES,
};
use mylike_services::traits::{
    HttpClient, HttpRequest, HttpResponse, ResponseHead, StreamEvent, StreamHandler,
};
use mylike_services::zip::{crc32, read_zip};
use mylike_services::BoxFuture;
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

struct ScriptedHttp {
    responses: HashMap<String, HttpResponse>,
    calls: Mutex<Vec<String>>,
    fallback: Option<HttpResponse>,
}

impl ScriptedHttp {
    fn new() -> Self {
        Self {
            responses: HashMap::new(),
            calls: Mutex::new(Vec::new()),
            fallback: None,
        }
    }
    fn on(mut self, needle: &str, response: HttpResponse) -> Self {
        self.responses.insert(needle.to_string(), response);
        self
    }
    fn fallback(mut self, response: HttpResponse) -> Self {
        self.fallback = Some(response);
        self
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl HttpClient for ScriptedHttp {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.calls.lock().unwrap().push(request.url.clone());
        let response = self
            .responses
            .iter()
            .find(|(needle, _)| request.url.contains(needle.as_str()))
            .map(|(_, response)| response.clone())
            .or_else(|| self.fallback.clone())
            .unwrap_or(HttpResponse {
                status: 404,
                content_type: None,
                headers: Vec::new(),
                body: b"missing".to_vec(),
            });
        Box::pin(async move { Ok(response) })
    }

    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        mut on_event: StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.calls.lock().unwrap().push(request.url.clone());
        let response = self
            .responses
            .iter()
            .find(|(needle, _)| request.url.contains(needle.as_str()))
            .map(|(_, response)| response.clone())
            .or_else(|| self.fallback.clone())
            .unwrap_or(HttpResponse {
                status: 404,
                content_type: None,
                headers: Vec::new(),
                body: b"missing".to_vec(),
            });
        Box::pin(async move {
            on_event(StreamEvent::Head(ResponseHead {
                status: response.status,
                content_type: response.content_type.clone(),
                headers: response.headers.clone(),
            }))
            .await?;
            if !response.body.is_empty() {
                on_event(StreamEvent::Chunk(&response.body)).await?;
            }
            Ok(HttpResponse {
                body: Vec::new(),
                ..response
            })
        })
    }
}

fn bytes_response(body: &[u8], content_length: Option<usize>) -> HttpResponse {
    HttpResponse {
        status: 200,
        content_type: Some("application/octet-stream".into()),
        headers: content_length
            .map(|value| vec![("content-length".to_string(), value.to_string())])
            .unwrap_or_default(),
        body: body.to_vec(),
    }
}

fn status_response(status: u16) -> HttpResponse {
    HttpResponse {
        status,
        content_type: None,
        headers: Vec::new(),
        body: Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// zip.ts
// ---------------------------------------------------------------------------

fn make_zip(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
    let mut chunks: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let mut offset: u32 = 0;
    for (name, data, store) in entries {
        let name_bytes = name.as_bytes();
        let method: u16 = if *store { 0 } else { 8 };
        let compressed: Vec<u8> = if *store {
            data.to_vec()
        } else {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(data).unwrap();
            encoder.finish().unwrap()
        };
        let checksum = crc32(data);

        let mut local = vec![0u8; 30];
        local[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
        local[4..6].copy_from_slice(&20u16.to_le_bytes());
        local[6..8].copy_from_slice(&0x0800u16.to_le_bytes());
        local[8..10].copy_from_slice(&method.to_le_bytes());
        local[14..18].copy_from_slice(&checksum.to_le_bytes());
        local[18..22].copy_from_slice(&(compressed.len() as u32).to_le_bytes());
        local[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
        local[26..28].copy_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        chunks.extend_from_slice(&local);
        chunks.extend_from_slice(name_bytes);
        chunks.extend_from_slice(&compressed);

        let mut header = vec![0u8; 46];
        header[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        header[4..6].copy_from_slice(&20u16.to_le_bytes());
        header[6..8].copy_from_slice(&20u16.to_le_bytes());
        header[8..10].copy_from_slice(&0x0800u16.to_le_bytes());
        header[10..12].copy_from_slice(&method.to_le_bytes());
        header[16..20].copy_from_slice(&checksum.to_le_bytes());
        header[20..24].copy_from_slice(&(compressed.len() as u32).to_le_bytes());
        header[24..28].copy_from_slice(&(data.len() as u32).to_le_bytes());
        header[28..30].copy_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        header[42..46].copy_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(&header);
        central.extend_from_slice(name_bytes);

        offset += 30 + name_bytes.len() as u32 + compressed.len() as u32;
    }

    let central_size = central.len() as u32;
    let mut end = vec![0u8; 22];
    end[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
    end[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    end[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    end[12..16].copy_from_slice(&central_size.to_le_bytes());
    end[16..20].copy_from_slice(&offset.to_le_bytes());

    let mut archive = chunks;
    archive.extend_from_slice(&central);
    archive.extend_from_slice(&end);
    archive
}

fn folio_zip(extra: &[(&str, &[u8], bool)]) -> Vec<u8> {
    let mut owned: Vec<(String, Vec<u8>, bool)> = FOLIO_REQUIRED_FILES
        .iter()
        .map(|name| {
            (
                name.to_string(),
                format!("content of {name}").into_bytes(),
                false,
            )
        })
        .collect();
    owned.push((
        "js/extra.js".into(),
        b"export const extra = 1".to_vec(),
        true,
    ));
    for (name, data, store) in extra {
        owned.push((name.to_string(), data.to_vec(), *store));
    }
    let refs: Vec<(&str, &[u8], bool)> = owned
        .iter()
        .map(|(name, data, store)| (name.as_str(), data.as_slice(), *store))
        .collect();
    make_zip(&refs)
}

fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

// ---------------------------------------------------------------------------
// sense-voice-model.ts
// ---------------------------------------------------------------------------

#[test]
fn resolves_the_managed_model_directory() {
    assert_eq!(
        resolve_sense_voice_model_directory("", Path::new("C:\\data")),
        Path::new("C:\\data").join("models").join("sense-voice")
    );
    assert_eq!(
        resolve_sense_voice_model_directory("  D:\\models\\sensevoice  ", Path::new("C:\\data")),
        Path::new("D:\\models\\sensevoice")
    );
}

#[tokio::test]
async fn reports_missing_model_files_and_recognises_a_complete_directory() {
    let directory = tempfile::tempdir().unwrap();
    let inspection = inspect_sense_voice_model(directory.path()).await;
    assert!(!inspection.installed);
    assert_eq!(inspection.missing, vec!["model.int8.onnx", "tokens.txt"]);

    std::fs::write(directory.path().join("model.int8.onnx"), "weights").unwrap();
    let inspection = inspect_sense_voice_model(directory.path()).await;
    assert!(!inspection.installed);
    assert_eq!(inspection.missing, vec!["tokens.txt"]);

    std::fs::write(directory.path().join("tokens.txt"), "tokens").unwrap();
    let inspection = inspect_sense_voice_model(directory.path()).await;
    assert!(inspection.installed);
    assert!(inspection.missing.is_empty());
}

#[tokio::test]
async fn downloads_both_model_files_and_falls_back_to_the_next_mirror() {
    let directory = tempfile::tempdir().unwrap();
    let http = ScriptedHttp::new()
        .on(
            "hf-mirror.com",
            HttpResponse {
                status: 503,
                content_type: None,
                headers: Vec::new(),
                body: b"mirror down".to_vec(),
            },
        )
        .fallback(bytes_response(b"weights", Some(7)));
    let progress = Arc::new(Mutex::new(Vec::new()));
    let recorder = progress.clone();
    download_sense_voice_model(
        &http,
        directory.path(),
        Arc::new(move |received: u64, total: u64| {
            recorder.lock().unwrap().push((received, total));
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(directory.path().join("model.int8.onnx")).unwrap(),
        "weights"
    );
    assert_eq!(
        std::fs::read_to_string(directory.path().join("tokens.txt")).unwrap(),
        "weights"
    );
    assert_eq!(
        progress.lock().unwrap().last().copied(),
        Some((SENSE_VOICE_MODEL_SIZE_BYTES, SENSE_VOICE_MODEL_SIZE_BYTES))
    );
    assert!(inspect_sense_voice_model(directory.path()).await.installed);
    // The first mirror was tried and rejected for `model.int8.onnx`.
    assert!(http.calls().iter().any(|url| url.contains("hf-mirror.com")));
}

#[tokio::test]
async fn keeps_finished_model_files_and_skips_re_downloading_them() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("model.int8.onnx"), "existing weights").unwrap();
    let http = ScriptedHttp::new().fallback(bytes_response(b"tokens", Some(6)));
    download_sense_voice_model(&http, directory.path(), Arc::new(|_r: u64, _t: u64| {}))
        .await
        .unwrap();
    assert_eq!(http.calls().len(), 1);
    assert!(http.calls()[0].ends_with("tokens.txt"));
    assert_eq!(
        std::fs::read_to_string(directory.path().join("model.int8.onnx")).unwrap(),
        "existing weights"
    );
    assert_eq!(
        std::fs::read_to_string(directory.path().join("tokens.txt")).unwrap(),
        "tokens"
    );
}

#[tokio::test]
async fn fails_when_every_mirror_returns_an_incomplete_model_file() {
    let directory = tempfile::tempdir().unwrap();
    let http = ScriptedHttp::new().fallback(bytes_response(b"ab", Some(5)));
    let error =
        download_sense_voice_model(&http, directory.path(), Arc::new(|_r: u64, _t: u64| {}))
            .await
            .unwrap_err();
    assert!(error.message.contains("model.int8.onnx"), "{error:?}");
    let inspection = inspect_sense_voice_model(directory.path()).await;
    assert!(!inspection.installed);
    assert_eq!(inspection.missing, vec!["model.int8.onnx", "tokens.txt"]);
}

// ---------------------------------------------------------------------------
// folio-resources.ts
// ---------------------------------------------------------------------------

#[test]
fn resolves_the_managed_folio_directory() {
    assert_eq!(
        resolve_folio_directory("", Path::new("C:\\data")),
        Path::new("C:\\data").join("folio")
    );
    assert_eq!(
        resolve_folio_directory("  D:\\folio  ", Path::new("C:\\data")),
        Path::new("D:\\folio")
    );
}

#[tokio::test]
async fn reports_missing_reader_files_and_recognises_a_complete_directory() {
    let directory = tempfile::tempdir().unwrap();
    let empty = inspect_folio_resources(directory.path()).await;
    assert!(!empty.installed);
    assert_eq!(empty.missing, FOLIO_REQUIRED_FILES.to_vec());

    for name in FOLIO_REQUIRED_FILES {
        let path = directory.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "x").unwrap();
    }
    let complete = inspect_folio_resources(directory.path()).await;
    assert!(complete.installed);
    assert!(complete.missing.is_empty());
}

#[test]
fn reads_stored_and_deflated_zip_entries_and_rejects_corrupted_data() {
    let repeated = "world ".repeat(100);
    let archive = make_zip(&[
        ("a.txt", b"hello", true),
        ("nested/b.txt", repeated.as_bytes(), false),
    ]);
    let entries = read_zip(&archive).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].name, "a.txt");
    assert_eq!(entries[0].data, b"hello");
    assert_eq!(entries[1].name, "nested/b.txt");
    assert_eq!(entries[1].data, repeated.as_bytes());

    let mut corrupted = archive.clone();
    corrupted[40] ^= 0xff;
    assert!(read_zip(&corrupted).is_err());
}

#[tokio::test]
async fn rejects_zip_entries_that_would_escape_the_target_directory() {
    let directory = tempfile::tempdir().unwrap();
    for name in ["../evil.txt", "/abs.txt", "a/../../b.txt", "C:/evil.txt"] {
        let archive = make_zip(&[(name, b"x", true)]);
        let error = extract_zip(&archive, directory.path()).await.unwrap_err();
        assert!(error.message.contains("无效路径"), "{name}: {error:?}");
    }
}

#[tokio::test]
async fn strips_the_single_repository_folder_github_wraps_around_archives() {
    let directory = tempfile::tempdir().unwrap();
    let prefix = "mylike-folio-folio-1";
    let mut owned: Vec<(String, Vec<u8>, bool)> = vec![(format!("{prefix}/"), Vec::new(), false)];
    for name in FOLIO_REQUIRED_FILES {
        owned.push((
            format!("{prefix}/{name}"),
            format!("content of {name}").into_bytes(),
            false,
        ));
    }
    owned.push((
        format!("{prefix}/js/extra.js"),
        b"export const extra = 1".to_vec(),
        false,
    ));
    let refs: Vec<(&str, &[u8], bool)> = owned
        .iter()
        .map(|(name, data, store)| (name.as_str(), data.as_slice(), *store))
        .collect();
    let archive = make_zip(&refs);
    extract_zip(&archive, directory.path()).await.unwrap();
    assert!(inspect_folio_resources(directory.path()).await.installed);
    assert_eq!(
        std::fs::read_to_string(directory.path().join("js/extra.js")).unwrap(),
        "export const extra = 1"
    );
}

#[tokio::test]
async fn downloads_verifies_and_extracts_the_resource_archive() {
    let directory = tempfile::tempdir().unwrap();
    let archive = folio_zip(&[]);
    let http = ScriptedHttp::new()
        .on("broken.example", status_response(404))
        .fallback(bytes_response(&archive, Some(archive.len())));
    let progress = Arc::new(Mutex::new(Vec::new()));
    let recorder = progress.clone();
    download_folio_resources(
        &http,
        FolioDownloadInput {
            directory: directory.path(),
            sources: Some(vec![
                "https://broken.example/folio.zip".into(),
                "https://mirror.example/folio.zip".into(),
            ]),
            archive_sha256: Some(&sha256_hex(&archive)),
            archive_size_bytes: Some(archive.len() as u64),
        },
        Arc::new(move |received: u64, total: u64| {
            recorder.lock().unwrap().push((received, total));
        }),
    )
    .await
    .unwrap();
    assert_eq!(http.calls().len(), 2);
    assert_eq!(
        progress.lock().unwrap().last().copied(),
        Some((archive.len() as u64, archive.len() as u64))
    );
    assert!(inspect_folio_resources(directory.path()).await.installed);
    assert_eq!(
        std::fs::read_to_string(directory.path().join("js/extra.js")).unwrap(),
        "export const extra = 1"
    );
}

#[tokio::test]
async fn rejects_an_archive_whose_checksum_does_not_match_and_keeps_the_existing_files() {
    let directory = tempfile::tempdir().unwrap();
    for name in FOLIO_REQUIRED_FILES {
        let path = directory.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, format!("old {name}")).unwrap();
    }
    let archive = folio_zip(&[]);
    let http = ScriptedHttp::new().fallback(bytes_response(&archive, Some(archive.len())));
    let wrong = "0".repeat(64);
    let error = download_folio_resources(
        &http,
        FolioDownloadInput {
            directory: directory.path(),
            sources: Some(vec!["https://mirror.example/folio.zip".into()]),
            archive_sha256: Some(&wrong),
            archive_size_bytes: Some(archive.len() as u64),
        },
        Arc::new(|_received: u64, _total: u64| {}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("校验失败"), "{error:?}");
    assert_eq!(
        std::fs::read_to_string(directory.path().join("index.html")).unwrap(),
        "old index.html"
    );
}
