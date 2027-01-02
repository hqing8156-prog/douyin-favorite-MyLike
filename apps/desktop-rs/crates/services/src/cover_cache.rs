//! `main/cover-cache.ts`: cover cache naming, type sniffing, directory rules and
//! migration. Pure logic + local filesystem only.

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const COVER_CACHE_MAX_BYTES: u64 = 8_000_000;

/// Query parameters that describe the image rather than grant access to it.
const STABLE_COVER_PARAMS: [&str; 2] = ["sh", "sc"];

/// Every extension a cached cover may have on disk, including the legacy `.img`.
pub const COVER_CACHE_EXTENSIONS: [&str; 7] =
    [".jpg", ".png", ".gif", ".webp", ".avif", ".svg", ".img"];

fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Identity of a cover image: CDN host, object path and crop parameters.
/// Signature parameters (`x-expires` / `x-signature` / `l`) are re-issued on
/// every sync, so hashing them would turn each re-signed URL into a new entry.
pub fn cover_cache_key(url: &str) -> String {
    let Ok(parsed) = url::Url::parse(url) else {
        return url.to_string();
    };
    let mut kept: Vec<String> = Vec::new();
    for name in STABLE_COVER_PARAMS {
        if let Some(value) = parsed.query_pairs().find(|(k, _)| k == name) {
            kept.push(format!("{}={}", name, value.1));
        }
    }
    let base = format!(
        "{}//{}{}",
        parsed.scheme(),
        parsed.host_str().unwrap_or(""),
        parsed.path()
    );
    if kept.is_empty() {
        base
    } else {
        format!("{base}?{}", kept.join("&"))
    }
}

/// Extension for a sniffed image content type; unknown types keep the legacy name.
pub fn image_extension(content_type: &str) -> &'static str {
    match content_type {
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/avif" => ".avif",
        "image/svg+xml" => ".svg",
        _ => ".img",
    }
}

/// Cache files this app wrote: a sha256 hex name plus a known image extension.
pub fn is_cover_cache_name(name: &str) -> bool {
    let Some((hash, extension)) = name.rsplit_once('.') else {
        return false;
    };
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && COVER_CACHE_EXTENSIONS.contains(&format!(".{extension}").as_str())
}

/// Bytes used by cover cache files, ignoring unrelated files in a custom directory.
pub fn cover_cache_bytes(directory: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut bytes = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_cover_cache_name(&name) {
            continue;
        }
        if let Ok(info) = entry.metadata() {
            if info.is_file() {
                bytes += info.len();
            }
        }
    }
    bytes
}

/// Deletes only cover cache files this app created; returns the removed bytes.
pub fn clear_cover_cache_files(directory: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut bytes = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_cover_cache_name(&name) {
            continue;
        }
        let Ok(info) = entry.metadata() else { continue };
        if !info.is_file() {
            continue;
        }
        // Files locked by a current cover response are retried on the next clear.
        if std::fs::remove_file(entry.path()).is_ok() {
            bytes += info.len();
        }
    }
    bytes
}

fn stable_cover_hash(url: &str) -> String {
    sha256_hex(&cover_cache_key(url))
}

/// Stable cache name for a remote cover URL, with an extension matching its bytes.
pub fn cover_cache_name(url: &str, bytes: &[u8]) -> String {
    format!(
        "{}{}",
        stable_cover_hash(url),
        image_extension(image_content_type(bytes))
    )
}

/// Candidate cache names for a remote cover URL, for lookups without knowing its type.
pub fn cover_cache_names(url: &str) -> Vec<String> {
    let hash = stable_cover_hash(url);
    COVER_CACHE_EXTENSIONS
        .iter()
        .map(|extension| format!("{hash}{extension}"))
        .collect()
}

/// Name used before signature-independent keys existed; the protocol handler
/// still reads it so covers cached by older builds stay usable.
pub fn legacy_cover_cache_name(url: &str) -> String {
    format!("{}.img", sha256_hex(url))
}

