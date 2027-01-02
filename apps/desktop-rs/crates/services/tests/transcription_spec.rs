//! Translation of `apps/desktop/tests/unit/transcription.test.ts` (612 lines,
//! 40 `it(...)` cases) against the Rust port of `shared/transcription.ts` and
//! `shared/transcription-reconcile.ts`.
//!
//! Every case keeps the TS input and the TS expectation verbatim; nothing here
//! needs a network, a model or a real video.

use mylike_services::transcription::{
    decode_pcm16, parse_web_vtt, parse_web_vtt_cues, split_transcript_sentences, BoundingBox,
    OcrSource, SubtitleOcrBlock, TimedSpeechChunk, TimedSubtitleCue,
};
use mylike_services::transcription_reconcile::{
    append_transcript_text, merge_overlapping_transcripts, merge_transcript_timeline,
    reconcile_subtitle_cues, reconcile_subtitle_cues_timed, select_subtitle_ocr_line,
    select_subtitle_ocr_text, MergeTranscriptOptions, SubtitleOcrOptions, TranscriptChunk,
    SUBTITLE_BAND_MAX_CENTER_Y, SUBTITLE_BAND_MIN_CENTER_Y,
};

fn speech(text: &str, start_seconds: f64) -> TimedSpeechChunk {
    TimedSpeechChunk::new(start_seconds, text)
}

fn cue(time_seconds: f64, text: &str) -> TimedSubtitleCue {
    TimedSubtitleCue::new(time_seconds, text)
}

/// `printedCue` in the TS spec: a confident PaddleOCR reading on the dialogue row.
fn printed_cue(time_seconds: f64, text: &str, center_y: f64) -> TimedSubtitleCue {
    TimedSubtitleCue::new(time_seconds, text)
        .with_confidence(0.96)
        .with_source(OcrSource::Guten)
        .with_layout(center_y, 0.5, 0.15)
}

fn block(text: &str, confidence: f64, x0: f64, y0: f64, x1: f64, y1: f64) -> SubtitleOcrBlock {
    SubtitleOcrBlock {
        text: text.to_string(),
        confidence,
        bbox: BoundingBox { x0, y0, x1, y1 },
    }
}

fn count(haystack: &str, needle: &str) -> usize {
    haystack.matches(needle).count()
}

fn close(left: f64, right: f64) -> bool {
    (left - right).abs() < 1e-9
}

// ---------------------------------------------------------------------------
// shared/transcription.ts
// ---------------------------------------------------------------------------

#[test]
fn decodes_little_endian_pcm16_samples_into_normalized_audio() {
    assert_eq!(
        decode_pcm16(&[0, 128, 0, 0, 0, 64]),
        vec![-1.0f32, 0.0, 0.5]
    );
}

#[test]
fn splits_sensevoice_text_into_readable_sentences() {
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
}

#[test]
fn extracts_readable_text_from_webvtt_subtitle_cues() {
    assert_eq!(
        parse_web_vtt(
            "\u{feff}WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n<c.yellow>你好 &amp; 欢迎</c>\n\n00:00:01.000 --> 00:00:02.000\n第二行\n字幕"
        ),
        "你好 & 欢迎\n第二行 字幕"
    );
}

