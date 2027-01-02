//! Native PP-OCRv4 subtitle OCR using ONNX Runtime via `ort` (feature
//! `native-ocr`).
//!
//! This is a Rust port of the exact pipeline `@gutenye/ocr-node` 1.4.9 runs
//! for MyLike's Node sidecar (`ocr-worker.cjs`):
//!
//! 1. **Detection** — resize the frame to a multiple of 32 with aspect-preserving
//!    centering (black padding), feed BGR `[0,1]` NCHW to
//!    `ch_PP-OCRv4_det_infer.onnx`, threshold the probability map at `0.03`,
//!    extract connected-component outlines, compute each outline's minimum-area
//!    rectangle, expand ("unclip") it by `area * 1.5 / perimeter`, scale back to
//!    source pixels, and perspective-warp the quad out of the frame.
//! 2. **Recognition** — resize each line crop to height 48, feed BGR `[0,1]`
//!    NCHW to `ch_PP-OCRv4_rec_infer.onnx`, greedy-CTC decode with
//!    `ppocr_keys_v1.txt` (blank = 0, dictionary index = token - 1, trailing
//!    space appended), drop lines below mean confidence `0.5`, group lines whose
//!    vertical midlines are within half the average line height, sort each
//!    group left→right, and join the group's text with spaces.
//!
//! The output contract is [`OcrEngine::recognize`]: `text`, `confidence` in
//! `0..1`, and `bbox` in original frame pixel coordinates. `OcrEngine::source`
//! stays [`OcrSource::Guten`] because the cues produced for the same frame are
//! expected to be interchangeable with the Node sidecar's output.
//!
//! ONNX Runtime itself is loaded dynamically (`ort/load-dynamic`) from the
//! path given in [`NativeOcrConfig::runtime_path`] so the default build does
//! not link or bundle the 30+ MB `onnxruntime.dll`.

use crate::subtitle_ocr_models::SubtitleOcrModels;
use crate::subtitle_ocr_pool::OcrEngineFactory;
use crate::transcription::{BoundingBox, OcrSource, SubtitleOcrBlock};
use crate::transcription_engine::OcrEngine;
use crate::BoxFuture;
use mylike_core::AppError;
use ort::environment::Environment;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::TensorRef;
use std::path::Path;
use std::sync::{Arc, Mutex};

const DETECTION_BASE_SIZE: usize = 32;
const DETECTION_THRESHOLD: f32 = 0.03;
const DETECTION_MIN_SIZE: f64 = 3.0;
const DETECTION_MIN_SIZE_AFTER_UNCLIP: f64 = 5.0;
const UNCLIP_RATIO: f64 = 1.5;
const RECOGNITION_HEIGHT: usize = 48;
const RECOGNITION_MIN_CONFIDENCE: f64 = 0.5;

// ---------------------------------------------------------------------------
// Public configuration / factory / engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct NativeOcrConfig {
    pub models: SubtitleOcrModels,
    pub runtime_path: std::path::PathBuf,
    pub intra_threads: usize,
}

impl NativeOcrConfig {
    pub fn new(models: SubtitleOcrModels, runtime_path: impl Into<std::path::PathBuf>) -> Self {
        let configured = std::env::var("MYLIKE_OCR_INTRA_THREADS")
            .ok()
            .and_then(|value| value.trim().parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(1);
        Self {
            models,
            runtime_path: runtime_path.into(),
            intra_threads: configured,
        }
    }

    pub fn with_intra_threads(mut self, threads: usize) -> Self {
        self.intra_threads = threads.max(1);
        self
    }
}

/// Creates one [`NativeOcrEngine`] per OCR pool slot. Session loading is lazy so
/// pool startup stays cheap and an idle pool holds no ONNX runtime memory.
pub struct NativeOcrFactory {
    config: Arc<NativeOcrConfig>,
}

impl NativeOcrFactory {
    pub fn new(config: NativeOcrConfig) -> Self {
        Self {
            config: Arc::new(config),
        }
    }
}

impl OcrEngineFactory for NativeOcrFactory {
    fn create(&self) -> Result<Arc<dyn OcrEngine>, AppError> {
        Ok(Arc::new(NativeOcrEngine {
            config: self.config.clone(),
            sessions: Arc::new(Mutex::new(None)),
        }))
    }
}

struct NativeSessions {
    detection: Session,
    recognition: Session,
    dictionary: Vec<String>,
}

struct NativeOcrEngine {
    config: Arc<NativeOcrConfig>,
    sessions: Arc<Mutex<Option<NativeSessions>>>,
}

impl NativeOcrEngine {
    fn load_sessions(config: &NativeOcrConfig) -> Result<NativeSessions, AppError> {
        for path in [
            &config.models.detection_path,
            &config.models.recognition_path,
            &config.models.dictionary_path,
            &config.runtime_path,
        ] {
            if !path.is_file() {
                return Err(load_failed(format!(
                    "native OCR 所需文件不存在：{}",
                    path.display()
                )));
            }
        }
        let environment = ort_environment(&config.runtime_path)?;
        let detection = build_session(
            &environment,
            &config.models.detection_path,
            config.intra_threads,
        )?;
        let recognition = build_session(
            &environment,
            &config.models.recognition_path,
            config.intra_threads,
        )?;
        let dictionary_text = std::fs::read_to_string(&config.models.dictionary_path)
            .map_err(|error| load_failed(format!("无法读取 OCR 字典：{error}")))?;
        let mut dictionary: Vec<String> = dictionary_text.split('\n').map(str::to_string).collect();
        // Mirrors `[...dictionaryText.split('\n'), ' ']` in @gutenye/ocr-node.
        dictionary.push(" ".to_string());
        Ok(NativeSessions {
            detection,
            recognition,
            dictionary,
        })
    }
}

impl OcrEngine for NativeOcrEngine {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        _frame_width: u32,
        _frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        let sessions = self.sessions.clone();
        let config = self.config.clone();
        let frame = frame.to_path_buf();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let mut guard = sessions
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.is_none() {
                    *guard = Some(NativeOcrEngine::load_sessions(&config)?);
                }
                let sessions = guard.as_mut().expect("sessions loaded");
                recognize_with_sessions(sessions, &frame)
            })
            .await
            .map_err(|error| load_failed(format!("OCR 任务失败：{error}")))?
        })
    }

    fn source(&self) -> OcrSource {
        OcrSource::Guten
    }

    fn release(&self) {
        // Never block: a timed-out pool slot may still have a blocking
        // inference holding the lock; dropping the last `Arc` frees it then.
        if let Ok(mut guard) = self.sessions.try_lock() {
            guard.take();
        }
    }
}