/// Node `path.isAbsolute` semantics (Windows accepts `/x` and `\x` as well).
pub fn is_absolute_path(value: &str) -> bool {
    if cfg!(windows) {
        let bytes = value.as_bytes();
        if bytes.is_empty() {
            return false;
        }
        if bytes[0] == b'/' || bytes[0] == b'\\' {
            return true;
        }
        bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\')
    } else {
        value.starts_with('/')
    }
}

/// A custom directory only counts when it is an absolute path.
pub fn cover_cache_dir(value: Option<&str>) -> Option<String> {
    let trimmed = value.unwrap_or("").trim();
    if trimmed.is_empty() || !is_absolute_path(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

/// Effective cache directory for a preference value.
pub fn resolve_cover_cache_dir(value: Option<&str>, user_data: &str) -> PathBuf {
    match cover_cache_dir(value) {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(user_data).join("covers"),
    }
}

fn normalized(path: &str) -> PathBuf {
    let candidate = Path::new(path);
    let absolute = if is_absolute_path(path) {
        candidate.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(candidate)
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Moves cached covers to a new directory when the preference changes. Files in
/// a user-selected directory other than our image cache are never touched.
/// Returns the number of moved files.
pub fn migrate_cover_cache(source: &str, destination: &str) -> usize {
    if normalized(source) == normalized(destination) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(source) else {
        return 0;
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    let covers: Vec<String> = names
        .into_iter()
        .filter(|name| {
            COVER_CACHE_EXTENSIONS
                .iter()
                .any(|extension| name.ends_with(extension))
        })
        .collect();
    if covers.is_empty() {
        return 0;
    }
    if std::fs::create_dir_all(destination).is_err() {
        return 0;
    }
    let mut moved = 0;
    for name in covers {
        let from = Path::new(source).join(&name);
        let to = Path::new(destination).join(&name);
        let result = if to.exists() {
            std::fs::remove_file(&from)
        } else if std::fs::rename(&from, &to).is_ok() {
            Ok(())
        } else {
            // Cross-device move: copy then remove.
            std::fs::copy(&from, &to).and_then(|_| std::fs::remove_file(&from))
        };
        if result.is_ok() {
            moved += 1;
        }
    }
    moved
}

/// Covers are stored with an extension derived from magic bytes instead of
/// trusting the remote header.
pub fn image_content_type(bytes: &[u8]) -> &'static str {
    let head_len = bytes.len().min(512);
    let head: String = bytes[..head_len].iter().map(|b| *b as char).collect();
    let head = head.trim_start();
    if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
        return "image/svg+xml";
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return "image/jpeg";
    }
    if bytes.len() >= 8 && bytes[0] == 0x89 && &bytes[1..4] == b"PNG" {
        return "image/png";
    }
    if bytes.len() >= 6 && &bytes[0..4] == b"GIF8" {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        return "image/avif";
    }
    "application/octet-stream"
}

#[cfg(test)]
mod tests {
    use super::*;

    const JPEG: [u8; 4] = [0xff, 0xd8, 0xff, 0xe0];
    const PNG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    #[test]
    fn hashes_cover_urls_into_stable_names_with_a_real_extension() {
        let name = cover_cache_name("https://p3.douyinpic.com/a.jpeg", &JPEG);
        assert!(name.ends_with(".jpg"));
        assert!(is_cover_cache_name(&name));
        let png = cover_cache_name("https://p3.douyinpic.com/a.jpeg", &PNG);
        assert!(png.ends_with(".png"));
        assert_eq!(
            name,
            cover_cache_name("https://p3.douyinpic.com/a.jpeg", &JPEG)
        );
        assert_ne!(
            name,
            cover_cache_name("https://p3.douyinpic.com/b.jpeg", &JPEG)
        );
    }

    #[test]
    fn offers_candidate_names_for_every_extension() {
        let names = cover_cache_names("https://p3.douyinpic.com/a.jpeg");
        assert_eq!(names.len(), COVER_CACHE_EXTENSIONS.len());
        assert!(names.iter().all(|name| is_cover_cache_name(name)));
        assert!(names.iter().any(|name| name.ends_with(".jpg")));
        assert!(names.iter().any(|name| name.ends_with(".img")));
    }

    #[test]
    fn keeps_one_cache_name_when_a_signed_url_is_reissued() {
        let base = "https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/a~noop.jpeg";
        let first =
            format!("{base}?lk3s=1&x-expires=1794366000&x-signature=abc%3D&from=1&l=20261028");
        let second =
            format!("{base}?lk3s=1&x-expires=1796999999&x-signature=xyz%3D&from=1&l=20261119");
        assert_eq!(
            cover_cache_name(&first, &JPEG),
            cover_cache_name(&second, &JPEG)
        );
        assert_ne!(
            legacy_cover_cache_name(&first),
            legacy_cover_cache_name(&second)
        );
        assert_ne!(
            cover_cache_name(&first, &JPEG),
            cover_cache_name(
                "https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/b~noop.jpeg",
                &JPEG
            )
        );
    }

    #[test]
    fn keeps_crop_parameters_in_the_cache_key() {
        let key = cover_cache_key(
            "https://p3-pc-sign.douyinpic.com/a~tplv-dy-cropcenter:1:2.jpeg?sh=1_2&sc=cover&x-signature=x",
        );
        assert!(key.contains("sh=1_2"));
        assert!(key.contains("sc=cover"));
        assert!(!key.contains("x-signature"));
    }

    #[test]
    fn only_accepts_absolute_cache_directories() {
        assert!(cover_cache_dir(Some("")).is_none());
        assert!(cover_cache_dir(Some("  ")).is_none());
        assert!(cover_cache_dir(Some("covers")).is_none());
        let absolute = if cfg!(windows) {
            "C:\\covers"
        } else {
            "/tmp/covers"
        };
        assert_eq!(cover_cache_dir(Some(absolute)).as_deref(), Some(absolute));
    }

    #[test]
    fn sniffs_common_image_formats_from_magic_bytes() {
        assert_eq!(image_content_type(&JPEG), "image/jpeg");
        assert_eq!(image_content_type(&PNG), "image/png");
        assert_eq!(image_content_type(b"GIF89a"), "image/gif");
        assert_eq!(image_content_type(b"RIFF0000WEBP"), "image/webp");
        assert_eq!(
            image_content_type(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
            "image/svg+xml"
        );
        assert_eq!(
            image_content_type(b"not an image"),
            "application/octet-stream"
        );
    }

    #[test]
    fn migrates_cached_covers_and_leaves_unrelated_files_alone() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("old");
        let destination = root.path().join("new");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&destination).unwrap();
        std::fs::write(source.join("a.img"), "a").unwrap();
        std::fs::write(source.join("b.img"), "b").unwrap();
        std::fs::write(source.join("c.jpg"), "c").unwrap();
        std::fs::write(source.join("keep.txt"), "keep").unwrap();
        std::fs::write(destination.join("b.img"), "existing").unwrap();

        let moved = migrate_cover_cache(source.to_str().unwrap(), destination.to_str().unwrap());
        assert_eq!(moved, 3);
        let mut names: Vec<String> = std::fs::read_dir(&destination)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(names, vec!["a.img", "b.img", "c.jpg"]);
        let left: Vec<String> = std::fs::read_dir(&source)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(left, vec!["keep.txt"]);
        assert_eq!(
            migrate_cover_cache(source.to_str().unwrap(), source.to_str().unwrap()),
            0
        );
    }

    #[test]
    fn counts_and_clears_only_cache_files() {
        let root = tempfile::tempdir().unwrap();
        let name = cover_cache_name("https://p3.douyinpic.com/a.jpeg", &JPEG);
        std::fs::write(root.path().join(&name), vec![0u8; 10]).unwrap();
        std::fs::write(root.path().join("notes.txt"), "keep").unwrap();
        assert_eq!(cover_cache_bytes(root.path()), 10);
        assert_eq!(clear_cover_cache_files(root.path()), 10);
        assert_eq!(cover_cache_bytes(root.path()), 0);
        assert!(root.path().join("notes.txt").exists());
    }
}