#[test]
fn keeps_each_webvtt_cue_start_time_for_seekable_transcripts() {
    let cues = parse_web_vtt_cues(
        "WEBVTT\n\n00:00:01.500 --> 00:00:03.000\n<c.yellow>你好</c>\n\n01:02:03.250 --> 01:02:04.000\n第二行",
    );
    assert_eq!(cues.len(), 2);
    assert_eq!(cues[0].time_seconds, 1.5);
    assert_eq!(cues[0].text, "你好");
    assert_eq!(cues[1].time_seconds, 3723.25);
    assert_eq!(cues[1].text, "第二行");
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

#[test]
fn places_reconciled_sentences_on_the_video_timeline() {
    let result = reconcile_subtitle_cues_timed(
        &[],
        &[speech("第一句。第二句。", 0.0), speech("第三句。", 22.0)],
        0.0,
        0.0,
    );
    assert_eq!(result.text, "第一句。第二句。\n第三句。");
    assert_eq!(result.segments.len(), 3);
    assert_eq!(
        (
            result.segments[0].time_seconds,
            result.segments[0].text.as_str()
        ),
        (0.0, "第一句。")
    );
    assert_eq!(
        (
            result.segments[1].time_seconds,
            result.segments[1].text.as_str()
        ),
        (15.0, "第二句。")
    );
    assert_eq!(
        (
            result.segments[2].time_seconds,
            result.segments[2].text.as_str()
        ),
        (22.0, "第三句。")
    );
}

#[test]
fn converts_speech_window_times_to_the_video_timeline() {
    let result = reconcile_subtitle_cues_timed(
        &[],
        &[speech("第一句。", 2.0).with_duration(10.0)],
        5.0,
        9.0,
    );
    assert_eq!(result.segments.len(), 1);
    assert_eq!(result.segments[0].time_seconds, 6.0);
    assert_eq!(result.segments[0].text, "第一句。");
}

#[test]
fn builds_seekable_lines_from_live_preview_windows() {
    let timeline = merge_transcript_timeline(
        &[
            TranscriptChunk::new(0.0, "第一句。").with_duration(10.0),
            TranscriptChunk::new(10.0, "第二句。第三句。").with_duration(10.0),
        ],
        0.0,
        0.0,
        MergeTranscriptOptions {
            minimum_overlap: Some(4),
            join_continuous_chunks: None,
        },
    );
    assert_eq!(timeline.text, "第一句。\n第二句。第三句。");
    assert_eq!(timeline.segments.len(), 3);
    assert_eq!(timeline.segments[0].time_seconds, 0.0);
    assert_eq!(timeline.segments[1].time_seconds, 10.0);
    assert_eq!(timeline.segments[2].time_seconds, 15.0);
}

// ---------------------------------------------------------------------------
// OCR line selection
// ---------------------------------------------------------------------------

#[test]
fn keeps_only_large_confident_chinese_text_in_the_centered_subtitle_area() {
    assert_eq!(
        select_subtitle_ocr_text(
            Some(&[
                block("这", 12.0, 300.0, 760.0, 340.0, 800.0),
                block("几", 90.0, 342.0, 761.0, 380.0, 801.0),
                block("天呢", 40.0, 382.0, 759.0, 500.0, 800.0),
                block("评论区内容", 95.0, 10.0, 900.0, 200.0, 940.0),
                block("片头标题", 95.0, 300.0, 100.0, 500.0, 140.0),
                block("通知正文", 95.0, 300.0, 810.0, 500.0, 828.0),
            ]),
            720.0,
            1000.0,
            SubtitleOcrOptions::default(),
        ),
        "这几天呢"
    );
}

#[test]
fn selects_a_large_subtitle_line_from_a_cropped_subtitle_band() {
    assert_eq!(
        select_subtitle_ocr_text(
            Some(&[block(
                "空盆变蛇只是零门槛的获客头",
                98.0,
                333.0,
                252.0,
                949.0,
                300.0
            )]),
            1280.0,
            384.0,
            SubtitleOcrOptions {
                minimum_height_ratio: Some(0.012),
                minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
                maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
                maximum_height_ratio: Some(0.3),
            },
        ),
        "空盆变蛇只是零门槛的获客头"
    );
}

#[test]
fn keeps_a_subtitle_line_that_sits_against_the_bottom_of_the_band() {
    assert_eq!(
        select_subtitle_ocr_text(
            Some(&[block(
                "邹勇第一次走进芦溪王府",
                96.0,
                120.0,
                400.0,
                840.0,
                440.0
            )]),
            960.0,
            480.0,
            SubtitleOcrOptions {
                minimum_height_ratio: Some(0.012),
                minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
                maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
                maximum_height_ratio: Some(0.3),
            },
        ),
        "邹勇第一次走进芦溪王府"
    );
}

#[test]
fn assembles_a_subtitle_line_from_fragments_with_tight_ocr_boxes() {
    assert_eq!(
        select_subtitle_ocr_text(
            Some(&[
                block("衬盆变", 34.0, 185.0, 776.0, 259.0, 800.0),
                block("兹只是零门槛的获洛唆头", 53.0, 260.0, 776.0, 535.0, 804.0),
            ]),
            720.0,
            1280.0,
            SubtitleOcrOptions::default(),
        ),
        "衬盆变兹只是零门槛的获洛唆头"
    );
}

#[test]
fn reports_the_printed_row_of_each_subtitle_line() {
    let line = select_subtitle_ocr_line(
        Some(&[block("字幕内容", 95.0, 380.0, 760.0, 620.0, 800.0)]),
        1000.0,
        1000.0,
        SubtitleOcrOptions {
            minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
            maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
            ..SubtitleOcrOptions::default()
        },
    );
    assert_eq!(line.text, "字幕内容");
    let entry = &line.lines[0];
    assert!(close(entry.center_y, 0.78));
    assert!(close(entry.center_x, 0.5));
    assert!(close(entry.height_ratio, 0.04));
}

// ---------------------------------------------------------------------------
// Per-cue correction
// ---------------------------------------------------------------------------

#[test]
fn keeps_speech_text_when_an_ocr_cue_contains_recognition_errors() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "我还得用这些马。bug的app")],
            &[speech("我还得用这些满是bug的app", 0.0)],
            0.0,
            0.0
        ),
        "我还得用这些满是bug的app"
    );
}