fn ort_environment(runtime_path: &Path) -> Result<Environment, AppError> {
    static ENVIRONMENT: Mutex<Option<Environment>> = Mutex::new(None);
    let mut guard = ENVIRONMENT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(environment) = guard.as_ref() {
        return Ok(environment.clone());
    }
    let builder = ort::init_from(runtime_path)
        .map_err(|error| load_failed(format!("无法加载 onnxruntime 动态库：{error}")))?;
    let environment = builder
        .with_name("mylike-native-ocr")
        .build()
        .map_err(|error| load_failed(format!("无法初始化 onnxruntime：{error}")))?;
    *guard = Some(environment.clone());
    Ok(environment)
}

fn build_session(
    environment: &Environment,
    model_path: &Path,
    intra_threads: usize,
) -> Result<Session, AppError> {
    let mut builder = Session::builder(environment)
        .map_err(|error| load_failed(format!("无法创建 ONNX 会话：{error}")))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|error| load_failed(format!("无法配置 ONNX 会话：{error}")))?
        .with_intra_threads(intra_threads)
        .map_err(|error| load_failed(format!("无法配置 ONNX 线程数：{error}")))?
        .with_inter_threads(1)
        .map_err(|error| load_failed(format!("无法配置 ONNX 线程数：{error}")))?;
    builder.commit_from_file(model_path).map_err(|error| {
        load_failed(format!(
            "无法加载 OCR 模型 {}：{error}",
            model_path.display()
        ))
    })
}

fn load_failed(diagnostic: impl Into<String>) -> AppError {
    let diagnostic = diagnostic.into();
    if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
        eprintln!("[transcription] native-ocr error: {diagnostic}");
    }
    AppError::new(
        "TRANSCRIPTION_OCR_LOAD_FAILED",
        "无法加载本机字幕识别模型。",
    )
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
}

#[derive(Debug, Clone)]
struct RotatedRect {
    center: Point,
    axis_u: Point,
    axis_v: Point,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone)]
struct RawLine {
    text: String,
    mean: f64,
    corners: [Point; 4],
}

#[derive(Debug, Clone)]
struct FinalLine {
    text: String,
    mean: f64,
    bbox: BoundingBox,
}

struct LineImage {
    image: image::RgbaImage,
    box_points: [Point; 4],
}

fn recognize_with_sessions(
    sessions: &mut NativeSessions,
    frame: &Path,
) -> Result<Vec<SubtitleOcrBlock>, AppError> {
    let bytes = std::fs::read(frame)
        .map_err(|error| load_failed(format!("无法读取字幕帧 {}：{error}", frame.display())))?;
    let decoded = image::load_from_memory(&bytes)
        .map_err(|error| load_failed(format!("无法解码字幕帧：{error}")))?
        .to_rgba8();
    recognize_image(sessions, &decoded)
}

