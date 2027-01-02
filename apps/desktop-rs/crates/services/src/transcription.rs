//! `src/shared/transcription.ts` — progress DTOs plus the pure helpers
//! (`parseWebVtt`, `parseWebVttCues`, `decodePcm16`, `splitTranscriptSentences`).
//!
//! The reconcile logic (1450 lines) lives in [`crate::transcription_reconcile`].
//! Everything here is deterministic and unit-tested against
//! `apps/desktop/tests/unit/transcription.test.ts`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

pub const TRANSCRIPTION_CHUNK_SECONDS: f64 = 30.0;
pub const TRANSCRIPTION_CHUNK_OVERLAP_SECONDS: f64 = 8.0;
pub const TRANSCRIPTION_PREVIEW_SECONDS: f64 = 10.0;

/// `TranscriptionPhase` (kebab-case on the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionPhase {
    #[serde(rename = "queued")]
    Queued,
    #[serde(rename = "checking-subtitles")]
    CheckingSubtitles,
    #[serde(rename = "extracting-subtitles")]
    ExtractingSubtitles,
    #[serde(rename = "loading-subtitle-model")]
    LoadingSubtitleModel,
    #[serde(rename = "recognizing-subtitles")]
    RecognizingSubtitles,
    #[serde(rename = "extracting")]
    Extracting,
    #[serde(rename = "loading-model")]
    LoadingModel,
    #[serde(rename = "recognizing")]
    Recognizing,
    #[serde(rename = "complete")]
    Complete,
}

impl TranscriptionPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::CheckingSubtitles => "checking-subtitles",
            Self::ExtractingSubtitles => "extracting-subtitles",
            Self::LoadingSubtitleModel => "loading-subtitle-model",
            Self::RecognizingSubtitles => "recognizing-subtitles",
            Self::Extracting => "extracting",
            Self::LoadingModel => "loading-model",
            Self::Recognizing => "recognizing",
            Self::Complete => "complete",
        }
    }
}

/// A readable line of the transcript with its place on the video timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedTranscriptSegment {
    pub time_seconds: f64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionResult {
    pub text: String,
    pub segments: Vec<TimedTranscriptSegment>,
}

/// `TranscriptionProgress` (`mylike:transcription-progress` payload).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionProgress {
    pub account_id: String,
    pub work_id: String,
    pub phase: TranscriptionPhase,
    pub current_chunk: i64,
    pub total_chunks: i64,
    pub text: String,
    /// Final timed lines; only present on the `complete` phase.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<TimedTranscriptSegment>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleOcrBlock {
    pub text: String,
    pub confidence: f64,
    pub bbox: BoundingBox,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct BoundingBox {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

/// Local OCR engine that read a burned-in subtitle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OcrSource {
    Tesseract,
    Guten,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedSubtitleCue {
    pub time_seconds: f64,
    pub text: String,
    /// OCR confidence in 0..1. Absent for embedded subtitle tracks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<OcrSource>,
    /// Vertical center of the printed line in the OCR frame, 0..1 from the top.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub center_y: Option<f64>,
    /// Horizontal center of the printed line in the OCR frame, 0..1 from the left.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub center_x: Option<f64>,
    /// Printed line height relative to the OCR frame.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height_ratio: Option<f64>,
}

impl TimedSubtitleCue {
    /// A cue with only the fields every caller must provide.
    pub fn new(time_seconds: f64, text: impl Into<String>) -> Self {
        Self {
            time_seconds,
            text: text.into(),
            confidence: None,
            source: None,
            center_y: None,
            center_x: None,
            height_ratio: None,
        }
    }
    pub fn with_confidence(mut self, confidence: f64) -> Self {
        self.confidence = Some(confidence);
        self
    }
    pub fn with_source(mut self, source: OcrSource) -> Self {
        self.source = Some(source);
        self
    }
    pub fn with_layout(mut self, center_y: f64, center_x: f64, height_ratio: f64) -> Self {
        self.center_y = Some(center_y);
        self.center_x = Some(center_x);
        self.height_ratio = Some(height_ratio);
        self
    }
    pub fn with_time(mut self, time_seconds: f64) -> Self {
        self.time_seconds = time_seconds;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedSpeechChunk {
    pub start_seconds: f64,
    pub text: String,
    /// Audio covered by this window; defaults to the full chunk length.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
}

impl TimedSpeechChunk {
    pub fn new(start_seconds: f64, text: impl Into<String>) -> Self {
        Self {
            start_seconds,
            text: text.into(),
            duration_seconds: None,
        }
    }
    pub fn with_duration(mut self, duration_seconds: f64) -> Self {
        self.duration_seconds = Some(duration_seconds);
        self
    }
}

/// Progress snapshot kept when a transcription is preempted or fails, so the
/// next attempt can resume from the last completed audio chunk.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionCheckpoint {
    pub resume_seconds: f64,
    pub preview_seconds: f64,
    pub speech_chunks: Vec<TimedSpeechChunk>,
    pub subtitle_cues: Vec<TimedSubtitleCue>,
    pub text: String,
}

// ---------------------------------------------------------------------------
// WebVTT
// ---------------------------------------------------------------------------

fn vtt_timestamp_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(?:([0-9]{1,3}):)?([0-9]{1,2}):([0-9]{1,2})(?:[.,]([0-9]{1,3}))?$")
            .expect("valid regex")
    })
}