#[test]
fn uses_a_matching_timed_subtitle_cue_to_correct_a_speech_homophone() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(29.0, "你还回来吃饭吗")],
            &[speech(
                "我们先来点开胃小菜。你看看这个光标，你还会来吃饭吗？",
                22.0
            )],
            0.0,
            0.0
        ),
        "我们先来点开胃小菜。你看看这个光标，你还回来吃饭吗？"
    );
}

#[test]
fn prefers_subtitle_characters_over_speech_homophones() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "在这个叫王林的男人面前，资本巨鳄")],
            &[speech("在这个叫亡林的男人面前，资本巨恶", 0.0)],
            0.0,
            0.0
        ),
        "在这个叫王林的男人面前，资本巨鳄"
    );
}

#[test]
fn uses_the_clear_subtitle_line_to_replace_a_speech_mishearing() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "空盆变蛇只是零门槛的获客噱头")],
            &[speech("轰盆变舌只是零门槛的霍克噱头", 0.0)],
            0.0,
            0.0
        ),
        "空盆变蛇只是零门槛的获客噱头"
    );
}

#[test]
fn keeps_speech_when_the_ocr_line_is_unreadable() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "只县区站习放天")],
            &[speech("轰盆变舌只是零门槛的霍克噱头", 0.0)],
            0.0,
            0.0
        ),
        "轰盆变舌只是零门槛的霍克噱头"
    );
}

#[test]
fn fills_characters_the_subtitle_ocr_missed_from_the_speech() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "空盆变蛇只是零门槛的获客头")
                .with_confidence(0.97)
                .with_source(OcrSource::Guten)],
            &[speech("轰盆变舌只是零门槛的霍克噱头", 0.0)],
            0.0,
            0.0
        ),
        "空盆变蛇只是零门槛的获客噱头"
    );
}

#[test]
fn keeps_the_more_confident_reading_when_two_ocr_engines_see_the_same_line() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[
                cue(10.0, "轰盆变蛇只是零门槛的霍克噱头")
                    .with_confidence(0.45)
                    .with_source(OcrSource::Tesseract),
                cue(10.5, "空盆变蛇只是零门槛的获客噱头")
                    .with_confidence(0.97)
                    .with_source(OcrSource::Guten),
            ],
            &[speech("轰盆变蛇只是零门槛的霍克噱头", 0.0)],
            0.0,
            0.0
        ),
        "空盆变蛇只是零门槛的获客噱头"
    );
}

#[test]
fn keeps_the_spoken_word_when_the_subtitle_ocr_is_a_shape_error() {
    let cases = [
        ("别以为这是拙劣的江湖杂耍", "别以为这是拙劣的江湖杂要"),
        (
            "今天让我们撕开神龛伪装彻底起底",
            "今天让我们撕开神复伪装彻底起底",
        ),
        ("7岁离家上峨眉山拜师学艺", "七罗离家上峨眉山拜师学艺"),
        ("只存在于他自己的讲述中", "只存在于他自已的讲述中"),
        ("穿着洗得发白的囚服", "穿着洗得发白的因服"),
    ];
    for (spoken, printed) in cases {
        assert_eq!(
            reconcile_subtitle_cues(
                &[cue(0.0, printed)
                    .with_confidence(0.97)
                    .with_source(OcrSource::Guten)],
                &[speech(spoken, 0.0)],
                0.0,
                0.0
            ),
            spoken,
            "spoken={spoken} printed={printed}"
        );
    }
}