fn recognize_image(
    sessions: &mut NativeSessions,
    source: &image::RgbaImage,
) -> Result<Vec<SubtitleOcrBlock>, AppError> {
    let (src_w, src_h) = source.dimensions();
    if src_w == 0 || src_h == 0 {
        return Ok(Vec::new());
    }
    let line_images = detect_lines(sessions, source)?;
    let mut lines: Vec<RawLine> = Vec::with_capacity(line_images.len());
    let debug_dir = std::env::var_os("MYLIKE_OCR_DEBUG_DIR").map(std::path::PathBuf::from);
    if let Some(dir) = &debug_dir {
        let _ = std::fs::create_dir_all(dir);
    }
    for (index, line) in line_images.iter().enumerate() {
        let crop = resize_for_recognition(&line.image)?;
        if let Some(dir) = &debug_dir {
            let _ = image::DynamicImage::ImageRgba8(crop.clone())
                .to_rgb8()
                .save(dir.join(format!("native-line-{index}.jpg")));
        }
        let (text, mean) = recognize_line(&mut sessions.recognition, &crop, &sessions.dictionary)?;
        if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
            eprintln!(
                "[native-ocr] line text={text:?} mean={mean:.4} box={:?}",
                line.box_points
            );
        }
        lines.push(RawLine {
            text,
            mean,
            corners: line.box_points,
        });
    }
    // `Recognition.run` unshifts each decoded line, so `calculateBox` receives
    // them in reverse crop order. Preserve that ordering for grouping parity.
    lines.reverse();
    let merged = calculate_box(lines);
    Ok(merged
        .into_iter()
        .map(|line| SubtitleOcrBlock {
            text: line.text,
            confidence: line.mean,
            bbox: line.bbox,
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/// Mirrors `@gutenye/ocr-node` `Detection.run` + `splitIntoLineImages`.
fn detect_lines(
    sessions: &mut NativeSessions,
    source: &image::RgbaImage,
) -> Result<Vec<LineImage>, AppError> {
    // `Detection.run` resizes to a multiple of 32 first, then
    // `splitIntoLineImages(outputImage, inputImage)` scales boxes and crops
    // pixels in that padded image's coordinate space. Returned boxes are
    // therefore in the resized (multiple-of-32) frame, matching the Node
    // sidecar's coordinates.
    let resized = detection_input_image(source);
    let (frame_w, frame_h) = resized.dimensions();
    let (det_w, det_h) = resized.dimensions();
    let input = image_to_nchw(&resized);
    let tensor = TensorRef::from_array_view((
        [1usize, 3, det_h as usize, det_w as usize],
        input.as_slice(),
    ))
    .map_err(|error| load_failed(format!("无法创建检测输入张量：{error}")))?;
    let outputs = sessions
        .detection
        .run(ort::inputs![tensor])
        .map_err(|error| load_failed(format!("检测模型推理失败：{error}")))?;
    let (shape, probabilities) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|error| load_failed(format!("无法读取检测结果：{error}")))?;
    if shape.len() != 4 {
        return Err(load_failed("检测结果形状无效。"));
    }
    let out_h = shape[2].max(0) as usize;
    let out_w = shape[3].max(0) as usize;
    if out_h == 0 || out_w == 0 || probabilities.len() < out_h * out_w {
        return Err(load_failed("检测结果尺寸无效。"));
    }
    let mask: Vec<bool> = probabilities[..out_h * out_w]
        .iter()
        .map(|value| *value > DETECTION_THRESHOLD)
        .collect();
    let contours = extract_contours(&mask, out_w, out_h);
    let rx = det_w as f64 / out_w as f64;
    let ry = det_h as f64 / out_h as f64;

    let mut lines = Vec::new();
    for contour in contours {
        let Some(rect) = min_area_rect(&contour) else {
            continue;
        };
        if rect.width.min(rect.height) < DETECTION_MIN_SIZE {
            continue;
        }
        let box_points = order_mini_box(rect_corners(&rect));
        // unclip: offset the rectangle outward by area * ratio / perimeter.
        // ClipperOffset(join=Round, end=Closed) produces the Minkowski sum with
        // a disk; its minimum-area rectangle is the original rectangle inflated
        // by `distance` on every side.
        let area = polygon_area(&box_points).abs();
        let perimeter = polygon_length(&box_points);
        if perimeter <= 0.0 {
            continue;
        }
        let distance = (area * UNCLIP_RATIO) / perimeter;
        let expanded = RotatedRect {
            width: rect.width + distance * 2.0,
            height: rect.height + distance * 2.0,
            ..rect.clone()
        };
        if expanded.width.min(expanded.height) < DETECTION_MIN_SIZE_AFTER_UNCLIP {
            continue;
        }
        let scaled: [Point; 4] = order_mini_box(rect_corners(&expanded))
            .map(|point| Point::new(point.x * rx, point.y * ry));
        // getMiniBoxes already ordered by min area rect convention; orderPointsClockwise
        // re-orders by x+y / x-y heuristics exactly like the JS port.
        let ordered = order_points_clockwise(scaled);
        let rounded = ordered.map(|point| {
            Point::new(
                js_round(point.x).clamp(0.0, frame_w as f64),
                js_round(point.y).clamp(0.0, frame_h as f64),
            )
        });
        let rect_width = trunc_int(distance_between(rounded[0], rounded[1]));
        let rect_height = trunc_int(distance_between(rounded[0], rounded[3]));
        if rect_width <= 3.0 || rect_height <= 3.0 {
            continue;
        }
        // The JS implementation crops with the unrounded scaled `box` points.
        if let Some(image) = rotate_crop_image(&resized, &scaled) {
            lines.push(LineImage {
                image,
                box_points: scaled,
            });
        }
    }
    Ok(lines)
}

fn detection_resize_dims(width: u32, height: u32) -> (u32, u32) {
    let nw = (width as f64 / DETECTION_BASE_SIZE as f64).ceil() as u32 * DETECTION_BASE_SIZE as u32;
    let nh =
        (height as f64 / DETECTION_BASE_SIZE as f64).ceil() as u32 * DETECTION_BASE_SIZE as u32;
    (
        nw.max(DETECTION_BASE_SIZE as u32),
        nh.max(DETECTION_BASE_SIZE as u32),
    )
}

/// Resize to a multiple of 32 with `fit: contain` semantics (centered on black),
/// matching sharp's `image.resize({ width, height, fit: 'contain' })`.
fn detection_input_image(source: &image::RgbaImage) -> image::RgbaImage {
    let (w, h) = source.dimensions();
    let (nw, nh) = detection_resize_dims(w, h);
    if nw == w && nh == h {
        return source.clone();
    }
    let scale = (nw as f64 / w as f64).min(nh as f64 / h as f64);
    let cw = ((w as f64 * scale).round() as u32).clamp(1, nw);
    let ch = ((h as f64 * scale).round() as u32).clamp(1, nh);
    let resized = if cw == w && ch == h {
        source.clone()
    } else {
        image::imageops::resize(source, cw, ch, image::imageops::FilterType::Lanczos3)
    };
    let mut canvas = image::RgbaImage::from_pixel(nw, nh, image::Rgba([0, 0, 0, 255]));
    let left = (nw - cw) / 2;
    let top = (nh - ch) / 2;
    image::imageops::replace(&mut canvas, &resized, left as i64, top as i64);
    canvas
}

/// BGR, `[0, 1]`, NCHW — exactly `ModelBase.imageToInput` with default mean/std.
fn image_to_nchw(image: &image::RgbaImage) -> Vec<f32> {
    let (w, h) = image.dimensions();
    let pixels = (w * h) as usize;
    let mut data = vec![0.0f32; 3 * pixels];
    for (index, pixel) in image.pixels().enumerate() {
        let [r, g, b, _] = pixel.0;
        data[index] = b as f32 / 255.0;
        data[pixels + index] = g as f32 / 255.0;
        data[2 * pixels + index] = r as f32 / 255.0;
    }
    data
}

fn extract_contours(mask: &[bool], width: usize, height: usize) -> Vec<Vec<Point>> {
    let mut labels = vec![0u32; width * height];
    let mut contours = Vec::new();
    let mut next_label = 1u32;
    let mut queue: Vec<usize> = Vec::new();
    for start in 0..width * height {
        if !mask[start] || labels[start] != 0 {
            continue;
        }
        let label = next_label;
        next_label += 1;
        labels[start] = label;
        queue.clear();
        queue.push(start);
        let mut head = 0;
        while head < queue.len() {
            let index = queue[head];
            head += 1;
            let x = (index % width) as isize;
            let y = (index / width) as isize;
            for dy in -1..=1 {
                for dx in -1..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x + dx;
                    let ny = y + dy;
                    if nx < 0 || ny < 0 || nx >= width as isize || ny >= height as isize {
                        continue;
                    }
                    let neighbor = ny as usize * width + nx as usize;
                    if mask[neighbor] && labels[neighbor] == 0 {
                        labels[neighbor] = label;
                        queue.push(neighbor);
                    }
                }
            }
        }
        // Boundary pixels of this component (8-connected background).
        let mut points = Vec::new();
        for &index in &queue {
            let x = (index % width) as isize;
            let y = (index / width) as isize;
            let mut boundary = false;
            'neighbors: for dy in -1..=1 {
                for dx in -1..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x + dx;
                    let ny = y + dy;
                    if nx < 0 || ny < 0 || nx >= width as isize || ny >= height as isize {
                        boundary = true;
                        break 'neighbors;
                    }
                    if labels[ny as usize * width + nx as usize] != label {
                        boundary = true;
                        break 'neighbors;
                    }
                }
            }
            if boundary {
                points.push(Point::new(x as f64, y as f64));
            }
        }
        if points.len() >= 3 {
            contours.push(points);
        }
    }
    contours
}

