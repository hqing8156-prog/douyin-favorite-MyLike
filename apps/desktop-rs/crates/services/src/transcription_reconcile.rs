//! `src/shared/transcription-reconcile.ts` (1450 lines) — subtitle/OCR ↔ speech
//! reconciliation, ported 1:1.
//!
//! Fidelity notes:
//!
//! * **Offsets are character (code point) indices**, where TS uses UTF-16 code
//!   unit indices. Every offset in the algorithm is produced by walking
//!   characters and is only used to slice at character boundaries, or in
//!   ratios/“within twelve characters” windows that keep the same meaning for
//!   BMP text. Raw texts are therefore carried as `Vec<char>`.
//! * **Pinyin** comes from [`mylike_core::pinyin::phonetic_character`], which is
//!   generated from the exact `pinyin-pro` call TS uses (R7).
//! * **`snapToWordBoundary`** uses `Intl.Segmenter('zh', { granularity: 'word' })`
//!   (ICU dictionary segmentation). Rust has no ICU, so it is a
//!   [`WordSegmenter`] trait; the default [`IdentitySegmenter`] treats every
//!   character boundary as a word boundary (an inserted clause may split a
//!   Chinese word). S5 can inject an ICU-backed implementation.
//! * `matched` is a `Set<TimedSubtitleCue>` (object identity) in TS; here it is a
//!   `HashSet<usize>` of indices into the chunk's `subtitles`.

use crate::transcription::{
    split_transcript_sentences, OcrSource, SubtitleOcrBlock, TimedSpeechChunk, TimedSubtitleCue,
    TimedTranscriptSegment, TranscriptionResult, TRANSCRIPTION_CHUNK_OVERLAP_SECONDS,
    TRANSCRIPTION_CHUNK_SECONDS,
};
use mylike_core::pinyin::phonetic_character;
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

/// Vertical band of the cropped subtitle frame that may hold a burned-in line.
pub const SUBTITLE_BAND_MIN_CENTER_Y: f64 = 0.02;
pub const SUBTITLE_BAND_MAX_CENTER_Y: f64 = 0.98;

const OCR_CONFIDENCE_JITTER: f64 = 0.02;
/// Whole-line takeover is the most aggressive correction: only a near-perfect print joins.
const WHOLESALE_CUE_MIN_CONFIDENCE: f64 = 0.95;
const SUBTITLE_ROW_TOLERANCE: f64 = 0.04;
const SUBTITLE_MIN_HEIGHT_RATIO: f64 = 0.08;
const SUBTITLE_MAX_HEIGHT_RATIO: f64 = 0.24;
const SUBTITLE_MAX_OFF_CENTER_X: f64 = 0.22;
const INSERTION_MIN_CONFIDENCE: f64 = 0.9;
const INSERTION_MIN_LENGTH: usize = 4;
const INSERTION_MAX_LENGTH: usize = 24;
const INSERTION_ANCHOR_RUN: usize = 4;

// ---------------------------------------------------------------------------
// Public option / result types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MergeTranscriptOptions {
    /// Shortest suffix/prefix overlap accepted when stitching two speech windows.
    pub minimum_overlap: Option<usize>,
    /// Only start a new paragraph when the previous text ends a sentence.
    pub join_continuous_chunks: Option<bool>,
}

impl MergeTranscriptOptions {
    fn minimum_overlap(&self) -> usize {
        self.minimum_overlap.unwrap_or(4)
    }
    fn join_continuous_chunks(&self) -> bool {
        self.join_continuous_chunks.unwrap_or(false)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SubtitleOcrLineEntry {
    pub text: String,
    /// Smallest block confidence in 0..100, matching Tesseract's scale.
    pub confidence: f64,
    pub center_y: f64,
    pub center_x: f64,
    pub height_ratio: f64,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SubtitleOcrLine {
    pub text: String,
    pub confidence: f64,
    /// One entry per subtitle line, in the same order as `text`.
    pub lines: Vec<SubtitleOcrLineEntry>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SubtitleOcrOptions {
    pub minimum_height_ratio: Option<f64>,
    pub minimum_center_y: Option<f64>,
    pub maximum_center_y: Option<f64>,
    pub maximum_height_ratio: Option<f64>,
}

/// One already-timed window (`mergeTranscriptTimeline` input).
#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptChunk {
    pub start_seconds: f64,
    pub duration_seconds: Option<f64>,
    pub text: String,
}

impl TranscriptChunk {
    pub fn new(start_seconds: f64, text: impl Into<String>) -> Self {
        Self {
            start_seconds,
            duration_seconds: None,
            text: text.into(),
        }
    }
    pub fn with_duration(mut self, duration_seconds: f64) -> Self {
        self.duration_seconds = Some(duration_seconds);
        self
    }
}

/// ICU `Intl.Segmenter('zh', { granularity: 'word' })` stand-in.
pub trait WordSegmenter: Send + Sync {
    /// Character offsets of every word boundary in `text`.
    fn boundaries(&self, text: &[char]) -> Vec<usize>;
}

/// Default: every character boundary is a word boundary (no ICU in Rust).
#[derive(Debug, Default, Clone, Copy)]
pub struct IdentitySegmenter;

impl WordSegmenter for IdentitySegmenter {
    fn boundaries(&self, text: &[char]) -> Vec<usize> {
        (0..=text.len()).collect()
    }
}

// ---------------------------------------------------------------------------
// Regexes
// ---------------------------------------------------------------------------

fn keep_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\p{Han}\p{L}\p{N}]").expect("valid regex"))
}

fn punctuation_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[，。！？；：、,.!?;:]").expect("valid regex"))
}

fn screen_text_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r##"摄影|摄[／/]|供图|记者|来源|主办|赞助|责任编辑|通讯员|新华社|转载|出品|《|》|【|】|「|」|“|”|"|／|#|@"##,
        )
        .expect("valid regex")
    })
}

fn screen_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z][0-9]{3,}|[0-9]{3,}[A-Za-z]").expect("valid regex"))
}

fn screen_date_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(?:(?:19|20)[0-9]{2}年|[0-9]{1,2}月[0-9]{1,2}日)").expect("valid regex")
    })
}

fn screen_terminal_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[。，、；：！？.!?,;:]$").expect("valid regex"))
}

fn numeric_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[0-9０-９零〇一二三四五六七八九十百千万亿两]").expect("valid regex")
    })
}

fn english_word_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z]{2,}").expect("valid regex"))
}

fn ends_sentence_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"[。！？!?；;…]["'”’)\]}]*$"#).expect("valid regex"))
}

fn whitespace_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").expect("valid regex"))
}

fn trailing_punctuation_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[，。！？；：、\s]$").expect("valid regex"))
}

fn leading_punctuation_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[，。！？；：、\s]").expect("valid regex"))
}

fn sentence_break_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[。！？!?；;]").expect("valid regex"))
}