#[test]
fn keeps_the_subtitle_reading_for_names_and_confusable_finals() {
    let cases = [
        (
            "在这个叫王灵的男人面前",
            "在这个叫王林的男人面前",
            "在这个叫王林的男人面前",
        ),
        (
            "更让人头皮发麻的是他的座上兵",
            "更让人头皮发麻的是他的座上宾",
            "更让人头皮发麻的是他的座上宾",
        ),
        (
            "邹勇第一次走进无溪王府",
            "邹勇第一次走进芦溪王府",
            "邹勇第一次走进芦溪王府",
        ),
        (
            "压在了亡命毒的屠刀上",
            "压在了亡命徒的屠刀上",
            "压在了亡命徒的屠刀上",
        ),
    ];
    for (spoken, printed, expected) in cases {
        assert_eq!(
            reconcile_subtitle_cues(
                &[cue(0.0, printed)
                    .with_confidence(0.97)
                    .with_source(OcrSource::Guten)],
                &[speech(spoken, 0.0)],
                0.0,
                0.0
            ),
            expected,
            "spoken={spoken}"
        );
    }
}

#[test]
fn does_not_take_a_shape_error_from_the_boundary_half_of_a_subtitle() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.5, "我是阿祖今天让我们撕开神复伪装")
                .with_confidence(0.97)
                .with_source(OcrSource::Guten)],
            &[speech("撕开神龛，伪装彻底起底这场", 0.0)],
            0.0,
            0.0
        ),
        "撕开神龛，伪装彻底起底这场"
    );
}

#[test]
fn uses_the_audio_to_break_a_tie_between_two_ocr_readings_of_one_line() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[
                cue(6.0, "叱咤风云的资本巨鳄")
                    .with_confidence(0.9122)
                    .with_source(OcrSource::Guten),
                cue(8.0, "此咤风云的资本巨鳄")
                    .with_confidence(0.9197)
                    .with_source(OcrSource::Guten),
            ],
            &[speech(
                "在这个叫王林的男人面前，叱咤风云的资本巨鳄和手握重权的高官",
                0.0
            )],
            0.0,
            0.0
        ),
        "在这个叫王林的男人面前，叱咤风云的资本巨鳄和手握重权的高官"
    );
}

#[test]
fn restores_punctuation_inside_the_corrected_subtitle_span() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "我是阿祖今天让我们撕开神龛伪装")
                .with_confidence(0.97)
                .with_source(OcrSource::Guten)],
            &[speech("我是阿祖，今天让我们撕开神堪伪装。", 0.0)],
            0.0,
            0.0
        ),
        "我是阿祖，今天让我们撕开神龛伪装。"
    );
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "我是阿祖今天让我们撕开神龛伪装")
                .with_confidence(0.97)
                .with_source(OcrSource::Guten)],
            &[speech("我是阿祖，今天让我们撕开神龛伪装。", 0.0)],
            0.0,
            0.0
        ),
        "我是阿祖，今天让我们撕开神龛伪装。"
    );
}

// ---------------------------------------------------------------------------
// Window boundaries
// ---------------------------------------------------------------------------

#[test]
fn repairs_both_halves_of_a_subtitle_line_split_by_a_speech_window_boundary() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(29.0, "为什么会像中邪一样奉上千万巨资与膝盖")],
            &[
                speech("前文为什么会向众", 0.0),
                speech("洞邪一样奉上千万巨资与膝盖。后文", 22.0),
            ],
            0.0,
            0.0
        ),
        "前文为什么会像中邪一样奉上千万巨资与膝盖。后文"
    );
}

#[test]
fn drops_the_guessed_period_at_a_window_edge() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(29.0, "广东省政协原主席朱明国甚至在机场下跪")],
            &[
                speech("广东省政协原。", 0.0),
                speech("主席朱明国甚至在机场下跪。", 22.0),
            ],
            0.0,
            0.0
        ),
        "广东省政协原主席朱明国甚至在机场下跪。"
    );
}