fn tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]*>").expect("valid regex"))
}

fn brace_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{[^}]*\}").expect("valid regex"))
}

fn whitespace_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").expect("valid regex"))
}

fn blank_line_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\n{2,}").expect("valid regex"))
}

fn parse_vtt_timestamp(value: &str) -> Option<f64> {
    let captures = vtt_timestamp_regex().captures(value.trim())?;
    let number = |index: usize| -> f64 {
        captures
            .get(index)
            .map(|m| m.as_str().parse::<f64>().unwrap_or(0.0))
            .unwrap_or(0.0)
    };
    let hours = number(1);
    let minutes = number(2);
    let seconds = number(3);
    // `padEnd(3, '0')` on the fraction: `.5` → 500 ms, `.25` → 250 ms.
    let fraction = captures.get(4).map(|m| m.as_str()).unwrap_or("");
    let mut milliseconds = fraction.to_string();
    while milliseconds.len() < 3 {
        milliseconds.push('0');
    }
    let milliseconds: f64 = milliseconds[..3].parse().unwrap_or(0.0);
    Some(hours * 3600.0 + minutes * 60.0 + seconds + milliseconds / 1000.0)
}

/// Parses WebVTT into cues that keep their start time, for seekable transcripts.
pub fn parse_web_vtt_cues(input: &str) -> Vec<TimedTranscriptSegment> {
    let without_bom = input.strip_prefix('\u{feff}').unwrap_or(input);
    let unified = without_bom.replace("\r\n", "\n").replace('\r', "\n");
    let mut cues = Vec::new();
    for block in blank_line_regex().split(&unified) {
        let lines: Vec<&str> = block.split('\n').collect();
        let Some(timing_line) = lines.iter().position(|line| line.contains("-->")) else {
            continue;
        };
        let start = lines[timing_line].split("-->").next().unwrap_or("");
        let time_seconds = parse_vtt_timestamp(start).unwrap_or(0.0);
        let joined = lines[timing_line + 1..].join(" ");
        let text = clean_cue_text(&joined);
        if !text.is_empty() {
            cues.push(TimedTranscriptSegment { time_seconds, text });
        }
    }
    cues
}

fn clean_cue_text(value: &str) -> String {
    let mut text = tag_regex().replace_all(value, "").to_string();
    text = brace_regex().replace_all(&text, "").to_string();
    text = text.replace("\\N", " ");
    text = replace_ci(&text, "&amp;", "&");
    text = replace_ci(&text, "&lt;", "<");
    text = replace_ci(&text, "&gt;", ">");
    text = replace_ci(&text, "&quot;", "\"");
    text = text.replace("&#39;", "'");
    text = replace_ci(&text, "&nbsp;", " ");
    text = whitespace_regex().replace_all(&text, " ").to_string();
    text.trim().to_string()
}

/// Case-insensitive literal replacement (the `/gi` regexes in TS). Needles are
/// ASCII, so a byte-level scan can never split a multi-byte character.
fn replace_ci(haystack: &str, needle: &str, replacement: &str) -> String {
    let bytes = haystack.as_bytes();
    let width = needle.len();
    let mut out = String::with_capacity(haystack.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if index + width <= bytes.len()
            && bytes[index..index + width].eq_ignore_ascii_case(needle.as_bytes())
        {
            out.push_str(replacement);
            index += width;
            continue;
        }
        let mut step = 1;
        while index + step < bytes.len() && !haystack.is_char_boundary(index + step) {
            step += 1;
        }
        out.push_str(&haystack[index..index + step]);
        index += step;
    }
    out
}

/// `parseWebVtt`: the cue texts joined by newlines.
pub fn parse_web_vtt(input: &str) -> String {
    parse_web_vtt_cues(input)
        .into_iter()
        .map(|cue| cue.text)
        .collect::<Vec<_>>()
        .join("\n")
}

// ---------------------------------------------------------------------------
// PCM
// ---------------------------------------------------------------------------