fn convex_hull(points: &[Point]) -> Vec<Point> {
    let mut sorted = points.to_vec();
    sorted.sort_by(|a, b| {
        a.x.partial_cmp(&b.x)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.y.partial_cmp(&b.y).unwrap_or(std::cmp::Ordering::Equal))
    });
    sorted.dedup_by(|a, b| a.x == b.x && a.y == b.y);
    if sorted.len() <= 2 {
        return sorted;
    }
    let cross = |o: Point, a: Point, b: Point| -> f64 {
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
    };
    let mut lower: Vec<Point> = Vec::new();
    for &point in &sorted {
        while lower.len() >= 2
            && cross(lower[lower.len() - 2], *lower.last().unwrap(), point) <= 0.0
        {
            lower.pop();
        }
        lower.push(point);
    }
    let mut upper: Vec<Point> = Vec::new();
    for &point in sorted.iter().rev() {
        while upper.len() >= 2
            && cross(upper[upper.len() - 2], *upper.last().unwrap(), point) <= 0.0
        {
            upper.pop();
        }
        upper.push(point);
    }
    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

fn min_area_rect(points: &[Point]) -> Option<RotatedRect> {
    let hull = convex_hull(points);
    if hull.is_empty() {
        return None;
    }
    if hull.len() == 1 {
        return Some(RotatedRect {
            center: hull[0],
            axis_u: Point::new(1.0, 0.0),
            axis_v: Point::new(0.0, 1.0),
            width: 0.0,
            height: 0.0,
        });
    }
    let mut best: Option<(f64, RotatedRect)> = None;
    let edges = if hull.len() == 2 { 1 } else { hull.len() };
    for index in 0..edges {
        let a = hull[index];
        let b = hull[(index + 1) % hull.len()];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let length = (dx * dx + dy * dy).sqrt();
        if length <= f64::EPSILON {
            continue;
        }
        let u = Point::new(dx / length, dy / length);
        let v = Point::new(-u.y, u.x);
        let mut min_u = f64::INFINITY;
        let mut max_u = f64::NEG_INFINITY;
        let mut min_v = f64::INFINITY;
        let mut max_v = f64::NEG_INFINITY;
        for point in &hull {
            let pu = point.x * u.x + point.y * u.y;
            let pv = point.x * v.x + point.y * v.y;
            min_u = min_u.min(pu);
            max_u = max_u.max(pu);
            min_v = min_v.min(pv);
            max_v = max_v.max(pv);
        }
        let width = max_u - min_u;
        let height = max_v - min_v;
        let area = width * height;
        let rect = RotatedRect {
            center: Point::new(
                u.x * (min_u + max_u) / 2.0 + v.x * (min_v + max_v) / 2.0,
                u.y * (min_u + max_u) / 2.0 + v.y * (min_v + max_v) / 2.0,
            ),
            axis_u: u,
            axis_v: v,
            width,
            height,
        };
        if best
            .as_ref()
            .map_or(true, |(best_area, _)| area < *best_area)
        {
            best = Some((area, rect));
        }
    }
    best.map(|(_, rect)| rect)
}

fn rect_corners(rect: &RotatedRect) -> [Point; 4] {
    let hw = rect.width / 2.0;
    let hh = rect.height / 2.0;
    let ux = rect.axis_u.x * hw;
    let uy = rect.axis_u.y * hw;
    let vx = rect.axis_v.x * hh;
    let vy = rect.axis_v.y * hh;
    let c = rect.center;
    [
        Point::new(c.x - ux - vx, c.y - uy - vy),
        Point::new(c.x + ux - vx, c.y + uy - vy),
        Point::new(c.x + ux + vx, c.y + uy + vy),
        Point::new(c.x - ux + vx, c.y - uy + vy),
    ]
}

/// `getMiniBoxes`: sort corners by x then re-index like the JS implementation.
fn order_mini_box(mut points: [Point; 4]) -> [Point; 4] {
    points.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal));
    let (index_1, index_4) = if points[1].y > points[0].y {
        (0usize, 1usize)
    } else {
        (1usize, 0usize)
    };
    let (index_2, index_3) = if points[3].y > points[2].y {
        (2usize, 3usize)
    } else {
        (3usize, 2usize)
    };
    [
        points[index_1],
        points[index_2],
        points[index_3],
        points[index_4],
    ]
}