#[test]
fn repairs_a_short_subtitle_tail_that_only_reaches_the_next_window() {
    let output = reconcile_subtitle_cues(
        &[cue(44.0, "别以为这是拙劣的江湖杂要")
            .with_confidence(0.95)
            .with_source(OcrSource::Guten)],
        &[
            speech(
                "别以为这是拙劣的江湖杂耍。他本质上是极度暴利的，地下权力杠杆孵化器，空盆变蛇只是零门槛的获客头。",
                22.0,
            ),
            speech(
                "胡杂耍，他本质上是极度暴利的，地下权力杠杆孵化器空盆变蛇只是零门槛的获客头，靠山引荐与批文变现。",
                44.0,
            ),
        ],
        0.0,
        0.0,
    );
    assert!(output.contains("拙劣的江湖杂耍"), "output={output}");
}

#[test]
fn aligns_ocr_cues_to_audio_time_when_streams_start_at_different_times() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(28.5, "字幕内容对应第一段语音")],
            &[
                speech("字幕内容，对应第一段语音。", 0.0),
                speech("这是第二段声音完全不同", 27.0),
            ],
            0.0,
            2.0
        ),
        "字幕内容，对应第一段语音。\n这是第二段声音完全不同"
    );
}

// ---------------------------------------------------------------------------
// Unrelated / partial OCR
// ---------------------------------------------------------------------------

#[test]
fn uses_sensevoice_instead_of_unrelated_ocr_text() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "头上戴的啥啊")],
            &[speech(
                "大家好，我是一个做测试的。这几天我感觉自己的职业信仰在逐渐天塌。",
                0.0
            )],
            0.0,
            0.0
        ),
        "大家好，我是一个做测试的。这几天我感觉自己的职业信仰在逐渐天塌。"
    );
}

#[test]
fn keeps_the_fuller_ocr_cue_when_the_same_subtitle_is_read_as_partial_text() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "二个做测试的"), cue(1.0, "大家好我是一个做测试的")],
            &[speech("大家好我是一个做测试的。", 0.0)],
            0.0,
            0.0
        ),
        "大家好我是一个做测试的。"
    );
}

#[test]
fn uses_sensevoice_when_ocr_cues_do_not_correspond_to_their_audio_chunk() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(30.0, "这是另一个时间段的字幕")],
            &[speech("这是这一段的语音识别结果", 0.0)],
            0.0,
            0.0
        ),
        "这是这一段的语音识别结果"
    );
}

#[test]
fn keeps_the_complete_speech_chunk_instead_of_partial_and_incorrect_ocr_cues() {
    assert_eq!(
        reconcile_subtitle_cues(
            &[cue(0.0, "这里是我的邮箱号的一条牛啊"), cue(1.0, "请求异常")],
            &[speech(
                "这里是我的蝴蝶号的一条通知啊，经典白屏请求异常。",
                0.0
            )],
            0.0,
            0.0
        ),
        "这里是我的蝴蝶号的一条通知啊，经典白屏请求异常。"
    );
}

#[test]
fn keeps_the_provided_list_interface_wording_instead_of_partial_ocr_fragments() {
    let spoken = "然后是今天周一的早上，这个理财的APP的list接口应该是全贵了，可用性应该直接跌零了，好几个地方的list都加载不出来。";
    assert_eq!(
        reconcile_subtitle_cues(
            &[
                cue(0.0, "巡几个地方的jiist都加载不出来"),
                cue(1.0, "地方的[list字加载不出洲"),
            ],
            &[speech(spoken, 0.0)],
            0.0,
            0.0
        ),
        spoken
    );
}

// ---------------------------------------------------------------------------
// Overlap merge
// ---------------------------------------------------------------------------

#[test]
fn removes_exact_text_repeated_across_overlapping_speech_chunks() {
    assert_eq!(
        merge_overlapping_transcripts(
            &[
                "前文我们先来点开胃小菜，这里是我要复制全文".to_string(),
                "我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标".to_string(),
            ],
            MergeTranscriptOptions::default(),
        ),
        "前文我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标"
    );
}

#[test]
fn replaces_near_matching_overlap_when_recognition_differs_at_the_window_boundary() {
    assert_eq!(
        merge_overlapping_transcripts(
            &[
                "我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标，你要。".to_string(),
                "全文啊，你看看这个光标，你还会来吃饭吗？".to_string(),
            ],
            MergeTranscriptOptions::default(),
        ),
        "我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标，你还会来吃饭吗？"
    );
}