/// Decodes little-endian PCM16 samples into normalized audio (`-1.0..1.0`).
pub fn decode_pcm16(pcm: &[u8]) -> Vec<f32> {
    let sample_count = pcm.len() / 2;
    let mut samples = Vec::with_capacity(sample_count);
    for index in 0..sample_count {
        let offset = index * 2;
        let value = i16::from_le_bytes([pcm[offset], pcm[offset + 1]]);
        samples.push(value as f32 / 32768.0);
    }
    samples
}

// ---------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------

const SENTENCE_ENDINGS: &str = "。！？!?；;…";
const SENTENCE_CLOSERS: &str = "”’」』】》〉)]\"'";

fn is_sentence_ending(character: char) -> bool {
    SENTENCE_ENDINGS.contains(character)
}

fn is_sentence_closer(character: char) -> bool {
    SENTENCE_CLOSERS.contains(character)
}

/// `splitTranscriptSentences`: readable sentences without breaking decimals or
/// quotes. Iterates code points (TS iterates UTF-16 units; every character it
/// tests is BMP, so the results are identical).
pub fn split_transcript_sentences(text: &str) -> Vec<String> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let normalized: Vec<char> = normalized.trim().chars().collect();
    if normalized.is_empty() {
        return Vec::new();
    }

    let mut sentences = Vec::new();
    let mut current = String::new();
    let mut index = 0usize;
    while index < normalized.len() {
        let character = normalized[index];
        current.push(character);
        let next = normalized.get(index + 1).copied();
        let previous = if index > 0 {
            normalized.get(index - 1).copied()
        } else {
            None
        };
        let is_decimal_point = character == '.'
            && previous.is_some_and(|c| c.is_ascii_digit())
            && next.is_some_and(|c| c.is_ascii_digit());
        let is_period = character == '.'
            && !is_decimal_point
            && (next.is_none() || next.is_some_and(|c| c.is_whitespace() || is_sentence_closer(c)));
        let is_ellipsis = character == '…' && next == Some('…');
        let is_sentence_end = !is_ellipsis
            && (is_sentence_ending(character) || is_period)
            && !next.is_some_and(is_sentence_ending);
        if is_sentence_end {
            while normalized
                .get(index + 1)
                .copied()
                .is_some_and(is_sentence_closer)
            {
                index += 1;
                current.push(normalized[index]);
            }
        }
        if character == '\n' || is_sentence_end {
            let sentence = current.trim().to_string();
            if !sentence.is_empty() {
                sentences.push(sentence);
            }
            current.clear();
        }
        index += 1;
    }
    let remainder = current.trim().to_string();
    if !remainder.is_empty() {
        sentences.push(remainder);
    }
    sentences
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_little_endian_pcm16_samples() {
        assert_eq!(
            decode_pcm16(&[0, 128, 0, 0, 0, 64]),
            vec![-1.0f32, 0.0, 0.5]
        );
    }

    #[test]
    fn splits_sentences_without_breaking_decimals_or_quotes() {
        assert_eq!(
            split_transcript_sentences(
                "第一句。第二句！第三句？比例是 3.14。\n他说：“你好。”然后……再见。"
            ),
            vec![
                "第一句。",
                "第二句！",
                "第三句？",
                "比例是 3.14。",
                "他说：“你好。”",
                "然后……",
                "再见。"
            ]
        );
    }

    #[test]
    fn returns_no_segments_for_empty_transcripts() {
        assert!(split_transcript_sentences(" \r\n ").is_empty());
        assert!(split_transcript_sentences("").is_empty());
    }

    #[test]
    fn extracts_readable_text_from_webvtt_cues() {
        assert_eq!(
            parse_web_vtt(
                "\u{feff}WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n<c.yellow>你好 &amp; 欢迎</c>\n\n00:00:01.000 --> 00:00:02.000\n第二行\n字幕"
            ),
            "你好 & 欢迎\n第二行 字幕"
        );
    }

    #[test]
    fn keeps_each_webvtt_cue_start_time() {
        assert_eq!(
            parse_web_vtt_cues(
                "WEBVTT\n\n00:00:01.500 --> 00:00:03.000\n<c.yellow>你好</c>\n\n01:02:03.250 --> 01:02:04.000\n第二行"
            ),
            vec![
                TimedTranscriptSegment {
                    time_seconds: 1.5,
                    text: "你好".into()
                },
                TimedTranscriptSegment {
                    time_seconds: 3723.25,
                    text: "第二行".into()
                },
            ]
        );
    }

    #[test]
    fn webvtt_cleanup_strips_tags_braces_and_entities() {
        assert_eq!(
            parse_web_vtt(
                "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n{\\an8}&#39;引号&#39;\\N换行&nbsp;结束"
            ),
            "'引号' 换行 结束"
        );
    }
}