/// Mirrors `orderPointsClockwise` from `splitIntoLineImages.ts`.
fn order_points_clockwise(points: [Point; 4]) -> [Point; 4] {
    let sums: Vec<f64> = points.iter().map(|point| point.x + point.y).collect();
    let mut min_index = 0usize;
    let mut max_index = 0usize;
    for index in 1..sums.len() {
        if sums[index] < sums[min_index] {
            min_index = index;
        }
        if sums[index] > sums[max_index] {
            max_index = index;
        }
    }
    let rect0 = points[min_index];
    let rect2 = points[max_index];
    let tmp: Vec<Point> = points
        .iter()
        .enumerate()
        .filter(|(index, _)| *index != min_index && *index != max_index)
        .map(|(_, point)| *point)
        .collect();
    if tmp.len() < 2 {
        return points;
    }
    let diff_x = tmp[1].x - tmp[0].x;
    let diff_y = tmp[1].y - tmp[0].y;
    let rect1 = if diff_x <= diff_y { tmp[0] } else { tmp[1] };
    let rect3 = if diff_x <= diff_y { tmp[1] } else { tmp[0] };
    [rect0, rect1, rect2, rect3]
}

fn polygon_area(points: &[Point; 4]) -> f64 {
    let mut area = 0.0;
    let mut previous = points[3];
    for point in points {
        area += previous.y * point.x - previous.x * point.y;
        previous = *point;
    }
    area / 2.0
}

fn polygon_length(points: &[Point; 4]) -> f64 {
    let mut perimeter = 0.0;
    let mut previous = points[3];
    for point in points {
        perimeter += ((previous.x - point.x).powi(2) + (previous.y - point.y).powi(2)).sqrt();
        previous = *point;
    }
    perimeter
}

fn distance_between(a: Point, b: Point) -> f64 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2)).sqrt()
}

fn trunc_int(value: f64) -> f64 {
    if value > 0.0 {
        value.floor()
    } else {
        value.ceil()
    }
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

// ---------------------------------------------------------------------------
// Perspective crop
// ---------------------------------------------------------------------------

fn rotate_crop_image(
    source: &image::RgbaImage,
    box_points: &[Point; 4],
) -> Option<image::RgbaImage> {
    let crop_width = trunc_int(
        distance_between(box_points[0], box_points[1])
            .max(distance_between(box_points[2], box_points[3])),
    ) as i64;
    let crop_height = trunc_int(
        distance_between(box_points[0], box_points[3])
            .max(distance_between(box_points[1], box_points[2])),
    ) as i64;
    if crop_width <= 0 || crop_height <= 0 {
        return None;
    }
    let dst = [
        Point::new(0.0, 0.0),
        Point::new(crop_width as f64, 0.0),
        Point::new(crop_width as f64, crop_height as f64),
        Point::new(0.0, crop_height as f64),
    ];
    let transform = homography(&dst, box_points)?;
    let (src_w, src_h) = (source.width() as i64, source.height() as i64);
    let mut output = image::RgbaImage::new(crop_width as u32, crop_height as u32);
    let pixels = source.as_raw();
    for y in 0..crop_height {
        for x in 0..crop_width {
            let xf = x as f64;
            let yf = y as f64;
            let denominator = transform[6] * xf + transform[7] * yf + 1.0;
            let (u, v) = if denominator.abs() < 1e-12 {
                (xf, yf)
            } else {
                (
                    (transform[0] * xf + transform[1] * yf + transform[2]) / denominator,
                    (transform[3] * xf + transform[4] * yf + transform[5]) / denominator,
                )
            };
            let pixel = sample_bicubic(pixels, src_w, src_h, u, v);
            output.put_pixel(x as u32, y as u32, image::Rgba(pixel));
        }
    }
    let mut result = output;
    if crop_height as f64 / crop_width as f64 >= 1.5 {
        let mut rotated = image::RgbaImage::new(crop_height as u32, crop_width as u32);
        for y in 0..crop_height {
            for x in 0..crop_width {
                // OpenCV getRotationMatrix2D(center, 90, 1) with dsize (rows, cols).
                let src_x = (crop_width - 1 - y) as u32;
                let src_y = x as u32;
                rotated.put_pixel(y as u32, x as u32, *result.get_pixel(src_x, src_y));
            }
        }
        result = rotated;
    }
    Some(result)
}

/// Homography mapping `from` corners to `to` corners (4 point pairs).
fn homography(from: &[Point; 4], to: &[Point; 4]) -> Option<[f64; 8]> {
    let mut matrix = [[0.0f64; 9]; 8];
    for i in 0..4 {
        let x = from[i].x;
        let y = from[i].y;
        let u = to[i].x;
        let v = to[i].y;
        matrix[i * 2] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u];
        matrix[i * 2 + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v];
    }
    for column in 0..8 {
        let mut pivot = column;
        for row in column + 1..8 {
            if matrix[row][column].abs() > matrix[pivot][column].abs() {
                pivot = row;
            }
        }
        if matrix[pivot][column].abs() < 1e-12 {
            return None;
        }
        matrix.swap(column, pivot);
        let divisor = matrix[column][column];
        for cell in column..9 {
            matrix[column][cell] /= divisor;
        }
        for row in 0..8 {
            if row == column {
                continue;
            }
            let factor = matrix[row][column];
            if factor == 0.0 {
                continue;
            }
            for cell in column..9 {
                matrix[row][cell] -= factor * matrix[column][cell];
            }
        }
    }
    let mut result = [0.0f64; 8];
    for index in 0..8 {
        result[index] = matrix[index][8];
    }
    Some(result)
}

fn cubic_weight(value: f64) -> f64 {
    const A: f64 = -0.75;
    let x = value.abs();
    if x <= 1.0 {
        ((A + 2.0) * x - (A + 3.0)) * x * x + 1.0
    } else if x < 2.0 {
        (((x - 5.0) * x + 8.0) * x - 4.0) * A
    } else {
        0.0
    }
}