fn is_match_char(regex: &Regex, character: char) -> bool {
    let mut buffer = [0u8; 4];
    regex.is_match(character.encode_utf8(&mut buffer))
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn chars(value: &str) -> Vec<char> {
    value.chars().collect()
}

fn to_string(value: &[char]) -> String {
    value.iter().collect()
}

/// `text.slice(start, end)` with TS clamping (empty when `start >= end`).
fn slice_chars(text: &[char], start: usize, end: usize) -> Vec<char> {
    if start >= end || start >= text.len() {
        return Vec::new();
    }
    text[start..end.min(text.len())].to_vec()
}

fn slice(text: &[char], start: usize, end: usize) -> String {
    to_string(&slice_chars(text, start, end))
}

fn trim_chars(text: &[char]) -> Vec<char> {
    let value = to_string(text);
    chars(value.trim())
}

/// `[\p{Script=Han}\p{L}\p{N}]`
fn keeps(character: char) -> bool {
    is_match_char(keep_regex(), character)
}

fn strip_whitespace(value: &str) -> String {
    whitespace_regex().replace_all(value, "").to_string()
}

/// `normalizeForComparison`: phonetic tokens of every Han/letter/number char.
fn normalize_for_comparison(text: &[char]) -> Vec<String> {
    let mut tokens = Vec::with_capacity(text.len());
    for &character in text {
        if keeps(character) {
            tokens.push(phonetic_character(character));
        }
    }
    tokens
}

#[derive(Debug, Clone, Default)]
struct NormalizedText {
    characters: Vec<String>,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

impl NormalizedText {
    fn len(&self) -> usize {
        self.characters.len()
    }
    fn is_empty(&self) -> bool {
        self.characters.is_empty()
    }
}

fn normalize_with_offsets(text: &[char]) -> NormalizedText {
    let mut characters = Vec::with_capacity(text.len());
    let mut starts = Vec::with_capacity(text.len());
    let mut ends = Vec::with_capacity(text.len());
    for (raw_offset, &character) in text.iter().enumerate() {
        for token in normalize_for_comparison(&[character]) {
            characters.push(token);
            starts.push(raw_offset);
            ends.push(raw_offset + 1);
        }
    }
    NormalizedText {
        characters,
        starts,
        ends,
    }
}

/// `text.slice(start, start + length)` with clamping.
fn window(values: &[String], start: usize, length: usize) -> &[String] {
    if start >= values.len() {
        return &[];
    }
    &values[start..(start + length).min(values.len())]
}

fn edit_distance(left: &[String], right: &[String]) -> usize {
    let mut previous: Vec<usize> = (0..=right.len()).collect();
    for left_index in 1..=left.len() {
        let mut current = vec![0usize; right.len() + 1];
        current[0] = left_index;
        for right_index in 1..=right.len() {
            let substitute = previous[right_index - 1]
                + usize::from(left[left_index - 1] != right[right_index - 1]);
            let remove = previous[right_index] + 1;
            let insert = current[right_index - 1] + 1;
            current[right_index] = substitute.min(remove).min(insert);
        }
        previous = current;
    }
    previous[right.len()]
}

fn longest_common_subsequence_length(left: &[String], right: &[String]) -> usize {
    let mut previous = vec![0usize; right.len() + 1];
    for character in left {
        let mut current = vec![0usize; right.len() + 1];
        for index in 1..=right.len() {
            current[index] = if character == &right[index - 1] {
                previous[index - 1] + 1
            } else {
                previous[index].max(current[index - 1])
            };
        }
        previous = current;
    }
    previous[right.len()]
}

fn longest_common_token_run(left: &[String], right: &[String]) -> usize {
    let mut previous = vec![0usize; right.len() + 1];
    let mut best = 0usize;
    for token in left {
        let mut current = vec![0usize; right.len() + 1];
        for index in 1..=right.len() {
            if token == &right[index - 1] {
                let run = previous[index - 1] + 1;
                current[index] = run;
                if run > best {
                    best = run;
                }
            }
        }
        previous = current;
    }
    best
}

// ---------------------------------------------------------------------------
// Pronunciation similarity
// ---------------------------------------------------------------------------

const PINYIN_INITIALS: [&str; 23] = [
    "zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r",
    "z", "c", "s", "y", "w",
];
/// Sound pairs that ASR commonly confuses; each initial belongs to one group.
const INITIAL_CONFUSIONS: [&[&str]; 8] = [
    &["zh", "z"],
    &["ch", "c"],
    &["sh", "s"],
    &["b", "p"],
    &["d", "t"],
    &["g", "k", "h"],
    &["n", "l", "w"],
    &["j", "q", "x"],
];
/// -in/-ing and -en/-eng are routinely mixed up in Mandarin ASR.
const FINAL_CONFUSIONS: [&[&str]; 5] = [
    &["in", "ing"],
    &["en", "eng"],
    &["an", "ang"],
    &["ian", "iang"],
    &["uan", "uang"],
];

fn confused(groups: &[&[&str]], value: &str) -> String {
    for members in groups {
        if members.iter().any(|member| *member == value) {
            return members[0].to_string();
        }
    }
    value.to_string()
}

fn split_syllable(syllable: &str) -> (&'static str, &str) {
    let initial = PINYIN_INITIALS
        .iter()
        .find(|candidate| syllable.starts_with(**candidate))
        .copied()
        .unwrap_or("");
    (initial, &syllable[initial.len()..])
}

/// A character read differently by the two engines is only replaced by the
/// subtitle when the readings still sound alike.
fn similar_pronunciation(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    if left.is_empty() || right.is_empty() {
        return false;
    }
    let (left_initial, left_final) = split_syllable(left);
    let (right_initial, right_final) = split_syllable(right);
    if left_final.is_empty() || right_final.is_empty() {
        return false;
    }
    let same_final =
        confused(&FINAL_CONFUSIONS, left_final) == confused(&FINAL_CONFUSIONS, right_final);
    same_final
        && confused(&INITIAL_CONFUSIONS, left_initial)
            == confused(&INITIAL_CONFUSIONS, right_initial)
}

// ---------------------------------------------------------------------------
// Alignment + merge
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct AlignmentStep {
    speech: Option<usize>,
    cue: Option<usize>,
}

/// Character-level alignment between the speech span and the subtitle line.
fn align_transcripts(left: &[String], right: &[String]) -> Vec<AlignmentStep> {
    let width = right.len() + 1;
    let mut costs = vec![0usize; (left.len() + 1) * width];
    for index in 0..=left.len() {
        costs[index * width] = index;
    }
    for index in 0..=right.len() {
        costs[index] = index;
    }
    for left_index in 1..=left.len() {
        for right_index in 1..=right.len() {
            let substitute = costs[(left_index - 1) * width + right_index - 1]
                + usize::from(left[left_index - 1] != right[right_index - 1]);
            let remove_speech = costs[(left_index - 1) * width + right_index] + 1;
            let remove_cue = costs[left_index * width + right_index - 1] + 1;
            costs[left_index * width + right_index] = substitute.min(remove_speech).min(remove_cue);
        }
    }

    let mut steps = Vec::new();
    let mut left_index = left.len();
    let mut right_index = right.len();
    while left_index > 0 || right_index > 0 {
        let current = costs[left_index * width + right_index];
        if left_index > 0 && right_index > 0 {
            let substitute = costs[(left_index - 1) * width + right_index - 1]
                + usize::from(left[left_index - 1] != right[right_index - 1]);
            if current == substitute {
                steps.push(AlignmentStep {
                    speech: Some(left_index - 1),
                    cue: Some(right_index - 1),
                });
                left_index -= 1;
                right_index -= 1;
                continue;
            }
        }
        if left_index > 0 && current == costs[(left_index - 1) * width + right_index] + 1 {
            steps.push(AlignmentStep {
                speech: Some(left_index - 1),
                cue: None,
            });
            left_index -= 1;
            continue;
        }
        steps.push(AlignmentStep {
            speech: None,
            cue: Some(right_index - 1),
        });
        right_index -= 1;
    }
    steps.reverse();
    steps
}

#[derive(Debug, Clone, Copy, Default)]
struct MergeCueOptions {
    force_cue: bool,
    drop_unpaired_speech: bool,
}

/// The subtitle line wins wherever it has a character, including homophones the
/// speech recognizer spelled differently.
#[allow(clippy::too_many_arguments)]
fn merge_with_cue(
    speech: &[char],
    cue_text: &[char],
    speech_text: &NormalizedText,
    cue_offsets: &NormalizedText,
    speech_start: usize,
    speech_length: usize,
    cue_start: usize,
    cue_length: usize,
    protect_cue_start: bool,
    protect_cue_end: bool,
    options: MergeCueOptions,
) -> String {
    let steps = align_transcripts(
        window(&speech_text.characters, speech_start, speech_length),
        window(&cue_offsets.characters, cue_start, cue_length),
    );
    let last_speech_index = speech_start + speech_length;
    let mut merged = String::new();
    for step in steps {
        let speech_index = step.speech.map(|index| speech_start + index);
        let speech_start_offset =
            speech_index.and_then(|index| speech_text.starts.get(index).copied());
        let speech_end_offset = speech_index.and_then(|index| speech_text.ends.get(index).copied());
        let speech_character = match (speech_start_offset, speech_end_offset) {
            (Some(start), Some(end)) => slice(speech, start, end),
            _ => String::new(),
        };

        let mut emitted = if options.drop_unpaired_speech && step.cue.is_none() {
            String::new()
        } else {
            speech_character.clone()
        };
        if let Some(cue_step) = step.cue {
            let cue_index = cue_start + cue_step;
            let cue_start_offset = cue_offsets.starts.get(cue_index).copied();
            let cue_end_offset = cue_offsets.ends.get(cue_index).copied();
            let cue_character = match (cue_start_offset, cue_end_offset) {
                (Some(start), Some(end)) => slice(cue_text, start, end),
                _ => String::new(),
            };
            // A boundary span can start or end mid-word: positional arbitration is
            // unreliable there, so keep the printed half.
            let protect_cue = (cue_step == 0 && protect_cue_start)
                || (cue_step + 1 == cue_length && protect_cue_end);
            let keep_speech = !protect_cue
                && !speech_character.is_empty()
                && speech_index.is_some()
                && !cue_character.is_empty()
                && !similar_pronunciation(
                    speech_index
                        .and_then(|index| speech_text.characters.get(index))
                        .map(String::as_str)
                        .unwrap_or(""),
                    cue_offsets
                        .characters
                        .get(cue_index)
                        .map(String::as_str)
                        .unwrap_or(""),
                );
            if !cue_character.is_empty() && (options.force_cue || !keep_speech) {
                emitted = cue_character;
            }
        }
        merged.push_str(&emitted);

        // The subtitle line carries no punctuation: put the speech punctuation
        // back between the characters a corrected span swallowed.
        if let (Some(index), Some(end_offset)) = (speech_index, speech_end_offset) {
            if index + 1 < last_speech_index {
                if let Some(next_start) = speech_text.starts.get(index + 1).copied() {
                    let gap = slice(speech, end_offset, next_start);
                    if !gap.is_empty() && !gap.chars().any(keeps) {
                        merged.push_str(&gap);
                    }
                }
            }
        }
    }
    merged
}

// ---------------------------------------------------------------------------
// Boundary spans
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    ChunkStart,
    ChunkEnd,
}

#[derive(Debug, Clone, Copy)]
struct SpanMatch {
    length: usize,
    distance: usize,
}

/// Stitches the half of a subtitle line that landed in an adjacent speech window.
fn match_boundary_span(
    speech_text: &NormalizedText,
    cue_characters: &[String],
    side: Side,
    maximum_distance_ratio: f64,
    minimum_span: usize,
) -> Option<SpanMatch> {
    let speech_length = speech_text.len();
    let cue_length = cue_characters.len();
    let maximum_span = cue_length.min(speech_length);
    let mut best: Option<SpanMatch> = None;

    for length in minimum_span..=maximum_span {
        let cue_start = match side {
            Side::ChunkEnd => 0,
            Side::ChunkStart => cue_length - length,
        };
        let speech_start = match side {
            Side::ChunkEnd => speech_length - length,
            Side::ChunkStart => 0,
        };
        let distance = edit_distance(
            window(&speech_text.characters, speech_start, length),
            window(cue_characters, cue_start, length),
        );
        let maximum_distance =
            1usize.max((length as f64 * maximum_distance_ratio).floor() as usize);
        if distance > maximum_distance {
            continue;
        }
        let better = match best {
            None => true,
            Some(current) => {
                length > current.length || (length == current.length && distance < current.distance)
            }
        };
        if better {
            best = Some(SpanMatch { length, distance });
        }
    }
    best
}

#[allow(clippy::too_many_arguments)]
fn replace_boundary_span(
    speech: &[char],
    cue_text: &[char],
    speech_text: &NormalizedText,
    cue_offsets: &NormalizedText,
    matched: SpanMatch,
    side: Side,
    cue_continues: bool,
) -> Vec<char> {
    let speech_length = speech_text.len();
    let cue_length = cue_offsets.len();
    let speech_start_index = match side {
        Side::ChunkEnd => speech_length - matched.length,
        Side::ChunkStart => 0,
    };
    let speech_end_index = speech_start_index + matched.length - 1;
    let cue_start_index = match side {
        Side::ChunkEnd => 0,
        Side::ChunkStart => cue_length - matched.length,
    };
    let cue_end_index = cue_start_index + matched.length - 1;
    let (Some(speech_start), Some(speech_end), Some(_cue_start), Some(_cue_end)) = (
        speech_text.starts.get(speech_start_index).copied(),
        speech_text.ends.get(speech_end_index).copied(),
        cue_offsets.starts.get(cue_start_index).copied(),
        cue_offsets.ends.get(cue_end_index).copied(),
    ) else {
        return speech.to_vec();
    };

    let mut raw_end = speech_end;
    // The window ended mid-sentence, so trailing punctuation the recognizer
    // guessed after the matched span no longer belongs there.
    if cue_continues {
        while raw_end < speech.len() && is_match_char(punctuation_regex(), speech[raw_end]) {
            raw_end += 1;
        }
    }
    let merged = merge_with_cue(
        speech,
        cue_text,
        speech_text,
        cue_offsets,
        speech_start_index,
        matched.length,
        cue_start_index,
        matched.length,
        side == Side::ChunkStart && cue_start_index > 0,
        side == Side::ChunkEnd && cue_start_index + matched.length < cue_length,
        MergeCueOptions::default(),
    );
    let mut out = slice_chars(speech, 0, speech_start);
    out.extend(merged.chars());
    out.extend(slice_chars(speech, raw_end, speech.len()));
    out
}

// ---------------------------------------------------------------------------
// Whole-line takeover
// ---------------------------------------------------------------------------

struct SubsequenceSpan {
    start: usize,
    length: usize,
}

/// Finds the span of heard characters that a trusted printed line explains
/// almost entirely.
fn match_subsequence_span(
    speech: &[char],
    speech_text: &NormalizedText,
    cue_text: &[char],
    cue_characters: &[String],
    expected_position: usize,
    next_cue_text: Option<&[char]>,
) -> Option<SubsequenceSpan> {
    let cue_length = cue_characters.len();
    if cue_length < 6 {
        return None;
    }
    let speech_length = speech_text.len();
    let minimum_span = 5usize.max((cue_length as f64 * 0.35).ceil() as usize);
    if speech_length < minimum_span {
        return None;
    }
    let first = expected_position.saturating_sub(12);
    let last = (speech_length - minimum_span).min(expected_position + 10);
    let mut best: Option<(usize, usize, usize, bool)> = None; // start, length, shared, head

    let mut start = first;
    while start <= last {
        let head = speech_text.characters.get(start) == cue_characters.first();
        let upper = cue_length.min(speech_length - start);
        for length in minimum_span..=upper {
            let shared = longest_common_subsequence_length(
                window(&speech_text.characters, start, length),
                cue_characters,
            );
            if shared < minimum_span || (shared as f64) / (length as f64) < 0.8 {
                continue;
            }
            let better = match best {
                None => true,
                Some((best_start, best_length, best_shared, best_head)) => {
                    shared > best_shared
                        || (shared == best_shared && length < best_length)
                        || (shared == best_shared && length == best_length && head && !best_head)
                        || (shared == best_shared
                            && length == best_length
                            && head == best_head
                            && (start as i64 - expected_position as i64).abs()
                                < (best_start as i64 - expected_position as i64).abs())
                }
            };
            if better {
                best = Some((start, length, shared, head));
            }
        }
        start += 1;
    }
    let (best_start, best_length, _, _) = best?;

    // Subtitle lines run back to back, so the next line's opening words mark the
    // end of this one.
    let anchor: Vec<String> = match next_cue_text {
        Some(next) => normalize_for_comparison(next).into_iter().take(3).collect(),
        None => Vec::new(),
    };
    let limit = speech_length.min(best_start + best_length + 8);
    let mut anchor_start: Option<usize> = None;
    if anchor.len() == 3 {
        let mut position = best_start + best_length;
        while position <= limit {
            let window = window(&speech_text.characters, position, 3);
            if window.len() == 3 && edit_distance(window, &anchor) <= 1 {
                anchor_start = Some(position);
                break;
            }
            position += 1;
        }
    }
    let mut end = best_start + best_length;
    if let Some(anchor_start) = anchor_start {
        let trimmed = to_string(cue_text);
        let trimmed = trimmed.trim();
        if trimmed
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphabetic())
        {
            end = anchor_start;
        } else {
            while end < anchor_start {
                match speech_text.characters.get(end) {
                    Some(token) if cue_characters.contains(token) => end += 1,
                    _ => break,
                }
            }
        }
    }
    let raw_start = speech_text.starts.get(best_start).copied()?;
    let raw_end = speech_text.ends.get(end.checked_sub(1)?).copied()?;
    if sentence_break_regex().is_match(&slice(speech, raw_start, raw_end)) {
        return None;
    }
    Some(SubsequenceSpan {
        start: best_start,
        length: end - best_start,
    })
}

