//! `main/local-media.ts`: local folder scanning (videos, galleries, text works),
//! file-name parsing (`作者(ID)-标题`), date extraction and same-name grouping.

use chrono::{Datelike, Local, NaiveDate, TimeZone};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const VIDEO_EXTENSIONS: &[&str] = &[
    ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".wmv", ".ts", ".mpg", ".mpeg", ".3gp",
];
const IMAGE_EXTENSIONS: &[&str] = &[
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif", ".tif", ".tiff",
];
const BOOK_EXTENSIONS: &[&str] = &[
    ".pdf",
    ".epub",
    ".txt",
    ".text",
    ".md",
    ".markdown",
    ".xml",
    ".tei",
    ".json",
];
const IGNORED_FILES: &[&str] = &["thumbs.db", "desktop.ini", ".ds_store"];
const TITLE_FIRST_DIRECTORIES: &[&str] = &["vivo_browser"];

fn regex(pattern: &'static str) -> &'static Regex {
    static CACHE: OnceLock<std::sync::Mutex<HashMap<&'static str, &'static Regex>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap();
    if let Some(found) = guard.get(pattern) {
        return found;
    }
    let compiled: &'static Regex = Box::leak(Box::new(Regex::new(pattern).expect("valid regex")));
    guard.insert(pattern, compiled);
    compiled
}

fn extension_of(name: &str) -> String {
    match name.rfind('.') {
        Some(index) if index > 0 => name[index..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn stem_of(name: &str) -> String {
    match name.rfind('.') {
        Some(index) if index > 0 => name[..index].to_string(),
        _ => name.to_string(),
    }
}

/// Whether a file name is one of the book formats Folio can open.
pub fn is_local_text_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".json.gz") {
        return true;
    }
    BOOK_EXTENSIONS.contains(&extension_of(&lower).as_str())
}

/// Accepts author ids written in file names: ASCII letters, digits, `_`, `.` or
/// `-`, optionally prefixed with `@`. Bare numbers are rejected so `X(5)` and
/// copy numbers `(2)` stay titles.
fn parse_author_id(raw: &str) -> Option<String> {
    let id = raw.trim().trim_start_matches('@');
    if id.len() < 2 || id.len() > 64 {
        return None;
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    {
        return None;
    }
    if !id.chars().any(|c| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    Some(id.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalWorkName {
    pub title: String,
    pub author: String,
    pub author_id: Option<String>,
}

fn trim_name_edge(value: &str) -> String {
    value
        .trim_start_matches(|c: char| c.is_whitespace() || c == '_')
        .trim_end_matches(|c: char| c.is_whitespace() || c == '_')
        .to_string()
}

fn parse_title_first_work_name(name: &str) -> LocalWorkName {
    let chars: Vec<char> = name.chars().collect();
    let mut cut: Option<usize> = None;
    for index in (0..chars.len()).rev() {
        if ['-', '－', '—', '–'].contains(&chars[index]) {
            cut = Some(index);
            break;
        }
    }
    if let Some(cut) = cut {
        if cut > 0 && cut < chars.len() - 1 {
            let title = trim_name_edge(&chars[..cut].iter().collect::<String>());
            let site = trim_name_edge(&chars[cut + 1..].iter().collect::<String>());
            if !title.is_empty() && !site.is_empty() {
                return LocalWorkName {
                    title,
                    author: String::new(),
                    author_id: None,
                };
            }
        }
    }
    LocalWorkName {
        title: name.to_string(),
        author: String::new(),
        author_id: None,
    }
}

/// Parses the author embedded in a local file name (`作者(ID)-标题`,
/// `作者(ID)标题`, `作者(ID)`, `作者：（@ID）标题`, `@ID 标题`, `作者-标题`).
pub fn parse_local_work_name(raw: &str, title_first: bool) -> LocalWorkName {
    let name = raw.trim();
    if title_first {
        return parse_title_first_work_name(name);
    }
    if let Some(caps) = regex(r"^@\s*([A-Za-z0-9_.-]+)\s*(.*)$").captures(name) {
        if let Some(author_id) = parse_author_id(caps.get(1).map(|m| m.as_str()).unwrap_or("")) {
            return LocalWorkName {
                title: caps
                    .get(2)
                    .map(|m| m.as_str().trim().to_string())
                    .unwrap_or_default(),
                author: author_id.clone(),
                author_id: Some(author_id),
            };
        }
    }
    if let Some(caps) =
        regex(r"^(.*?)\s*[（(]\s*(@?[A-Za-z0-9_.-]+)\s*[）)]\s*(?:[-－—–]\s*)?(.*)$").captures(name)
    {
        let author = caps
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim_end_matches([':', '：'])
            .trim_end_matches(|c: char| c.is_whitespace() || c == ':' || c == '：')
            .trim()
            .to_string();
        let author_id = parse_author_id(caps.get(2).map(|m| m.as_str()).unwrap_or(""));
        let title = caps
            .get(3)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        if !author.is_empty() {
            if let Some(author_id) = author_id {
                return LocalWorkName {
                    title,
                    author,
                    author_id: Some(author_id),
                };
            }
        }
    }
    if let Some(caps) = regex(r"^([^\s\-－—–].*?)\s*[-－—–]\s*(.+)$").captures(name) {
        let author = caps
            .get(1)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        let title = caps
            .get(2)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        let numeric_author = !author.is_empty() && author.chars().all(|c| c.is_ascii_digit());
        if !author.is_empty()
            && !title.is_empty()
            && !numeric_author
            && parse_local_date_from_name(&author).is_none()
        {
            return LocalWorkName {
                title,
                author,
                author_id: None,
            };
        }
    }
    LocalWorkName {
        title: name.to_string(),
        author: String::new(),
        author_id: None,
    }
}

const DATE_PATTERN_A: &str = r"(?:^|[^\d])((?:19|20)\d{2})[-._年](\d{1,2})[-._月](\d{1,2})日?(?:\s*[-_ T]([01]?\d|2[0-3])[:：._-]([0-5]\d)(?:[:：._-]([0-5]\d))?)?";
const DATE_PATTERN_B: &str =
    r"(?:^|[^\d])((?:19|20)\d{2})(\d{2})(\d{2})(?:\D?([01]\d|2[0-3])([0-5]\d)([0-5]\d))?";

fn blank_out(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_whitespace() { c } else { ' ' })
        .collect()
}

/// Replaces author ids with spaces of the same length so numbers inside them
/// are never read as a work date; indices stay aligned with the source text.
fn mask_author_ids(raw: &str) -> String {
    let without_at = regex(r"@\s*([A-Za-z0-9_.-]+)").replace_all(raw, |caps: &regex::Captures| {
        let whole = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        let id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if parse_author_id(id).is_some() {
            blank_out(whole)
        } else {
            whole.to_string()
        }
    });
    regex(r"[（(]\s*@?([A-Za-z0-9_.-]+)\s*[）)]")
        .replace_all(&without_at, |caps: &regex::Captures| {
            let whole = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            let id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            match parse_author_id(id) {
                Some(_) => whole.replacen(id, &blank_out(id), 1),
                None => whole.to_string(),
            }
        })
        .to_string()
}

struct LocalDateMatch {
    timestamp: i64,
    start: usize,
    end: usize,
}

fn char_index(text: &str, byte_offset: usize) -> usize {
    text[..byte_offset].chars().count()
}

fn find_local_date(raw: &str) -> Option<LocalDateMatch> {
    let source = mask_author_ids(raw);
    for pattern in [DATE_PATTERN_A, DATE_PATTERN_B] {
        let re = regex(pattern);
        let mut position = 0usize;
        while position <= source.len() {
            let Some(found) = re.find_at(&source, position) else {
                break;
            };
            let next_is_digit = source[found.end()..]
                .chars()
                .next()
                .map(|c| c.is_ascii_digit());
            if next_is_digit == Some(true) {
                position = found.start() + 1;
                while position < source.len() && !source.is_char_boundary(position) {
                    position += 1;
                }
                continue;
            }
            let caps = re.captures_at(&source, found.start())?;
            let number = |index: usize| -> Option<i64> {
                caps.get(index).and_then(|m| m.as_str().parse::<i64>().ok())
            };
            let year = number(1)?;
            let month = number(2)?;
            let day = number(3)?;
            if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
                position = found.start() + 1;
                while position < source.len() && !source.is_char_boundary(position) {
                    position += 1;
                }
                continue;
            }
            let hour = number(4).unwrap_or(0);
            let minute = number(5).unwrap_or(0);
            let second = number(6).unwrap_or(0);
            let date = NaiveDate::from_ymd_opt(year as i32, month as u32, day as u32)?;
            let naive = date.and_hms_opt(hour as u32, minute as u32, second as u32)?;
            let local = Local.from_local_datetime(&naive).single()?;
            let matched = found.as_str();
            let lead = if matched.chars().next().map(|c| c.is_ascii_digit()) == Some(true) {
                0
            } else {
                1
            };
            return Some(LocalDateMatch {
                timestamp: local.timestamp(),
                start: char_index(&source, found.start()) + lead,
                end: char_index(&source, found.end()),
            });
        }
    }
    None
}

/// Extracts a date written in the file name, as local-time Unix seconds.
pub fn parse_local_date_from_name(raw: &str) -> Option<i64> {
    find_local_date(raw).map(|found| found.timestamp)
}

/// Removes a date already extracted from a file name so the work title does not
/// repeat it; a name that is nothing but a date returns an empty string.
pub fn strip_local_date_from_name(raw: &str) -> String {
    let Some(found) = find_local_date(raw) else {
        return raw.to_string();
    };
    let chars: Vec<char> = raw.chars().collect();
    let left: String = chars[..found.start.min(chars.len())].iter().collect();
    let right: String = chars[found.end.min(chars.len())..].iter().collect();
    let separator = regex(r"[\s\-－—–_.]+");
    let left_sep = separator
        .find_iter(&left)
        .last()
        .filter(|m| m.end() == left.len())
        .map(|m| m.as_str().to_string());
    let right_sep = separator
        .find_at(&right, 0)
        .filter(|m| m.start() == 0)
        .map(|m| m.as_str().to_string());
    let left_body = match &left_sep {
        Some(sep) => left[..left.len() - sep.len()].to_string(),
        None => left.clone(),
    };
    let right_body = match &right_sep {
        Some(sep) => right[sep.len()..].to_string(),
        None => right.clone(),
    };
    if left_body.is_empty() && right_body.is_empty() {
        return String::new();
    }
    if left_body.is_empty() {
        return right_body;
    }
    if right_body.is_empty() {
        return left_body;
    }
    format!(
        "{}{}{}",
        left_body,
        left_sep.or(right_sep).unwrap_or_default(),
        right_body
    )
}

/// Splits a numbered suffix shared by same-name files (`名字_1`, `名字_2`).
pub fn gallery_base_name(stem: &str) -> (String, i64) {
    let Some(caps) = regex(r"^(.*?)_+(\d+)$").captures(stem) else {
        return (stem.to_string(), 0);
    };
    let base = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    if base.is_empty() {
        return (stem.to_string(), 0);
    }
    let index = caps
        .get(2)
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .unwrap_or(0);
    (base.to_string(), index)
}

fn video_base_name(stem: &str) -> (String, i64, bool) {
    let (base, index) = gallery_base_name(stem);
    if base != stem || index != 0 {
        return (base, index, false);
    }
    let Some(caps) = regex(r"^(.*?[^\d\s])(\d{1,3})$").captures(stem) else {
        return (stem.to_string(), 0, false);
    };
    let base = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    if base.is_empty() {
        return (stem.to_string(), 0, false);
    }
    let index = caps
        .get(2)
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .unwrap_or(0);
    (base.to_string(), index, true)
}

fn normalize_group_key(raw: &str) -> String {
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.trim().to_lowercase()
}

fn local_date_key(timestamp: i64) -> String {
    match Local.timestamp_opt(timestamp, 0).single() {
        Some(date) => format!("{}-{}-{}", date.year(), date.month(), date.day()),
        None => String::new(),
    }
}

fn series_prefix(title: &str) -> String {
    let cleaned = strip_local_date_from_name(title)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return String::new();
    }
    let separator = regex(r"[\s\-－—–_:：·]");
    let head = match separator.find(&cleaned) {
        Some(found) if found.start() > 0 => cleaned[..found.start()].trim().to_string(),
        _ => cleaned.clone(),
    };
    if head.chars().count() >= 2 {
        head
    } else {
        cleaned
    }
}

fn natural_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let mut l = left.chars().peekable();
    let mut r = right.chars().peekable();
    loop {
        match (l.peek().copied(), r.peek().copied()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (Some(a), Some(b)) => {
                if a.is_ascii_digit() && b.is_ascii_digit() {
                    let mut ln = String::new();
                    while let Some(c) = l.peek().copied() {
                        if c.is_ascii_digit() {
                            ln.push(c);
                            l.next();
                        } else {
                            break;
                        }
                    }
                    let mut rn = String::new();
                    while let Some(c) = r.peek().copied() {
                        if c.is_ascii_digit() {
                            rn.push(c);
                            r.next();
                        } else {
                            break;
                        }
                    }
                    let lv: u128 = ln.parse().unwrap_or(0);
                    let rv: u128 = rn.parse().unwrap_or(0);
                    match lv.cmp(&rv) {
                        std::cmp::Ordering::Equal => continue,
                        other => return other,
                    }
                }
                let ordering = a.cmp(&b);
                l.next();
                r.next();
                if ordering != std::cmp::Ordering::Equal {
                    return ordering;
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct DirFile {
    name: String,
    path: PathBuf,
    created_ms: i64,
}

fn file_time_ms(path: &Path) -> i64 {
    let Ok(info) = std::fs::metadata(path) else {
        return 0;
    };
    let created = info.created().ok().or_else(|| info.modified().ok());
    created
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn list_files(directory: &Path) -> (Vec<DirFile>, Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return (Vec::new(), Vec::new());
    };
    let mut files = Vec::new();
    let mut directories = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || IGNORED_FILES.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        let full = entry.path();
        let Ok(info) = entry.metadata() else { continue };
        if info.is_dir() {
            directories.push(full);
            continue;
        }
        if !info.is_file() {
            continue;
        }
        let extension = extension_of(&name);
        if !VIDEO_EXTENSIONS.contains(&extension.as_str())
            && !IMAGE_EXTENSIONS.contains(&extension.as_str())
            && !is_local_text_file_name(&name)
        {
            continue;
        }
        files.push(DirFile {
            name,
            created_ms: file_time_ms(&full),
            path: full,
        });
    }
    (files, directories)
}

fn file_published_at(file: &DirFile) -> i64 {
    if let Some(dated) = parse_local_date_from_name(&file.name) {
        return dated;
    }
    file.created_ms / 1000
}

#[derive(Debug, Clone)]
struct GroupFile {
    index: i64,
    file: DirFile,
    loose: bool,
}

#[derive(Debug, Clone)]
struct NameGroup {
    base: String,
    files: Vec<GroupFile>,
    series: Option<LocalWorkName>,
}

fn compare_group_files(left: &GroupFile, right: &GroupFile) -> std::cmp::Ordering {
    left.index
        .cmp(&right.index)
        .then_with(|| natural_cmp(&left.file.name, &right.file.name))
}

fn group_by_name(files: &[DirFile], target: &mut BTreeMap<String, NameGroup>, video: bool) {
    for file in files {
        let stem = stem_of(&file.name);
        let (base, index, loose) = if video {
            video_base_name(&stem)
        } else {
            let (base, index) = gallery_base_name(&stem);
            (base, index, false)
        };
        let key = normalize_group_key(&base);
        let group = target.entry(key).or_insert_with(|| NameGroup {
            base: base.clone(),
            files: Vec::new(),
            series: None,
        });
        group.files.push(GroupFile {
            index,
            file: file.clone(),
            loose,
        });
    }
    for group in target.values_mut() {
        if group.files.len() == 1 && group.files[0].loose {
            let only = group.files[0].clone();
            group.base = stem_of(&only.file.name);
            group.files = vec![GroupFile {
                index: 0,
                file: only.file,
                loose: false,
            }];
        }
        group.files.sort_by(compare_group_files);
    }
}

fn series_match_key(base: &str, file: &DirFile, title_first: bool) -> Option<String> {
    let parsed = parse_local_work_name(base, title_first);
    let author_id = parsed.author_id.clone()?;
    if parsed.author.is_empty() || parsed.title.is_empty() {
        return None;
    }
    let prefix = series_prefix(&parsed.title);
    if prefix.is_empty() {
        return None;
    }
    let date_key = local_date_key(
        parse_local_date_from_name(&file.name).unwrap_or_else(|| file_published_at(file)),
    );
    Some(
        [
            normalize_group_key(&parsed.author),
            normalize_group_key(&author_id),
            normalize_group_key(&date_key),
            normalize_group_key(&prefix),
        ]
        .join("\u{0}"),
    )
}

fn merge_series_groups(groups: Vec<NameGroup>, title_first: bool) -> Vec<NameGroup> {
    let mut merged: Vec<NameGroup> = Vec::new();
    let mut series: BTreeMap<String, Vec<NameGroup>> = BTreeMap::new();
    for group in groups {
        let key = group
            .files
            .first()
            .and_then(|first| series_match_key(&group.base, &first.file, title_first));
        match key {
            None => merged.push(group),
            Some(key) => series.entry(key).or_default().push(group),
        }
    }
    for (_, list) in series {
        if list.len() == 1 {
            merged.push(list.into_iter().next().unwrap());
            continue;
        }
        let parsed = parse_local_work_name(&list[0].base, title_first);
        let mut files: Vec<GroupFile> = list.into_iter().flat_map(|group| group.files).collect();
        files.sort_by(compare_group_files);
        merged.push(NameGroup {
            base: String::new(),
            files,
            series: Some(LocalWorkName {
                title: series_prefix(&parsed.title),
                author: parsed.author,
                author_id: parsed.author_id,
            }),
        });
    }
    merged
}

fn work_title(raw: &str) -> String {
    let stripped = strip_local_date_from_name(raw).trim().to_string();
    if stripped.is_empty() {
        "未命名作品".to_string()
    } else {
        stripped
    }
}

/// A work discovered in a local folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedLocalWork {
    pub kind: String,
    pub title: String,
    pub author: String,
    pub author_id: Option<String>,
    /// Unix seconds: from the file name when it carries a date, else file time.
    pub published_at: i64,
    pub video_path: Option<String>,
    pub video_paths: Vec<String>,
    pub image_paths: Vec<String>,
    pub text_path: Option<String>,
}

impl ScannedLocalWork {
    pub fn to_value(&self) -> Value {
        let mut out = serde_json::Map::new();
        out.insert("kind".into(), json!(self.kind));
        out.insert("title".into(), json!(self.title));
        out.insert("author".into(), json!(self.author));
        out.insert(
            "authorId".into(),
            self.author_id
                .as_ref()
                .map(|id| json!(id))
                .unwrap_or(Value::Null),
        );
        out.insert("publishedAt".into(), json!(self.published_at));
        if let Some(path) = &self.video_path {
            out.insert("videoPath".into(), json!(path));
        }
        if !self.video_paths.is_empty() {
            out.insert("videoPaths".into(), json!(self.video_paths));
        }
        if !self.image_paths.is_empty() {
            out.insert("imagePaths".into(), json!(self.image_paths));
        }
        if let Some(path) = &self.text_path {
            out.insert("textPath".into(), json!(path));
        }
        Value::Object(out)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedLocalChild {
    pub title: String,
    pub path: String,
    pub works: Vec<ScannedLocalWork>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedLocalFolder {
    pub title: String,
    pub path: String,
    pub works: Vec<ScannedLocalWork>,
    pub children: Vec<ScannedLocalChild>,
}

impl ScannedLocalFolder {
    pub fn to_value(&self) -> Value {
        json!({
            "title": self.title,
            "path": self.path,
            "works": self.works.iter().map(ScannedLocalWork::to_value).collect::<Vec<_>>(),
            "children": self.children.iter().map(|child| json!({
                "title": child.title,
                "path": child.path,
                "works": child.works.iter().map(ScannedLocalWork::to_value).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        })
    }
}

fn is_image_file(file: &DirFile) -> bool {
    IMAGE_EXTENSIONS.contains(&extension_of(&file.name).as_str())
}

fn scan_video_works(files: &[DirFile], title_first: bool) -> Vec<ScannedLocalWork> {
    let video_files: Vec<DirFile> = files
        .iter()
        .filter(|file| VIDEO_EXTENSIONS.contains(&extension_of(&file.name).as_str()))
        .cloned()
        .collect();
    let mut groups: BTreeMap<String, NameGroup> = BTreeMap::new();
    group_by_name(&video_files, &mut groups, true);
    let mut works = Vec::new();
    for group in merge_series_groups(groups.into_values().collect(), title_first) {
        let Some(first) = group.files.first() else {
            continue;
        };
        let parsed = group
            .series
            .clone()
            .unwrap_or_else(|| parse_local_work_name(&group.base, title_first));
        let dated = group
            .files
            .iter()
            .find_map(|entry| parse_local_date_from_name(&entry.file.name));
        let video_paths: Vec<String> = group
            .files
            .iter()
            .map(|entry| entry.file.path.to_string_lossy().to_string())
            .collect();
        let title_source = if !parsed.title.is_empty() {
            parsed.title.clone()
        } else if parsed.author.is_empty() {
            group.base.clone()
        } else {
            String::new()
        };
        works.push(ScannedLocalWork {
            kind: "video".into(),
            title: work_title(&title_source),
            author: parsed.author,
            author_id: parsed.author_id,
            published_at: dated.unwrap_or_else(|| file_published_at(&first.file)),
            video_path: video_paths.first().cloned(),
            video_paths,
            image_paths: Vec::new(),
            text_path: None,
        });
    }
    works
}

fn text_stem(name: &str) -> String {
    if name.to_ascii_lowercase().ends_with(".json.gz") {
        return name[..name.len() - ".json.gz".len()].to_string();
    }
    stem_of(name)
}

fn scan_text_works(files: &[DirFile], title_first: bool) -> Vec<ScannedLocalWork> {
    let mut works = Vec::new();
    for file in files {
        if !is_local_text_file_name(&file.name) {
            continue;
        }
        let stem = text_stem(&file.name);
        let parsed = parse_local_work_name(&stem, title_first);
        let title_source = if !parsed.title.is_empty() {
            parsed.title.clone()
        } else if parsed.author.is_empty() {
            stem.clone()
        } else {
            String::new()
        };
        works.push(ScannedLocalWork {
            kind: "text".into(),
            title: work_title(&title_source),
            author: parsed.author,
            author_id: parsed.author_id,
            published_at: parse_local_date_from_name(&file.name)
                .unwrap_or_else(|| file_published_at(file)),
            video_path: None,
            video_paths: Vec::new(),
            image_paths: Vec::new(),
            text_path: Some(file.path.to_string_lossy().to_string()),
        });
    }
    works
}

fn scan_gallery_works(groups: Vec<NameGroup>, title_first: bool) -> Vec<ScannedLocalWork> {
    let mut works = Vec::new();
    for group in merge_series_groups(groups, title_first) {
        let Some(first) = group.files.first() else {
            continue;
        };
        let parsed = group
            .series
            .clone()
            .unwrap_or_else(|| parse_local_work_name(&group.base, title_first));
        let dated = group
            .files
            .iter()
            .find_map(|entry| parse_local_date_from_name(&entry.file.name));
        let title_source = if !parsed.title.is_empty() {
            parsed.title.clone()
        } else if parsed.author.is_empty() {
            group.base.clone()
        } else {
            String::new()
        };
        works.push(ScannedLocalWork {
            kind: "gallery".into(),
            title: work_title(&title_source),
            author: parsed.author,
            author_id: parsed.author_id,
            published_at: dated.unwrap_or_else(|| file_published_at(&first.file)),
            video_path: None,
            video_paths: Vec::new(),
            image_paths: group
                .files
                .iter()
                .map(|entry| entry.file.path.to_string_lossy().to_string())
                .collect(),
            text_path: None,
        });
    }
    works
}

fn is_title_first_directory(directory: &Path) -> bool {
    directory.components().any(|component| {
        TITLE_FIRST_DIRECTORIES
            .iter()
            .any(|name| component.as_os_str().to_string_lossy().to_ascii_lowercase() == *name)
    })
}

fn compare_works(left: &ScannedLocalWork, right: &ScannedLocalWork) -> std::cmp::Ordering {
    left.published_at
        .cmp(&right.published_at)
        .then_with(|| natural_cmp(&left.title, &right.title))
}

/// Scans one folder: files directly inside become the drawer's own works, and
/// each direct subfolder becomes a local favorite folder with its own works.
/// Gallery images sharing a base name are merged into one work even when they
/// sit in different direct subfolders; that merged work belongs to the scanned
/// folder itself.
pub fn scan_local_folder(directory: &Path) -> ScannedLocalFolder {
    let (files, directories) = list_files(directory);
    let mut child_directories = directories;
    child_directories
        .sort_by(|left, right| natural_cmp(&left.to_string_lossy(), &right.to_string_lossy()));
    let child_files: Vec<Vec<DirFile>> = child_directories
        .iter()
        .map(|child| list_files(child).0)
        .collect();
    let mut levels: Vec<Vec<DirFile>> = vec![files];
    levels.extend(child_files);

    let mut image_groups: Vec<BTreeMap<String, NameGroup>> = levels
        .iter()
        .map(|level| {
            let mut groups: BTreeMap<String, NameGroup> = BTreeMap::new();
            let images: Vec<DirFile> = level
                .iter()
                .filter(|file| is_image_file(file))
                .cloned()
                .collect();
            group_by_name(&images, &mut groups, false);
            groups
        })
        .collect();

    let mut level_counts: BTreeMap<String, usize> = BTreeMap::new();
    for groups in &image_groups {
        for key in groups.keys() {
            *level_counts.entry(key.clone()).or_insert(0) += 1;
        }
    }
    for (key, count) in level_counts {
        if count < 2 {
            continue;
        }
        let mut base = String::new();
        let mut merged: Vec<GroupFile> = Vec::new();
        for groups in image_groups.iter_mut() {
            if let Some(group) = groups.remove(&key) {
                if base.is_empty() {
                    base = group.base.clone();
                }
                merged.extend(group.files);
            }
        }
        merged.sort_by(compare_group_files);
        image_groups[0].insert(
            key,
            NameGroup {
                base,
                files: merged,
                series: None,
            },
        );
    }

    let mut level_directories: Vec<PathBuf> = vec![directory.to_path_buf()];
    level_directories.extend(child_directories.iter().cloned());

    let works_for_level = |level_index: usize| -> Vec<ScannedLocalWork> {
        let title_first = is_title_first_directory(&level_directories[level_index]);
        let mut works = scan_video_works(&levels[level_index], title_first);
        works.extend(scan_gallery_works(
            image_groups[level_index].values().cloned().collect(),
            title_first,
        ));
        works.extend(scan_text_works(&levels[level_index], title_first));
        works.sort_by(compare_works);
        works
    };

    let works = works_for_level(0);
    let children: Vec<ScannedLocalChild> = child_directories
        .iter()
        .enumerate()
        .map(|(index, child)| ScannedLocalChild {
            title: child
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default(),
            path: child.to_string_lossy().to_string(),
            works: works_for_level(index + 1),
        })
        .collect();

    ScannedLocalFolder {
        title: directory
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default(),
        path: directory.to_string_lossy().to_string(),
        works,
        children,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_book_file_names() {
        assert!(is_local_text_file_name("book.epub"));
        assert!(is_local_text_file_name("BOOK.EPUB"));
        assert!(is_local_text_file_name("data.json.gz"));
        assert!(!is_local_text_file_name("clip.mp4"));
    }

    #[test]
    fn parses_author_and_title_from_file_names() {
        let parsed = parse_local_work_name("作者(MS4wLjABAAAA1234)-标题", false);
        assert_eq!(parsed.author, "作者");
        assert_eq!(parsed.author_id.as_deref(), Some("MS4wLjABAAAA1234"));
        assert_eq!(parsed.title, "标题");

        let parsed = parse_local_work_name("@user_name 标题", false);
        assert_eq!(parsed.author_id.as_deref(), Some("user_name"));
        assert_eq!(parsed.title, "标题");

        let parsed = parse_local_work_name("作者-标题", false);
        assert_eq!(parsed.author, "作者");
        assert_eq!(parsed.author_id, None);
        assert_eq!(parsed.title, "标题");

        // A bracketed number stays part of the title.
        let parsed = parse_local_work_name("X(5)", false);
        assert_eq!(parsed.title, "X(5)");
        assert_eq!(parsed.author, "");

        // A date prefix is not an author, so the whole name stays the title.
        let parsed = parse_local_work_name("20240502-标题", false);
        assert_eq!(parsed.author, "");
        assert_eq!(parsed.title, "20240502-标题");
    }

    #[test]
    fn parses_title_first_download_names() {
        let parsed = parse_local_work_name("（原创）标题_-_示例站点", true);
        assert_eq!(parsed.title, "（原创）标题");
        assert_eq!(parsed.author, "");
        let parsed = parse_local_work_name("没有短横线", true);
        assert_eq!(parsed.title, "没有短横线");
    }

    #[test]
    fn extracts_and_strips_dates_from_names() {
        assert!(parse_local_date_from_name("2024-05-01 12:30 标题").is_some());
        assert!(parse_local_date_from_name("IMG_20240501_123045").is_some());
        assert!(parse_local_date_from_name("无日期").is_none());
        // Author ids written as `@id` / `(id)` are masked, so their digits are
        // never read as a date; a bare `名字19971010` keeps TS behaviour (a date).
        assert!(parse_local_date_from_name("@Luofei19971010-标题").is_none());
        assert!(parse_local_date_from_name("作者(Luofei19971010)-标题").is_none());
        assert!(parse_local_date_from_name("Luofei19971010-标题").is_some());
        assert_eq!(strip_local_date_from_name("20240501"), "");
        assert_eq!(strip_local_date_from_name("标题-20240501"), "标题");
    }

    #[test]
    fn splits_numbered_suffixes() {
        assert_eq!(gallery_base_name("名字_1"), ("名字".to_string(), 1));
        assert_eq!(gallery_base_name("名字__16"), ("名字".to_string(), 16));
        assert_eq!(gallery_base_name("名字"), ("名字".to_string(), 0));
        assert_eq!(video_base_name("名字2"), ("名字".to_string(), 2, true));
    }

    #[test]
    fn scans_videos_galleries_and_text_works() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("作者(id1)-第一集.mp4"), "v").unwrap();
        std::fs::write(root.path().join("作者(id1)-第一集_2.mp4"), "v").unwrap();
        std::fs::write(root.path().join("图集_1.jpg"), "i").unwrap();
        std::fs::write(root.path().join("图集_2.jpg"), "i").unwrap();
        std::fs::write(root.path().join("书.epub"), "t").unwrap();
        std::fs::write(root.path().join("thumbs.db"), "x").unwrap();
        std::fs::write(root.path().join("忽略.txt.bak"), "x").unwrap();
        std::fs::create_dir_all(root.path().join("子夹")).unwrap();
        std::fs::write(root.path().join("子夹").join("子作品.mp4"), "v").unwrap();

        let scanned = scan_local_folder(root.path());
        let kinds: Vec<&str> = scanned.works.iter().map(|w| w.kind.as_str()).collect();
        assert!(kinds.contains(&"video"));
        assert!(kinds.contains(&"gallery"));
        assert!(kinds.contains(&"text"));
        let video = scanned
            .works
            .iter()
            .find(|work| work.kind == "video")
            .unwrap();
        assert_eq!(video.video_paths.len(), 2);
        let gallery = scanned
            .works
            .iter()
            .find(|work| work.kind == "gallery")
            .unwrap();
        assert_eq!(gallery.image_paths.len(), 2);
        assert_eq!(scanned.children.len(), 1);
        assert_eq!(scanned.children[0].title, "子夹");
        assert_eq!(scanned.children[0].works.len(), 1);
        // Ignored files never become works.
        assert!(scanned
            .works
            .iter()
            .all(|work| !work.title.contains("thumbs")));
    }
}