#[test]
fn joins_a_short_exact_overlap_split_at_a_speech_window_boundary() {
    assert_eq!(
        merge_overlapping_transcripts(
            &[
                "但是作为一个质量工作。".to_string(),
                "质量工作者，我白天给我的研发提bug".to_string(),
            ],
            MergeTranscriptOptions::default(),
        ),
        "但是作为一个质量工作者，我白天给我的研发提bug"
    );
}

#[test]
fn appends_streaming_speech_without_rewriting_text_that_was_already_shown() {
    let shown = "我们先来点开胃小菜，这里是我要复制全文";
    let appended = append_transcript_text(shown, "复制全文啊，你看看这个光标");
    assert_eq!(
        appended,
        "我们先来点开胃小菜，这里是我要复制全文啊，你看看这个光标"
    );
    assert!(appended.starts_with(shown));
}

#[test]
fn continues_the_preview_line_when_the_next_window_shares_no_boundary_text() {
    assert_eq!(
        append_transcript_text("临时识别内容。", "继续转写内容。"),
        "临时识别内容。继续转写内容。"
    );
}

#[test]
fn ignores_empty_streaming_additions_and_seeds_from_empty_text() {
    assert_eq!(append_transcript_text("", "第一段。"), "第一段。");
    assert_eq!(append_transcript_text("第一段。", "  "), "第一段。");
}

// ---------------------------------------------------------------------------
// Dropped-line insertion
// ---------------------------------------------------------------------------

const ROW_SPEECH: &str =
    "今天我们四个人都是算法的工作然后有两个是大模型的我们就感觉最近这两年互联网招聘的影响太大了";

fn row_cues() -> Vec<TimedSubtitleCue> {
    vec![
        printed_cue(0.0, "今天我们四个人", 0.5),
        printed_cue(6.0, "都是算法的工作", 0.5),
        printed_cue(12.0, "然后有两个是大模型的", 0.5),
        printed_cue(18.0, "最近这两年互联网", 0.5),
        printed_cue(24.0, "互联网招聘的影响", 0.5),
    ]
}

#[test]
fn inserts_a_subtitle_line_the_recognizer_dropped_when_it_sits_on_the_dialogue_row() {
    let mut cues = row_cues();
    cues.push(printed_cue(3.0, "一起聊了聊人工智能", 0.5));
    let output = reconcile_subtitle_cues(&cues, &[speech(ROW_SPEECH, 0.0)], 0.0, 0.0);
    assert!(output.contains("一起聊了聊人工智能"), "output={output}");
    // The inserted clause splits the sentence; every spoken character survives.
    assert_eq!(output.replace("，一起聊了聊人工智能，", ""), ROW_SPEECH);
}

#[test]
fn discards_text_from_outside_the_dialogue_row_instead_of_inserting_it() {
    let mut cues = row_cues();
    cues.push(printed_cue(3.0, "一起聊了聊人工智能", 0.2));
    let output = reconcile_subtitle_cues(&cues, &[speech(ROW_SPEECH, 0.0)], 0.0, 0.0);
    assert!(!output.contains("一起聊了聊人工智能"), "output={output}");
}

#[test]
fn discards_dated_and_credited_screen_text_even_on_the_dialogue_row() {
    let mut cues = row_cues();
    cues.push(printed_cue(3.0, "7月19日商人邹勇展示王林送", 0.5));
    cues.push(printed_cue(9.0, "摄影记者张寒探访王府", 0.5));
    let output = reconcile_subtitle_cues(&cues, &[speech(ROW_SPEECH, 0.0)], 0.0, 0.0);
    assert!(!output.contains("7月19日"), "output={output}");
    assert!(!output.contains("摄影记者"), "output={output}");
}

#[test]
fn discards_burned_in_watermark_codes() {
    let mut cues = row_cues();
    cues.push(printed_cue(3.0, "这就是后来颇有名气的J08888", 0.5));
    let output = reconcile_subtitle_cues(&cues, &[speech(ROW_SPEECH, 0.0)], 0.0, 0.0);
    assert!(!output.contains("J08888"), "output={output}");
}