struct SpeechCorrection {
    text: Vec<char>,
    matched: bool,
}

/// Last resort for a line the recognizer heard wrong rather than dropped.
fn replace_whole_line_with_cue(
    speech: &[char],
    cue: &TimedSubtitleCue,
    chunk_start_seconds: f64,
    next_cue_text: Option<&str>,
) -> SpeechCorrection {
    let unchanged = SpeechCorrection {
        text: speech.to_vec(),
        matched: false,
    };
    let cue_text_value = cue.text.trim().to_string();
    if cue.source != Some(OcrSource::Guten)
        || cue.confidence.unwrap_or(0.0) < WHOLESALE_CUE_MIN_CONFIDENCE
        || !english_word_regex().is_match(&cue_text_value)
        || looks_like_screen_text(&cue_text_value)
        || cue.height_ratio.is_some_and(|ratio| {
            ratio < SUBTITLE_MIN_HEIGHT_RATIO || ratio > SUBTITLE_MAX_HEIGHT_RATIO
        })
    {
        return unchanged;
    }
    let cue_text = chars(&cue_text_value);
    let speech_text = normalize_with_offsets(speech);
    let cue_offsets = normalize_with_offsets(&cue_text);
    let cue_characters = normalize_for_comparison(&cue_text);
    if cue_characters.len() < 6 || speech_text.is_empty() {
        return unchanged;
    }
    let relative_time = (cue.time_seconds - chunk_start_seconds).max(0.0);
    let expected_position = ((relative_time.min(TRANSCRIPTION_CHUNK_SECONDS)
        / TRANSCRIPTION_CHUNK_SECONDS)
        * speech_text.len() as f64)
        .round() as usize;
    let next_cue_chars = next_cue_text.map(chars);
    let Some(matched) = match_subsequence_span(
        speech,
        &speech_text,
        &cue_text,
        &cue_characters,
        expected_position,
        next_cue_chars.as_deref(),
    ) else {
        return unchanged;
    };
    let (Some(start), Some(end)) = (
        speech_text.starts.get(matched.start).copied(),
        speech_text
            .ends
            .get(matched.start + matched.length - 1)
            .copied(),
    ) else {
        return unchanged;
    };
    let merged = merge_with_cue(
        speech,
        &cue_text,
        &speech_text,
        &cue_offsets,
        matched.start,
        matched.length,
        0,
        cue_offsets.len(),
        true,
        true,
        MergeCueOptions {
            force_cue: true,
            drop_unpaired_speech: true,
        },
    );
    let mut out = slice_chars(speech, 0, start);
    out.extend(merged.chars());
    out.extend(slice_chars(speech, end, speech.len()));
    SpeechCorrection {
        text: out,
        matched: true,
    }
}