fn sample_bicubic(pixels: &[u8], width: i64, height: i64, u: f64, v: f64) -> [u8; 4] {
    let base_x = u.floor() as i64;
    let base_y = v.floor() as i64;
    let fx = u - base_x as f64;
    let fy = v - base_y as f64;
    let weights_x = [
        cubic_weight(fx + 1.0),
        cubic_weight(fx),
        cubic_weight(1.0 - fx),
        cubic_weight(2.0 - fx),
    ];
    let weights_y = [
        cubic_weight(fy + 1.0),
        cubic_weight(fy),
        cubic_weight(1.0 - fy),
        cubic_weight(2.0 - fy),
    ];
    let mut channels = [0.0f64; 3];
    for (row, wy) in weights_y.iter().enumerate() {
        let sy = (base_y - 1 + row as i64).clamp(0, height - 1) as i64;
        for (column, wx) in weights_x.iter().enumerate() {
            let sx = (base_x - 1 + column as i64).clamp(0, width - 1) as i64;
            let index = ((sy * width + sx) * 4) as usize;
            let weight = wx * wy;
            channels[0] += pixels[index] as f64 * weight;
            channels[1] += pixels[index + 1] as f64 * weight;
            channels[2] += pixels[index + 2] as f64 * weight;
        }
    }
    [
        channels[0].round().clamp(0.0, 255.0) as u8,
        channels[1].round().clamp(0.0, 255.0) as u8,
        channels[2].round().clamp(0.0, 255.0) as u8,
        255,
    ]
}

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

fn resize_for_recognition(image: &image::RgbaImage) -> Result<image::RgbaImage, AppError> {
    let (w, h) = image.dimensions();
    if w == 0 || h == 0 {
        return Err(load_failed("字幕行裁剪为空。"));
    }
    let new_h = RECOGNITION_HEIGHT as u32;
    let new_w = ((w as f64 * new_h as f64) / h as f64).round().max(1.0) as u32;
    if new_w == w && new_h == h {
        Ok(image.clone())
    } else {
        Ok(image::imageops::resize(
            image,
            new_w,
            new_h,
            image::imageops::FilterType::Lanczos3,
        ))
    }
}

fn recognize_line(
    recognition: &mut Session,
    crop: &image::RgbaImage,
    dictionary: &[String],
) -> Result<(String, f64), AppError> {
    let (w, h) = crop.dimensions();
    let input = image_to_nchw(crop);
    let tensor =
        TensorRef::from_array_view(([1usize, 3, h as usize, w as usize], input.as_slice()))
            .map_err(|error| load_failed(format!("无法创建识别输入张量：{error}")))?;
    let outputs = recognition
        .run(ort::inputs![tensor])
        .map_err(|error| load_failed(format!("识别模型推理失败：{error}")))?;
    let (shape, logits) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|error| load_failed(format!("无法读取识别结果：{error}")))?;
    if shape.len() != 3 {
        return Err(load_failed("识别结果形状无效。"));
    }
    let timesteps = shape[1].max(0) as usize;
    let classes = shape[2].max(0) as usize;
    if timesteps == 0 || classes == 0 || logits.len() < timesteps * classes {
        return Err(load_failed("识别结果尺寸无效。"));
    }
    Ok(ctc_decode(dictionary, logits, timesteps, classes))
}

/// Greedy CTC decode matching `@gutenye/ocr-common` `decodeText`/`decode`.
fn ctc_decode(
    dictionary: &[String],
    probabilities: &[f32],
    timesteps: usize,
    classes: usize,
) -> (String, f64) {
    let mut text = String::new();
    let mut confidence_sum = 0.0f64;
    let mut kept = 0usize;
    let mut previous_index = 0usize;
    for step in 0..timesteps {
        let row = &probabilities[step * classes..(step + 1) * classes];
        let mut best_index = 0usize;
        let mut best_value = f32::NEG_INFINITY;
        for (index, value) in row.iter().enumerate() {
            if *value > best_value {
                best_value = *value;
                best_index = index;
            }
        }
        if best_index == 0 {
            previous_index = 0;
            continue;
        }
        if step > 0 && previous_index == best_index {
            previous_index = best_index;
            continue;
        }
        if best_index >= 1 {
            if let Some(character) = dictionary.get(best_index - 1) {
                text.push_str(character);
            }
        }
        confidence_sum += best_value as f64;
        kept += 1;
        previous_index = best_index;
    }
    let mean = if kept == 0 {
        0.0
    } else {
        confidence_sum / kept as f64
    };
    (text, mean)
}