#[test]
fn does_not_repeat_a_line_the_speech_already_contains() {
    let mut cues = row_cues();
    cues.push(printed_cue(0.0, "今天我们四个人", 0.5));
    let output = reconcile_subtitle_cues(&cues, &[speech(ROW_SPEECH, 0.0)], 0.0, 0.0);
    assert_eq!(count(&output, "今天我们四个人"), 1, "output={output}");
}

#[test]
fn inserts_a_dropped_line_once_when_two_speech_windows_overlap() {
    let mut cues = row_cues();
    cues.push(printed_cue(23.0, "一起聊了聊人工智能", 0.5));
    let output = reconcile_subtitle_cues(
        &cues,
        &[
            speech(ROW_SPEECH, 0.0),
            speech("我们最近这两年互联网招聘的影响太大了", 22.0),
        ],
        0.0,
        0.0,
    );
    assert_eq!(count(&output, "一起聊了聊人工智能"), 1, "output={output}");
}

#[test]
fn inserts_a_line_that_repeats_a_phrase_matched_minutes_earlier() {
    let mut cues = row_cues();
    cues.push(printed_cue(62.0, "在江西萍乡芦溪县人民西路213号", 0.5));
    cues.push(printed_cue(
        152.0,
        "而如今如果再来到江西萍乡芦溪县人民西路213号",
        0.5,
    ));
    let output = reconcile_subtitle_cues(
        &cues,
        &[
            speech(ROW_SPEECH, 0.0),
            speech("他在江西萍乡芦溪县人民西路213号建起了王府", 60.0),
            speech("回头看王林的一生从一个劳改车间的普通工人到气功大师", 150.0),
        ],
        0.0,
        0.0,
    );
    assert!(
        output.contains("而如今如果再来到江西萍乡芦溪县人民西路213号"),
        "output={output}"
    );
}

#[test]
fn does_not_insert_numbers_the_recognizer_already_wrote_in_digits() {
    let speech_text =
        "他们真正关心的是王林到底认识谁。90年代到21世纪初，中国经济高速发展，土地项目审批也放开";
    let output = reconcile_subtitle_cues(
        &[
            printed_cue(0.0, "他们真正关心的是王林", 0.5),
            printed_cue(3.0, "90年代到21世纪初", 0.5),
            printed_cue(6.0, "中国经济高速发展", 0.5),
            printed_cue(9.0, "土地项目审批也放开", 0.5),
            printed_cue(12.0, "他们真正关心的是", 0.5),
            printed_cue(4.0, "九十年代到二十一世纪初", 0.5),
        ],
        &[speech(speech_text, 0.0)],
        0.0,
        0.0,
    );
    assert!(
        !output.contains("九十年代到二十一世纪初"),
        "output={output}"
    );
    assert!(output.contains("90年代到21世纪初"), "output={output}");
}

// ---------------------------------------------------------------------------
// Whole-line takeover (English terms)
// ---------------------------------------------------------------------------

#[test]
fn recovers_an_english_term_the_recognizer_spelled_with_chinese_syllables() {
    let output = reconcile_subtitle_cues(
        &[
            printed_cue(0.0, "你觉得你现在相对于agent", 0.5),
            printed_cue(3.0, "还有什么壁垒", 0.5),
        ],
        &[speech("你觉得你现在相对于A健科还有什么壁垒", 0.0)],
        0.0,
        0.0,
    );
    assert!(output.contains("相对于agent"), "output={output}");
    assert!(!output.contains("A健科"), "output={output}");
}

#[test]
fn leaves_that_recovery_alone_when_two_overlapping_windows_both_see_the_line() {
    let line = "你觉得你现在相对于agent";
    let spoken = "你觉得你现在相对于A健科还有什么壁垒";
    let output = reconcile_subtitle_cues(
        &[printed_cue(2.0, line, 0.5)],
        &[speech(spoken, 0.0), speech(spoken, 1.0)],
        0.0,
        0.0,
    );
    assert!(!output.contains("agent"), "output={output}");
}

#[test]
fn does_not_take_over_speech_for_a_chinese_line_the_ocr_misread() {
    let output = reconcile_subtitle_cues(
        &[printed_cue(0.0, "空盆变蛇只是零门槛的获客头", 0.5)],
        &[speech("盆变舌只是临门槛的霍克噱头", 0.0)],
        0.0,
        0.0,
    );
    assert!(!output.contains("空盆变蛇"), "output={output}");
}