fn correct_speech_with_subtitle_cue(
    speech: &[char],
    cue: &TimedSubtitleCue,
    chunk_start_seconds: f64,
) -> SpeechCorrection {
    let unchanged = SpeechCorrection {
        text: speech.to_vec(),
        matched: false,
    };
    let speech_text = normalize_with_offsets(speech);
    let cue_text_value = cue.text.trim().to_string();
    let cue_text = chars(&cue_text_value);
    let cue_characters = normalize_for_comparison(&cue_text);
    if cue_characters.len() < 6 || speech_text.is_empty() {
        return unchanged;
    }

    let relative_time = (cue.time_seconds - chunk_start_seconds).max(0.0);
    let expected_position = ((relative_time.min(TRANSCRIPTION_CHUNK_SECONDS)
        / TRANSCRIPTION_CHUNK_SECONDS)
        * speech_text.len() as f64)
        .round() as usize;
    let cue_offsets = normalize_with_offsets(&cue_text);
    // A high-confidence PaddleOCR line is closer to the printed subtitle than the
    // speech recognizer, so it may bridge a few more homophones/missing glyphs.
    let trusted_cue = cue.source == Some(OcrSource::Guten) && cue.confidence.unwrap_or(0.0) >= 0.9;
    let maximum_distance = if trusted_cue {
        2usize.max((cue_characters.len() as f64 * 0.2).floor() as usize)
    } else {
        1usize.max((cue_characters.len() as f64 * 0.1).floor() as usize)
    };
    let mut best_match: Option<(usize, usize, usize, usize, f64)> = None; // distance, expected, start, length, ratio

    for start in 0..speech_text.len() {
        let lower = 1usize.max(cue_characters.len().saturating_sub(maximum_distance));
        let upper = (cue_characters.len() + maximum_distance).min(speech_text.len() - start);
        for length in lower..=upper {
            if length == 0 {
                continue;
            }
            let distance = edit_distance(
                window(&speech_text.characters, start, length),
                &cue_characters,
            );
            if distance > maximum_distance {
                continue;
            }
            let expected_distance =
                (start as i64 - expected_position as i64).unsigned_abs() as usize;
            let ratio = distance as f64 / (length.max(cue_characters.len()) as f64);
            let better = match best_match {
                None => true,
                Some((best_distance, best_expected, _, best_length, best_ratio)) => {
                    ratio < best_ratio
                        || (ratio == best_ratio && distance < best_distance)
                        // An equally good shorter span only shifts the boundary.
                        || (ratio == best_ratio
                            && distance == best_distance
                            && length > best_length)
                        || (ratio == best_ratio
                            && distance == best_distance
                            && length == best_length
                            && expected_distance < best_expected)
                }
            };
            if better {
                best_match = Some((distance, expected_distance, start, length, ratio));
            }
        }
    }

    if let Some((_, _, start_index, length, _)) = best_match {
        let start = speech_text.starts.get(start_index).copied();
        let end = speech_text.ends.get(start_index + length - 1).copied();
        if let (Some(start), Some(end)) = (start, end) {
            let merged = merge_with_cue(
                speech,
                &cue_text,
                &speech_text,
                &cue_offsets,
                start_index,
                length,
                0,
                cue_offsets.len(),
                false,
                false,
                MergeCueOptions::default(),
            );
            let mut out = slice_chars(speech, 0, start);
            out.extend(merged.chars());
            out.extend(slice_chars(speech, end, speech.len()));
            return SpeechCorrection {
                text: out,
                matched: true,
            };
        }
    }

    // A line that straddles a window boundary is only half present in each window.
    let near_chunk_end =
        relative_time >= TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS;
    let near_chunk_start = relative_time <= TRANSCRIPTION_CHUNK_OVERLAP_SECONDS;
    let boundary_ratio = if trusted_cue { 0.2 } else { 0.1 };
    if near_chunk_end {
        if let Some(matched) = match_boundary_span(
            &speech_text,
            &cue_characters,
            Side::ChunkEnd,
            boundary_ratio,
            4,
        ) {
            return SpeechCorrection {
                text: replace_boundary_span(
                    speech,
                    &cue_text,
                    &speech_text,
                    &cue_offsets,
                    matched,
                    Side::ChunkEnd,
                    true,
                ),
                matched: true,
            };
        }
    }
    if near_chunk_start {
        // A line displayed just after the window opens was mostly spoken before it.
        let minimum_span = if relative_time <= 1.0 { 3 } else { 4 };
        if let Some(matched) = match_boundary_span(
            &speech_text,
            &cue_characters,
            Side::ChunkStart,
            boundary_ratio,
            minimum_span,
        ) {
            return SpeechCorrection {
                text: replace_boundary_span(
                    speech,
                    &cue_text,
                    &speech_text,
                    &cue_offsets,
                    matched,
                    Side::ChunkStart,
                    false,
                ),
                matched: true,
            };
        }
    }
    unchanged
}

// ---------------------------------------------------------------------------
// Screen text / insertion
// ---------------------------------------------------------------------------

fn looks_like_screen_text(text: &str) -> bool {
    screen_text_regex().is_match(text)
        || screen_code_regex().is_match(text)
        || screen_date_regex().is_match(text)
        || screen_terminal_regex().is_match(text)
}

/// Rows that matched dialogue consistently occupied.
fn subtitle_row_centers(cues: &[&TimedSubtitleCue]) -> Vec<f64> {
    let mut centers: Vec<f64> = cues
        .iter()
        .filter_map(|cue| cue.center_y)
        .filter(|center| center.is_finite())
        .collect();
    centers.sort_by(|left, right| left.partial_cmp(right).unwrap_or(std::cmp::Ordering::Equal));
    let mut rows = Vec::new();
    let mut start = 0usize;
    for index in 1..=centers.len() {
        if index < centers.len() && centers[index] - centers[start] <= 0.02 {
            continue;
        }
        if index - start >= 5 {
            let middle = (start + index - 1) / 2;
            rows.push(centers.get(middle).copied().unwrap_or(centers[start]));
        }
        start = index;
    }
    rows
}