fn calculate_box(lines: Vec<RawLine>) -> Vec<FinalLine> {
    let filtered: Vec<RawLine> = lines
        .into_iter()
        .filter(|line| line.mean >= RECOGNITION_MIN_CONFIDENCE)
        .collect();
    if filtered.is_empty() {
        return Vec::new();
    }
    let average_height = filtered
        .iter()
        .map(|line| line.corners[2].y - line.corners[0].y)
        .sum::<f64>()
        / filtered.len() as f64;
    let mut groups: Vec<Vec<RawLine>> = Vec::new();
    for line in filtered {
        let midline = (line.corners[0].y + line.corners[2].y) / 2.0;
        let target = groups.iter_mut().find(|group| {
            let first = &group[0].corners;
            let group_midline = (first[0].y + first[2].y) / 2.0;
            (group_midline - midline).abs() < average_height / 2.0
        });
        match target {
            Some(group) => group.push(line),
            None => groups.push(vec![line]),
        }
    }
    for group in &mut groups {
        group.sort_by(|a, b| {
            a.corners[0]
                .x
                .partial_cmp(&b.corners[0].x)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    groups.sort_by(|a, b| {
        a[0].corners[0]
            .y
            .partial_cmp(&b[0].corners[0].y)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    groups
        .into_iter()
        .map(|group| {
            let text = group
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            let mean = group.iter().map(|line| line.mean).sum::<f64>() / group.len() as f64;
            let first = &group[0].corners;
            let last = &group[group.len() - 1].corners;
            let corners = [first[0], last[1], last[2], first[3]];
            let x0 = corners
                .iter()
                .map(|point| point.x)
                .fold(f64::INFINITY, f64::min);
            let y0 = corners
                .iter()
                .map(|point| point.y)
                .fold(f64::INFINITY, f64::min);
            let x1 = corners
                .iter()
                .map(|point| point.x)
                .fold(f64::NEG_INFINITY, f64::max);
            let y1 = corners
                .iter()
                .map(|point| point.y)
                .fold(f64::NEG_INFINITY, f64::max);
            FinalLine {
                text,
                mean,
                bbox: BoundingBox { x0, y0, x1, y1 },
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn dictionary_from(text: &str) -> Vec<String> {
        let mut dictionary: Vec<String> = text.split('\n').map(str::to_string).collect();
        dictionary.push(" ".to_string());
        dictionary
    }

    #[test]
    fn detection_resize_dims_round_up_to_multiples_of_32() {
        assert_eq!(detection_resize_dims(960, 216), (960, 224));
        assert_eq!(detection_resize_dims(960, 288), (960, 288));
        assert_eq!(detection_resize_dims(1, 1), (32, 32));
    }

    #[test]
    fn detection_input_pads_with_black_and_keeps_pixels() {
        // Already a multiple of 32 in width and height: no resampling, only
        // centered vertical padding from 200x20 to 200? Use 64x20 -> 64x32.
        let source = image::RgbaImage::from_pixel(64, 20, image::Rgba([10, 20, 30, 255]));
        let resized = detection_input_image(&source);
        assert_eq!(resized.dimensions(), (64, 32));
        assert_eq!(resized.get_pixel(0, 0).0, [0, 0, 0, 255]);
        assert_eq!(resized.get_pixel(0, 6).0, [10, 20, 30, 255]);
        assert_eq!(resized.get_pixel(63, 25).0, [10, 20, 30, 255]);
        assert_eq!(resized.get_pixel(0, 31).0, [0, 0, 0, 255]);
    }

    #[test]
    fn image_to_nchw_uses_bgr_planes_in_unit_range() {
        let mut image = image::RgbaImage::new(2, 1);
        image.put_pixel(0, 0, image::Rgba([255, 128, 0, 255]));
        image.put_pixel(1, 0, image::Rgba([0, 0, 255, 255]));
        let data = image_to_nchw(&image);
        assert_eq!(data.len(), 6);
        // B plane
        assert!((data[0] - 0.0).abs() < 1e-6);
        assert!((data[1] - 1.0).abs() < 1e-6);
        // G plane
        assert!((data[2] - 128.0 / 255.0).abs() < 1e-6);
        assert!((data[3] - 0.0).abs() < 1e-6);
        // R plane
        assert!((data[4] - 1.0).abs() < 1e-6);
        assert!((data[5] - 0.0).abs() < 1e-6);
    }

    #[test]
    fn ctc_decode_removes_blanks_and_repeats_and_averages_confidence() {
        // classes: 0 blank, 1 'a', 2 'b', 3 'c' (plus trailing space entry).
        let dictionary = dictionary_from("a\nb\nc");
        let classes = 4;
        let logits: Vec<f32> = vec![
            // t0: blank
            0.9, 0.03, 0.04, 0.03, // t1: a 0.8
            0.1, 0.8, 0.05, 0.05, // t2: a repeat 0.9
            0.02, 0.9, 0.05, 0.03, // t3: blank 0.7
            0.7, 0.1, 0.1, 0.1, // t4: a again 0.6
            0.1, 0.6, 0.2, 0.1, // t5: b 0.7
            0.05, 0.1, 0.7, 0.15,
        ];
        let (text, mean) = ctc_decode(&dictionary, &logits, 6, classes);
        assert_eq!(text, "aab");
        let expected = (0.8 + 0.6 + 0.7) / 3.0;
        assert!((mean - expected as f64).abs() < 1e-6, "{mean}");
    }

    #[test]
    fn ctc_decode_appends_space_and_returns_zero_for_empty_output() {
        let dictionary = dictionary_from("a\nb");
        assert_eq!(dictionary[2], " ");
        // classes: 0 blank, 1 'a', 2 'b', 3 space.
        let classes = 4;
        let blank_only = vec![1.0f32, 0.0, 0.0, 0.0, 0.9, 0.05, 0.03, 0.02];
        let (text, mean) = ctc_decode(&dictionary, &blank_only, 2, classes);
        assert_eq!(text, "");
        assert_eq!(mean, 0.0);
        let space = vec![0.1f32, 0.05, 0.05, 0.8];
        let (text, mean) = ctc_decode(&dictionary, &space, 1, classes);
        assert_eq!(text, " ");
        assert!((mean - 0.8).abs() < 1e-6);
    }

    #[test]
    fn min_area_rect_matches_axis_aligned_rectangle() {
        let mut points = Vec::new();
        for y in 10..=20 {
            for x in 5..=30 {
                if x == 5 || x == 30 || y == 10 || y == 20 {
                    points.push(Point::new(x as f64, y as f64));
                }
            }
        }
        let rect = min_area_rect(&points).unwrap();
        assert!((rect.width - 25.0).abs() < 1e-6, "{}", rect.width);
        assert!((rect.height - 10.0).abs() < 1e-6, "{}", rect.height);
        let ordered_box = order_mini_box(rect_corners(&rect));
        // Ordering is [TL, TR, BR, BL].
        assert_eq!(ordered_box[0], Point::new(5.0, 10.0));
        assert_eq!(ordered_box[1], Point::new(30.0, 10.0));
        assert_eq!(ordered_box[2], Point::new(30.0, 20.0));
        assert_eq!(ordered_box[3], Point::new(5.0, 20.0));
    }

    #[test]
    fn unclip_inflates_rectangle_and_scales_to_source_pixels() {
        let points = vec![
            Point::new(100.0, 50.0),
            Point::new(200.0, 50.0),
            Point::new(200.0, 70.0),
            Point::new(100.0, 70.0),
        ];
        let rect = min_area_rect(&points).unwrap();
        let area = rect.width * rect.height;
        let perimeter = 2.0 * (rect.width + rect.height);
        let distance = area * UNCLIP_RATIO / perimeter;
        let expanded = RotatedRect {
            width: rect.width + distance * 2.0,
            height: rect.height + distance * 2.0,
            ..rect
        };
        let ordered_box = order_mini_box(rect_corners(&expanded));
        let ordered = order_points_clockwise(ordered_box);
        assert!((distance - (2000.0 * 1.5 / 240.0)).abs() < 1e-9);
        // TL stays upper-left, BR lower-right after expansion.
        assert!((ordered[0].x - (100.0 - distance)).abs() < 1e-6);
        assert!((ordered[0].y - (50.0 - distance)).abs() < 1e-6);
        assert!((ordered[2].x - (200.0 + distance)).abs() < 1e-6);
        assert!((ordered[2].y - (70.0 + distance)).abs() < 1e-6);
    }

    #[test]
    fn contour_extraction_finds_separate_components() {
        let mut mask = vec![false; 20 * 10];
        for y in 2..8 {
            for x in 3..9 {
                mask[y * 20 + x] = true;
            }
        }
        for y in 2..8 {
            for x in 12..18 {
                mask[y * 20 + x] = true;
            }
        }
        let contours = extract_contours(&mask, 20, 10);
        assert_eq!(contours.len(), 2);
        for contour in contours {
            let rect = min_area_rect(&contour).unwrap();
            // Boundary pixel centers span x=3..8 and y=2..7 inclusive.
            assert!((rect.width - 5.0).abs() < 1e-6, "{}", rect.width);
            assert!((rect.height - 5.0).abs() < 1e-6, "{}", rect.height);
        }
    }

    #[test]
    fn perspective_crop_extracts_axis_aligned_region() {
        let mut source = image::RgbaImage::from_pixel(100, 50, image::Rgba([0, 0, 0, 255]));
        for y in 10..30 {
            for x in 20..60 {
                source.put_pixel(x, y, image::Rgba([200, 100, 50, 255]));
            }
        }
        let quad = [
            Point::new(20.0, 10.0),
            Point::new(60.0, 10.0),
            Point::new(60.0, 30.0),
            Point::new(20.0, 30.0),
        ];
        let crop = rotate_crop_image(&source, &quad).unwrap();
        assert_eq!(crop.dimensions(), (40, 20));
        assert_eq!(crop.get_pixel(0, 0).0, [200, 100, 50, 255]);
        assert_eq!(crop.get_pixel(39, 19).0, [200, 100, 50, 255]);
    }

    #[test]
    fn calculate_box_filters_low_confidence_and_merges_same_row() {
        let make_line = |text: &str, mean: f64, x0: f64, y0: f64, x1: f64, y1: f64| RawLine {
            text: text.to_string(),
            mean,
            corners: [
                Point::new(x0, y0),
                Point::new(x1, y0),
                Point::new(x1, y1),
                Point::new(x0, y1),
            ],
        };
        // Input is in reverse crop order; grouped by midline and sorted left→right.
        let lines = vec![
            make_line("world", 0.9, 120.0, 100.0, 180.0, 120.0),
            make_line("low", 0.49, 200.0, 100.0, 260.0, 120.0),
            make_line("hello", 0.8, 20.0, 101.0, 100.0, 121.0),
        ];
        let merged = calculate_box(lines);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].text, "hello world");
        assert!((merged[0].mean - 0.85).abs() < 1e-9);
        assert_eq!(merged[0].bbox.x0, 20.0);
        assert_eq!(merged[0].bbox.y0, 100.0);
        assert_eq!(merged[0].bbox.x1, 180.0);
        assert_eq!(merged[0].bbox.y1, 121.0);
    }

    #[test]
    fn factory_create_is_lazy_and_missing_model_files_fail_with_load_error() {
        let temp = tempfile::tempdir().unwrap();
        let models = SubtitleOcrModels {
            detection_path: temp.path().join("missing-det.onnx"),
            recognition_path: temp.path().join("missing-rec.onnx"),
            dictionary_path: temp.path().join("missing-keys.txt"),
        };
        let factory = NativeOcrFactory::new(NativeOcrConfig::new(
            models,
            temp.path().join("missing.dll"),
        ));
        let engine = factory.create().expect("lazy create succeeds");
        assert!(matches!(engine.source(), OcrSource::Guten));
        // Loading inside recognize must surface TRANSCRIPTION_OCR_LOAD_FAILED
        // without panicking or touching the global ort environment.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let frame = temp.path().join("frame.jpg");
        std::fs::write(&frame, b"not-a-jpeg").unwrap();
        let error = runtime
            .block_on(engine.recognize(&frame, 960, 216))
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
        engine.release();
    }

    #[test]
    fn calculate_box_splits_rows_outside_half_average_height() {
        let make_line = |text: &str, x0: f64, y0: f64, x1: f64, y1: f64| RawLine {
            text: text.to_string(),
            mean: 0.9,
            corners: [
                Point::new(x0, y0),
                Point::new(x1, y0),
                Point::new(x1, y1),
                Point::new(x0, y1),
            ],
        };
        let lines = vec![
            make_line("second", 10.0, 200.0, 100.0, 220.0),
            make_line("first", 10.0, 100.0, 100.0, 120.0),
        ];
        let merged = calculate_box(lines);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].text, "first");
        assert_eq!(merged[1].text, "second");
    }
}