/// Characters that may anchor a line, with numeric notation removed.
fn anchor_characters(text: &[char]) -> Vec<String> {
    let mut characters = Vec::new();
    for &character in text {
        if !keeps(character) {
            continue;
        }
        if is_match_char(numeric_regex(), character) {
            continue;
        }
        characters.push(character.to_string());
    }
    characters
}

fn can_insert_cue(cue: &TimedSubtitleCue, row_centers: &[f64], speech_text: &[char]) -> bool {
    if cue.source != Some(OcrSource::Guten)
        || cue.confidence.unwrap_or(0.0) < INSERTION_MIN_CONFIDENCE
    {
        return false;
    }
    let text_value = strip_whitespace(&cue.text);
    let text_value = text_value.trim();
    let text: Vec<char> = chars(text_value);
    if text.len() < INSERTION_MIN_LENGTH || text.len() > INSERTION_MAX_LENGTH {
        return false;
    }
    if looks_like_screen_text(text_value) {
        return false;
    }
    let (Some(center_y), Some(center_x), Some(height_ratio)) =
        (cue.center_y, cue.center_x, cue.height_ratio)
    else {
        return false;
    };
    if !row_centers
        .iter()
        .any(|row| (center_y - row).abs() <= SUBTITLE_ROW_TOLERANCE)
    {
        return false;
    }
    if (center_x - 0.5).abs() > SUBTITLE_MAX_OFF_CENTER_X {
        return false;
    }
    if height_ratio < SUBTITLE_MIN_HEIGHT_RATIO || height_ratio > SUBTITLE_MAX_HEIGHT_RATIO {
        return false;
    }
    let characters = normalize_for_comparison(&text);
    let speech_characters = normalize_for_comparison(speech_text);
    if characters.len() < INSERTION_MIN_LENGTH || speech_characters.is_empty() {
        return false;
    }
    // A contiguous run means the recognizer heard this line.
    if longest_common_token_run(&characters, &speech_characters) >= INSERTION_ANCHOR_RUN {
        return false;
    }
    longest_common_token_run(&anchor_characters(&text), &anchor_characters(speech_text))
        < INSERTION_ANCHOR_RUN
}

/// Raw offset for a token index, kept outside ASCII words so "agent" survives.
fn insertion_offset(text: &[char], token_index: usize, segmenter: &dyn WordSegmenter) -> usize {
    let normalized = normalize_with_offsets(text);
    let count = normalized.len();
    if count == 0 {
        return text.len();
    }
    if token_index >= count {
        return text.len();
    }
    let index = token_index;
    // A sentence boundary is the most natural place for a recovered clause.
    if let Some(punctuation) = nearest_punctuation_offset(text, &normalized, index) {
        return punctuation;
    }
    let mut offset = normalized.starts.get(index).copied().unwrap_or(text.len());
    while offset > 0
        && offset < text.len()
        && text[offset - 1].is_ascii_alphanumeric()
        && text[offset].is_ascii_alphanumeric()
    {
        offset += 1;
    }
    snap_to_word_boundary(text, offset, segmenter)
}

/// Offset just past the closest comma or full stop within twelve characters.
fn nearest_punctuation_offset(
    text: &[char],
    normalized: &NormalizedText,
    index: usize,
) -> Option<usize> {
    let target = normalized
        .starts
        .get(index.min(normalized.len().saturating_sub(1)))
        .copied()
        .unwrap_or(text.len());
    let mut best: Option<usize> = None;
    let mut best_distance = usize::MAX;
    for (offset, &character) in text.iter().enumerate() {
        if !is_match_char(punctuation_regex(), character) {
            continue;
        }
        let distance = offset.abs_diff(target);
        if distance > 12 || distance >= best_distance {
            continue;
        }
        best_distance = distance;
        // A recovered clause reads best as its own sentence, after the boundary.
        best = Some(offset + 1);
    }
    best
}

fn snap_to_word_boundary(text: &[char], offset: usize, segmenter: &dyn WordSegmenter) -> usize {
    let mut best = offset;
    let mut best_distance = usize::MAX;
    for index in segmenter.boundaries(text) {
        let distance = index.abs_diff(offset);
        if distance < best_distance {
            best_distance = distance;
            best = index;
        }
    }
    if text.len().abs_diff(offset) < best_distance {
        return text.len();
    }
    best
}

// ---------------------------------------------------------------------------
// Chunk resolution
// ---------------------------------------------------------------------------

struct ChunkResolution {
    start_seconds: f64,
    text: Vec<char>,
    subtitles: Vec<TimedSubtitleCue>,
    matched: HashSet<usize>,
}

fn similar_line(left: &[String], right: &[String]) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    let shared = longest_common_subsequence_length(left, right);
    (shared as f64) / (left.len().min(right.len()) as f64) >= 0.8
}

/// Lines the recognizer dropped entirely are inserted back only when the printed
/// line occupies the dialogue row and carries no layout signature.
fn insert_missing_subtitle_lines(
    resolutions: &mut [ChunkResolution],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
    segmenter: &dyn WordSegmenter,
) {
    // A line is a duplicate only when it was read nearby in time.
    let matched_lines: Vec<(f64, Vec<String>)> = resolutions
        .iter()
        .flat_map(|resolution| {
            resolution
                .subtitles
                .iter()
                .enumerate()
                .filter(|(index, _)| resolution.matched.contains(index))
                .map(|(_, cue)| {
                    (
                        cue.time_seconds,
                        normalize_for_comparison(&chars(&cue.text)),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect();
    let matched_cues: Vec<&TimedSubtitleCue> = resolutions
        .iter()
        .flat_map(|resolution| {
            resolution
                .subtitles
                .iter()
                .enumerate()
                .filter(|(index, _)| resolution.matched.contains(index))
                .map(|(_, cue)| cue)
                .collect::<Vec<_>>()
        })
        .collect();
    let row_centers = subtitle_row_centers(&matched_cues);
    if row_centers.is_empty() {
        return;
    }

    let mut inserted: Vec<(f64, Vec<String>)> = Vec::new();
    let mut pending: Vec<(usize, f64, String)> = Vec::new();

    for (chunk_index, resolution) in resolutions.iter().enumerate() {
        for (cue_index, cue) in resolution.subtitles.iter().enumerate() {
            if resolution.matched.contains(&cue_index) {
                continue;
            }
            let audio_time = cue.time_seconds + video_start_seconds - audio_start_seconds;
            if !audio_time.is_finite() {
                continue;
            }
            // Overlapping windows hold copies of the same line; the latest window
            // that contains the cue owns the insertion.
            let mut owner: i64 = -1;
            for index in 0..resolutions.len() {
                if audio_time >= resolutions[index].start_seconds {
                    owner = index as i64;
                }
            }
            if owner != chunk_index as i64 {
                continue;
            }
            let speech_text = speech_chunks
                .get(chunk_index)
                .map(|chunk| chars(&chunk.text))
                .unwrap_or_default();
            if !can_insert_cue(cue, &row_centers, &speech_text) {
                continue;
            }

            let characters = normalize_for_comparison(&chars(&cue.text));
            let text = strip_whitespace(&cue.text);
            let text = text.trim().to_string();
            let nearby = |time_seconds: f64, line: &[String]| {
                (time_seconds - cue.time_seconds).abs() <= TRANSCRIPTION_CHUNK_SECONDS
                    && similar_line(line, &characters)
            };
            if matched_lines
                .iter()
                .any(|(time_seconds, line)| nearby(*time_seconds, line))
            {
                continue;
            }
            if inserted
                .iter()
                .any(|(time_seconds, line)| nearby(*time_seconds, line))
            {
                continue;
            }
            if normalize_for_comparison(&resolution.text)
                .join("")
                .contains(&characters.join(""))
            {
                continue;
            }

            inserted.push((cue.time_seconds, characters));
            pending.push((chunk_index, audio_time, text));
        }
    }

    pending.sort_by(|left, right| {
        left.0.cmp(&right.0).then(
            left.1
                .partial_cmp(&right.1)
                .unwrap_or(std::cmp::Ordering::Equal),
        )
    });
    for (chunk_index, audio_time, text) in pending {
        let Some(resolution) = resolutions.get_mut(chunk_index) else {
            continue;
        };
        let relative = (audio_time - resolution.start_seconds).max(0.0);
        let target = ((relative.min(TRANSCRIPTION_CHUNK_SECONDS) / TRANSCRIPTION_CHUNK_SECONDS)
            * normalize_with_offsets(&resolution.text).len() as f64)
            .round() as usize;
        let offset = insertion_offset(&resolution.text, target, segmenter);
        let before = to_string(&slice_chars(&resolution.text, 0, offset));
        let after = to_string(&slice_chars(
            &resolution.text,
            offset,
            resolution.text.len(),
        ));
        // Subtitles carry no punctuation; keep the recovered clause from gluing
        // onto the speech on either side.
        let lead = if !before.is_empty() && !trailing_punctuation_regex().is_match(&before) {
            "，"
        } else {
            ""
        };
        let trail = if !after.is_empty() && !leading_punctuation_regex().is_match(&after) {
            "，"
        } else {
            ""
        };
        resolution.text = chars(&format!("{before}{lead}{text}{trail}{after}"));
    }
}

struct ResolvedChunk {
    start_seconds: f64,
    duration_seconds: Option<f64>,
    text: String,
}

fn resolve_transcript_chunks(
    cues: &[TimedSubtitleCue],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
    segmenter: &dyn WordSegmenter,
) -> Vec<ResolvedChunk> {
    let mut subtitle_cues_by_chunk: Vec<Vec<TimedSubtitleCue>> =
        vec![Vec::new(); speech_chunks.len()];

    for cue in cues {
        let text = cue.text.trim().to_string();
        // Screen-layout lines still take part in the per-cue correction; on-screen
        // material is rejected later, where whole lines are inserted back.
        let subtitle_characters = normalize_for_comparison(&chars(&text));
        let audio_time_seconds = cue.time_seconds + video_start_seconds - audio_start_seconds;
        if audio_time_seconds < 0.0 || !audio_time_seconds.is_finite() {
            continue;
        }
        if subtitle_characters.len() < 4 {
            continue;
        }

        // Overlapping windows both contain the cue's audio; keeping the cue in
        // each one lets a line split by the window boundary be repaired on both sides.
        for chunk_index in 0..speech_chunks.len() {
            let start_seconds = speech_chunks[chunk_index].start_seconds;
            if audio_time_seconds < start_seconds
                || audio_time_seconds >= start_seconds + TRANSCRIPTION_CHUNK_SECONDS
            {
                continue;
            }
            let speech_characters =
                normalize_for_comparison(&chars(&speech_chunks[chunk_index].text));
            if speech_characters.is_empty() {
                continue;
            }

            let subtitles = &mut subtitle_cues_by_chunk[chunk_index];
            let duplicate_index = subtitles.iter().position(|existing| {
                // The same on-screen line is sampled frame after frame; readings far
                // apart in time are different lines even when they sound alike.
                if (cue.time_seconds - existing.time_seconds).abs() > 2.5 {
                    return false;
                }
                let existing_characters = normalize_for_comparison(&chars(&existing.text));
                let shared =
                    longest_common_subsequence_length(&subtitle_characters, &existing_characters);
                (shared as f64) / (subtitle_characters.len().min(existing_characters.len()) as f64)
                    >= 0.8
            });
            match duplicate_index {
                None => {
                    let mut pushed = cue.clone();
                    pushed.text = text.clone();
                    subtitles.push(pushed);
                }
                Some(index) => {
                    let existing = subtitles[index].clone();
                    let existing_characters = normalize_for_comparison(&chars(&existing.text));
                    let existing_length = existing_characters.len();
                    // Prefer the more confident engine's reading; on equal confidence
                    // keep the fuller line; two equally full readings within the OCR
                    // jitter window are resolved by the audio.
                    let confidence_delta =
                        cue.confidence.unwrap_or(0.0) - existing.confidence.unwrap_or(0.0);
                    let mut prefer_cue = subtitle_characters.len() > existing_length;
                    if !prefer_cue {
                        if subtitle_characters.len() == existing_length
                            && confidence_delta.abs() <= OCR_CONFIDENCE_JITTER
                        {
                            prefer_cue = longest_common_subsequence_length(
                                &subtitle_characters,
                                &speech_characters,
                            ) >= longest_common_subsequence_length(
                                &existing_characters,
                                &speech_characters,
                            );
                        } else {
                            prefer_cue = confidence_delta > OCR_CONFIDENCE_JITTER;
                        }
                    }
                    let mut updated = existing;
                    updated.time_seconds = cue.time_seconds;
                    if prefer_cue {
                        updated.text = text.clone();
                        updated.confidence = cue.confidence;
                        updated.source = cue.source;
                        updated.center_y = cue.center_y;
                        updated.center_x = cue.center_x;
                        updated.height_ratio = cue.height_ratio;
                    }
                    subtitles[index] = updated;
                }
            }
        }
    }

    let mut resolutions: Vec<ChunkResolution> = speech_chunks
        .iter()
        .enumerate()
        .map(|(chunk_index, chunk)| {
            let subtitles = subtitle_cues_by_chunk[chunk_index].clone();
            let subtitles_len = subtitles.len();
            let speech = chars(&chunk.text);
            if subtitles.is_empty() {
                return ChunkResolution {
                    start_seconds: chunk.start_seconds,
                    text: trim_chars(&speech),
                    subtitles,
                    matched: HashSet::new(),
                };
            }

            let subtitle_text: String = subtitles.iter().map(|cue| cue.text.as_str()).collect();
            let subtitle_text_chars = chars(&subtitle_text);
            let subtitle_characters = normalize_for_comparison(&subtitle_text_chars);
            let speech_characters = normalize_for_comparison(&speech);
            let shared_length =
                longest_common_subsequence_length(&subtitle_characters, &speech_characters);
            let subtitle_coverage = shared_length as f64 / subtitle_characters.len() as f64;
            let speech_coverage = shared_length as f64 / speech_characters.len() as f64;
            // Printed lines that cover most of the window are taken as a whole.
            if subtitle_coverage == 1.0 && speech_coverage == 1.0 {
                let speech_text = normalize_with_offsets(&speech);
                let subtitle_offsets = normalize_with_offsets(&subtitle_text_chars);
                let prefix = slice_chars(&speech, 0, speech_text.starts[0]);
                let suffix = slice_chars(
                    &speech,
                    speech_text.ends[speech_text.len() - 1],
                    speech.len(),
                );
                let merged = merge_with_cue(
                    &speech,
                    &subtitle_text_chars,
                    &speech_text,
                    &subtitle_offsets,
                    0,
                    speech_text.len(),
                    0,
                    subtitle_offsets.len(),
                    true,
                    true,
                    MergeCueOptions::default(),
                );
                let mut text = prefix;
                text.extend(merged.chars());
                text.extend(suffix);
                return ChunkResolution {
                    start_seconds: chunk.start_seconds,
                    text,
                    subtitles,
                    matched: (0..subtitles_len).collect(),
                };
            }

            let mut matched: HashSet<usize> = HashSet::new();
            let mut text = speech.clone();
            for (cue_index, cue) in subtitles.iter().enumerate() {
                let audio_cue = cue
                    .clone()
                    .with_time(cue.time_seconds + video_start_seconds - audio_start_seconds);
                let correction =
                    correct_speech_with_subtitle_cue(&text, &audio_cue, chunk.start_seconds);
                if correction.matched {
                    matched.insert(cue_index);
                }
                text = correction.text;
            }
            let mut text = trim_chars(&text);

            // Recover lines the recognizer heard wrong, latest line first.
            for index in (0..subtitles.len()).rev() {
                let cue = &subtitles[index];
                if matched.contains(&index) {
                    continue;
                }
                let audio_time = cue.time_seconds + video_start_seconds - audio_start_seconds;
                let shared_window = speech_chunks.iter().enumerate().any(|(other, chunk)| {
                    other != chunk_index
                        && audio_time >= chunk.start_seconds
                        && audio_time < chunk.start_seconds + TRANSCRIPTION_CHUNK_SECONDS
                });
                if shared_window {
                    continue;
                }
                // The window's last seconds feed the overlap merge with the next window.
                let near_window_end = audio_time - chunk.start_seconds
                    > TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS - 2.0;
                if near_window_end && chunk_index + 1 < speech_chunks.len() {
                    continue;
                }
                let audio_cue = cue.clone().with_time(audio_time);
                let next_cue_text = subtitles.get(index + 1).map(|next| next.text.as_str());
                let correction = replace_whole_line_with_cue(
                    &text,
                    &audio_cue,
                    chunk.start_seconds,
                    next_cue_text,
                );
                if correction.matched {
                    text = correction.text;
                    matched.insert(index);
                }
            }

            ChunkResolution {
                start_seconds: chunk.start_seconds,
                text: trim_chars(&text),
                subtitles,
                matched,
            }
        })
        .collect();

    insert_missing_subtitle_lines(
        &mut resolutions,
        speech_chunks,
        video_start_seconds,
        audio_start_seconds,
        segmenter,
    );

    resolutions
        .into_iter()
        .enumerate()
        .map(|(index, resolution)| ResolvedChunk {
            start_seconds: resolution.start_seconds,
            duration_seconds: speech_chunks
                .get(index)
                .and_then(|chunk| chunk.duration_seconds),
            text: to_string(&resolution.text),
        })
        .filter(|chunk| !chunk.text.is_empty())
        .collect()
}

fn compare_f64(left: f64, right: f64) -> std::cmp::Ordering {
    left.partial_cmp(&right)
        .unwrap_or(std::cmp::Ordering::Equal)
}

// ---------------------------------------------------------------------------
// Overlap merge
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct TranscriptOverlap {
    previous_length: usize,
    score: usize,
    current_length: usize,
}

fn find_transcript_overlap(
    previous: &NormalizedText,
    current: &NormalizedText,
    minimum_overlap: usize,
) -> Option<TranscriptOverlap> {
    let max_previous_length = previous.len().min(80);
    let max_current_length = current.len().min(80);
    let mut best: Option<TranscriptOverlap> = None;

    for previous_length in minimum_overlap..=max_previous_length {
        let previous_characters = &previous.characters[previous.len() - previous_length..];
        let mut previous_row = vec![0usize; max_current_length + 1];
        for previous_character in previous_characters {
            let mut current_row = vec![0usize; max_current_length + 1];
            for index in 1..=max_current_length {
                current_row[index] = if previous_character == &current.characters[index - 1] {
                    previous_row[index - 1] + 1
                } else {
                    previous_row[index].max(current_row[index - 1])
                };
            }
            previous_row = current_row;
        }

        for current_length in minimum_overlap..=max_current_length {
            let score = previous_row[current_length];
            let longest = previous_length.max(current_length);
            // Equal lengths mean the LCS is the whole span, so the previous suffix
            // really is the current prefix.
            let exact_short_overlap =
                previous_length == current_length && longest < 8 && score == previous_length;
            if score < 8 && !exact_short_overlap {
                continue;
            }
            if !exact_short_overlap && (score as f64) / (longest as f64) < 0.8 {
                continue;
            }

            let similarity = score as f64 / longest as f64;
            let best_similarity = best
                .map(|overlap| {
                    overlap.score as f64
                        / (overlap.previous_length.max(overlap.current_length) as f64)
                })
                .unwrap_or(0.0);
            let better = match best {
                None => true,
                Some(overlap) => {
                    score > overlap.score
                        || (score == overlap.score && similarity > best_similarity)
                }
            };
            if better {
                best = Some(TranscriptOverlap {
                    previous_length,
                    score,
                    current_length,
                });
            }
        }
    }
    best
}

/// True when the text visibly ends a sentence, so a paragraph break reads naturally.
fn ends_sentence(text: &[char]) -> bool {
    ends_sentence_regex().is_match(to_string(text).trim_end())
}

struct MergedPart {
    start_offset: usize,
    start_seconds: f64,
    duration_seconds: f64,
    text: Vec<char>,
}

struct MergedTranscript {
    text: Vec<char>,
    parts: Vec<MergedPart>,
}

fn trim_parts_to(parts: &mut Vec<MergedPart>, length: usize) {
    for index in (0..parts.len()).rev() {
        let start_offset = parts[index].start_offset;
        if start_offset >= length {
            parts.remove(index);
            continue;
        }
        if start_offset + parts[index].text.len() > length {
            let keep = length - start_offset;
            parts[index].text.truncate(keep);
        }
        return;
    }
}

/// Merges overlapping speech windows while tracking where every window landed.
fn merge_transcript_chunks(
    chunks: &[TranscriptChunk],
    options: MergeTranscriptOptions,
) -> MergedTranscript {
    let minimum_overlap = options.minimum_overlap();
    let join_continuous_chunks = options.join_continuous_chunks();
    let mut text: Vec<char> = Vec::new();
    let mut parts: Vec<MergedPart> = Vec::new();

    for chunk in chunks {
        let body = trim_chars(&chars(&chunk.text));
        if body.is_empty() {
            continue;
        }
        let mut part = MergedPart {
            start_offset: 0,
            start_seconds: chunk.start_seconds,
            duration_seconds: chunk
                .duration_seconds
                .unwrap_or(TRANSCRIPTION_CHUNK_SECONDS),
            text: body.clone(),
        };
        if text.is_empty() {
            text = body;
            parts.push(part);
            continue;
        }

        let previous = normalize_with_offsets(&text);
        let best_overlap =
            find_transcript_overlap(&previous, &normalize_with_offsets(&body), minimum_overlap);
        let Some(best_overlap) = best_overlap else {
            // Speech windows always overlap in this pipeline, so a missing overlap
            // is a recognition difference: keep the sentence flowing.
            if join_continuous_chunks && !ends_sentence(&text) {
                text.extend(body.iter());
            } else {
                text.push('\n');
                text.extend(body.iter());
            }
            part.start_offset = text.len() - body.len();
            parts.push(part);
            continue;
        };

        let previous_start = previous
            .starts
            .get(previous.len() - best_overlap.previous_length)
            .copied()
            .unwrap_or(text.len());
        text.truncate(previous_start);
        text.extend(body.iter());
        trim_parts_to(&mut parts, previous_start);
        part.start_offset = previous_start;
        parts.push(part);
    }

    MergedTranscript { text, parts }
}

/// Splits the merged transcript into sentences and places each one on the timeline.
fn timed_transcript_segments(
    text: &[char],
    parts: &[MergedPart],
    video_start_seconds: f64,
    audio_start_seconds: f64,
) -> Vec<TimedTranscriptSegment> {
    let mut segments = Vec::new();
    let mut cursor = 0usize;
    let whole = to_string(text);
    for sentence in split_transcript_sentences(&whole) {
        let sentence_chars = chars(&sentence);
        let offset = find_from(text, &sentence_chars, cursor).unwrap_or(cursor);
        cursor = offset + sentence_chars.len();
        let mut part: Option<&MergedPart> = None;
        for candidate in parts {
            if candidate.start_offset > offset {
                break;
            }
            part = Some(candidate);
        }
        let Some(part) = part else { continue };
        let timeline_start = part.start_seconds + audio_start_seconds - video_start_seconds;
        let duration = if part.duration_seconds > 0.0 {
            part.duration_seconds.min(TRANSCRIPTION_CHUNK_SECONDS)
        } else {
            TRANSCRIPTION_CHUNK_SECONDS
        };
        let local_offset = (offset as f64 - part.start_offset as f64)
            .max(0.0)
            .min(part.text.len() as f64);
        let ratio = if part.text.is_empty() {
            0.0
        } else {
            local_offset / part.text.len() as f64
        };
        segments.push(TimedTranscriptSegment {
            time_seconds: (timeline_start + ratio * duration).max(0.0),
            text: sentence,
        });
    }
    segments
}

fn find_from(haystack: &[char], needle: &[char], from: usize) -> Option<usize> {
    if needle.is_empty() || from > haystack.len() {
        return None;
    }
    if needle.len() > haystack.len() {
        return None;
    }
    (from..=haystack.len() - needle.len())
        .find(|&index| &haystack[index..index + needle.len()] == needle)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Stitches the finalized windows into one transcript, keeping each window's
/// start time so the renderer can jump to the matching place in the video.
pub fn reconcile_subtitle_cues_timed(
    cues: &[TimedSubtitleCue],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
) -> TranscriptionResult {
    reconcile_subtitle_cues_timed_with(
        cues,
        speech_chunks,
        video_start_seconds,
        audio_start_seconds,
        &IdentitySegmenter,
    )
}

pub fn reconcile_subtitle_cues_timed_with(
    cues: &[TimedSubtitleCue],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
    segmenter: &dyn WordSegmenter,
) -> TranscriptionResult {
    let resolved = resolve_transcript_chunks(
        cues,
        speech_chunks,
        video_start_seconds,
        audio_start_seconds,
        segmenter,
    );
    let chunks: Vec<TranscriptChunk> = resolved
        .into_iter()
        .map(|chunk| TranscriptChunk {
            start_seconds: chunk.start_seconds,
            duration_seconds: chunk.duration_seconds,
            text: chunk.text,
        })
        .collect();
    merge_transcript_timeline(
        &chunks,
        video_start_seconds,
        audio_start_seconds,
        MergeTranscriptOptions {
            minimum_overlap: Some(1),
            join_continuous_chunks: Some(true),
        },
    )
}

pub fn reconcile_subtitle_cues(
    cues: &[TimedSubtitleCue],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
) -> String {
    reconcile_subtitle_cues_with(
        cues,
        speech_chunks,
        video_start_seconds,
        audio_start_seconds,
        &IdentitySegmenter,
    )
}

pub fn reconcile_subtitle_cues_with(
    cues: &[TimedSubtitleCue],
    speech_chunks: &[TimedSpeechChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
    segmenter: &dyn WordSegmenter,
) -> String {
    let resolved = resolve_transcript_chunks(
        cues,
        speech_chunks,
        video_start_seconds,
        audio_start_seconds,
        segmenter,
    );
    let chunks: Vec<TranscriptChunk> = resolved
        .into_iter()
        .map(|chunk| TranscriptChunk {
            start_seconds: chunk.start_seconds,
            duration_seconds: chunk.duration_seconds,
            text: chunk.text,
        })
        .collect();
    merge_transcript_chunks(
        &chunks,
        MergeTranscriptOptions {
            minimum_overlap: Some(1),
            join_continuous_chunks: Some(true),
        },
    )
    .text
    .iter()
    .collect()
}

pub fn merge_overlapping_transcripts(chunks: &[String], options: MergeTranscriptOptions) -> String {
    let inputs: Vec<TranscriptChunk> = chunks
        .iter()
        .map(|text| TranscriptChunk::new(0.0, text.clone()))
        .collect();
    merge_transcript_chunks(&inputs, options)
        .text
        .iter()
        .collect()
}

/// Merges already-timed windows (live previews or finalized speech chunks) into
/// text plus seekable lines.
pub fn merge_transcript_timeline(
    chunks: &[TranscriptChunk],
    video_start_seconds: f64,
    audio_start_seconds: f64,
    options: MergeTranscriptOptions,
) -> TranscriptionResult {
    let merged = merge_transcript_chunks(chunks, options);
    TranscriptionResult {
        segments: timed_transcript_segments(
            &merged.text,
            &merged.parts,
            video_start_seconds,
            audio_start_seconds,
        ),
        text: to_string(&merged.text),
    }
}

/// Appends recognized speech to a live transcript without ever rewriting or
/// removing text that was already shown.
pub fn append_transcript_text(existing: &str, addition: &str) -> String {
    let base = existing.trim();
    let next = addition.trim();
    if next.is_empty() {
        return base.to_string();
    }
    if base.is_empty() {
        return next.to_string();
    }

    let addition_chars = chars(next);
    let addition_text = normalize_with_offsets(&addition_chars);
    let overlap = find_transcript_overlap(&normalize_with_offsets(&chars(base)), &addition_text, 4);
    let end = overlap.and_then(|overlap| {
        overlap
            .current_length
            .checked_sub(1)
            .and_then(|index| addition_text.ends.get(index).copied())
    });
    // Preview windows are consecutive slices of the same audio, so a missing
    // overlap is normal: continue the sentence instead of starting a paragraph.
    match end {
        None => format!("{base}{next}"),
        Some(end) => format!(
            "{base}{}",
            slice(&addition_chars, end, addition_chars.len())
        ),
    }
}

/// Selects the burned-in subtitle line from an OCR frame.
pub fn select_subtitle_ocr_line(
    blocks: Option<&[SubtitleOcrBlock]>,
    frame_width: f64,
    frame_height: f64,
    options: SubtitleOcrOptions,
) -> SubtitleOcrLine {
    let Some(blocks) = blocks else {
        return SubtitleOcrLine::default();
    };
    let minimum_height_ratio = options.minimum_height_ratio.unwrap_or(0.02);
    let minimum_center_y = options.minimum_center_y.unwrap_or(0.55);
    let maximum_center_y = options.maximum_center_y.unwrap_or(0.9);
    let maximum_height_ratio = options.maximum_height_ratio.unwrap_or(0.1);

    let mut candidates: Vec<&SubtitleOcrBlock> = blocks
        .iter()
        .filter(|block| {
            let center_x = (block.bbox.x0 + block.bbox.x1) / 2.0 / frame_width;
            let center_y = (block.bbox.y0 + block.bbox.y1) / 2.0 / frame_height;
            let text = strip_whitespace(&block.text);
            let text = text.trim();
            center_x >= 0.12
                && center_x <= 0.88
                && center_y >= minimum_center_y
                && center_y <= maximum_center_y
                && !text.is_empty()
                && text.chars().any(|character| is_han(character))
        })
        .collect();
    candidates.sort_by(|left, right| {
        compare_f64(left.bbox.y0, right.bbox.y0).then(compare_f64(left.bbox.x0, right.bbox.x0))
    });

    let mut lines: Vec<(f64, Vec<&SubtitleOcrBlock>)> = Vec::new();
    for block in candidates {
        let center_y = (block.bbox.y0 + block.bbox.y1) / 2.0;
        match lines
            .iter_mut()
            .find(|(line_center, _)| (line_center - center_y).abs() <= frame_height * 0.015)
        {
            Some((_, line_blocks)) => line_blocks.push(block),
            None => lines.push((center_y, vec![block])),
        }
    }

    let mut selected: Vec<SubtitleOcrLineEntry> = Vec::new();
    for (_, mut line_blocks) in lines {
        // Judge the assembled line, not each fragment.
        let top = line_blocks
            .iter()
            .map(|block| block.bbox.y0)
            .fold(f64::INFINITY, f64::min);
        let bottom = line_blocks
            .iter()
            .map(|block| block.bbox.y1)
            .fold(f64::NEG_INFINITY, f64::max);
        let left = line_blocks
            .iter()
            .map(|block| block.bbox.x0)
            .fold(f64::INFINITY, f64::min);
        let right = line_blocks
            .iter()
            .map(|block| block.bbox.x1)
            .fold(f64::NEG_INFINITY, f64::max);
        let height_ratio = (bottom - top) / frame_height;
        if height_ratio < minimum_height_ratio || height_ratio > maximum_height_ratio {
            continue;
        }

        line_blocks.sort_by(|left, right| compare_f64(left.bbox.x0, right.bbox.x0));
        let text: String = line_blocks
            .iter()
            .map(|block| {
                let cleaned = strip_whitespace(&block.text);
                cleaned.trim().to_string()
            })
            .collect();
        let han_count = text.chars().filter(|character| is_han(*character)).count();
        if han_count < 4 || text.chars().count() > 32 {
            continue;
        }
        let confidence = line_blocks
            .iter()
            .map(|block| block.confidence)
            .fold(f64::INFINITY, f64::min);
        selected.push(SubtitleOcrLineEntry {
            text,
            confidence,
            center_y: (top + bottom) / 2.0 / frame_height,
            center_x: (left + right) / 2.0 / frame_width,
            height_ratio,
        });
    }

    let confidence = selected
        .iter()
        .map(|line| line.confidence)
        .fold(f64::INFINITY, f64::min);
    SubtitleOcrLine {
        text: selected
            .iter()
            .map(|line| line.text.as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        confidence: if selected.is_empty() { 0.0 } else { confidence },
        lines: selected,
    }
}

fn is_han(character: char) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let regex = RE.get_or_init(|| Regex::new(r"\p{Han}").expect("valid regex"));
    is_match_char(regex, character)
}

pub fn select_subtitle_ocr_text(
    blocks: Option<&[SubtitleOcrBlock]>,
    frame_width: f64,
    frame_height: f64,
    options: SubtitleOcrOptions,
) -> String {
    select_subtitle_ocr_line(blocks, frame_width, frame_height, options).text
}
