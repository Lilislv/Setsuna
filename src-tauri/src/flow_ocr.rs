//! Extra Screen/Region OCR backend for Invisible Flow.
//!
//! Supports two local engines with automatic selection:
//! 1. **Mokuro / Manga-OCR (GPU/CPU)** — reuses Setsuna's already-installed
//!    Python `mokuro` (`comic-text-detector`) + `manga-ocr` runtime directly,
//!    recognizing both horizontal and vertical Japanese text with no Windows
//!    language pack required. Starts offline from local HF cache when present,
//!    skips hooked text rectangles *before* OCR, and runs batched GPU decoding.
//! 2. **Native Windows OCR (`Windows.Media.Ocr`)** — built-in WinRT OCR on
//!    Windows 10/11 (~50–100 ms per screen when the `ja-JP` OCR pack is installed).

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OcrEnginePref {
    #[default]
    Auto,
    Mokuro,
    Windows,
}

#[derive(Clone, Default, PartialEq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrOverlayLine {
    pub text: String,
    /// [char_index, x, y, width, height] in game client window px.
    pub chars: Vec<[f32; 5]>,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowOcrStatus {
    pub available: bool,
    pub has_japanese: bool,
    pub has_mokuro: bool,
    pub has_windows_japanese: bool,
    pub languages: Vec<String>,
    pub active_language: String,
    pub active_engine: String,
    pub mokuro_device: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct RawOcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Computes a fast 32x18 downsampled luminance fingerprint of a BGRA frame so
/// continuous OCR stays near 0% CPU while the game screen is static.
pub fn frame_fingerprint(width: usize, height: usize, bgra: &[u8]) -> Vec<u8> {
    const GW: usize = 32;
    const GH: usize = 18;
    let mut out = vec![0u8; GW * GH];
    if width == 0 || height == 0 || bgra.len() < width * height * 4 {
        return out;
    }
    for gy in 0..GH {
        let y = (gy * height + height / 2) / GH;
        let row_offset = y.min(height - 1) * width * 4;
        for gx in 0..GW {
            let x = (gx * width + width / 2) / GW;
            let idx = row_offset + x.min(width - 1) * 4;
            let b = bgra[idx] as u32;
            let g = bgra[idx + 1] as u32;
            let r = bgra[idx + 2] as u32;
            out[gy * GW + gx] = ((r * 77 + g * 150 + b * 29) >> 8) as u8;
        }
    }
    out
}

/// Returns true when two frame fingerprints differ meaningfully enough to re-run OCR.
pub fn frame_changed(prev: &[u8], next: &[u8]) -> bool {
    if prev.len() != next.len() || prev.is_empty() {
        return true;
    }
    let mut sum_diff: u32 = 0;
    let mut big_cells: usize = 0;
    for (&a, &b) in prev.iter().zip(next.iter()) {
        let diff = a.abs_diff(b);
        sum_diff += diff as u32;
        if diff >= 14 {
            big_cells += 1;
        }
    }
    let mean_diff = sum_diff as f32 / prev.len() as f32;
    mean_diff >= 2.2 || big_cells >= 6
}

fn char_width_weight(ch: char) -> f32 {
    if ch.is_ascii() {
        0.58
    } else {
        1.0
    }
}

fn is_ascii_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '\'' | '-' | '/')
}

/// Converts fullwidth ASCII characters (`Ａ`..`ｚ`, `０`..`９`, `／`, etc.) to normal
/// ASCII while preserving all Japanese kanji, kana, and Japanese punctuation.
pub(crate) fn normalize_ocr_text(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if (0xFF01..=0xFF5E).contains(&code) {
                char::from_u32(code - 0xFEE0).unwrap_or(ch)
            } else if ch == '\u{3000}' {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

/// Splits a recognized line (horizontal or vertical) into per-character hitboxes.
pub(crate) fn build_line_from_box(
    raw_text: &str,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    vertical: bool,
) -> Option<OcrOverlayLine> {
    let text = normalize_ocr_text(raw_text);
    if text.is_empty() || width < 4.0 || height < 4.0 {
        return None;
    }
    let line_chars: Vec<char> = text.chars().collect();
    if line_chars.is_empty() {
        return None;
    }
    let mut chars = Vec::with_capacity(line_chars.len());
    if vertical {
        let step = height / line_chars.len() as f32;
        for (idx, ch) in line_chars.into_iter().enumerate() {
            if !ch.is_whitespace() {
                chars.push([idx as f32, x, y + idx as f32 * step, width.max(4.0), step.max(4.0)]);
            }
        }
    } else {
        let total_weight: f32 = line_chars.iter().map(|&c| char_width_weight(c)).sum::<f32>().max(0.01);
        let mut cursor_x = x;
        for (idx, ch) in line_chars.into_iter().enumerate() {
            let cw = (char_width_weight(ch) / total_weight) * width;
            if !ch.is_whitespace() {
                chars.push([idx as f32, cursor_x, y, cw.max(2.0), height.max(4.0)]);
            }
            cursor_x += cw;
        }
    }
    (!chars.is_empty()).then_some(OcrOverlayLine { text, chars })
}

/// Builds clean lookup-ready `OcrOverlayLine` entries from raw words of a single
/// Windows OCR line:
/// - Strips inter-character spaces that Windows Japanese OCR inserts between
///   kanji/kana words so dictionary `scan_cursor` matches multi-character compounds.
/// - Splits distant visual columns (gap > 2.2 * line height) into separate lines.
/// - Splits multi-character word boxes proportionally into per-character hitboxes.
pub(crate) fn build_lines_from_words(
    words: &[RawOcrWord],
    offset_x: f32,
    offset_y: f32,
    coord_scale: f32,
) -> Vec<OcrOverlayLine> {
    if words.is_empty() {
        return Vec::new();
    }

    let mut groups: Vec<Vec<&RawOcrWord>> = Vec::new();
    for word in words {
        let trimmed = word.text.trim();
        if trimmed.is_empty() || word.width <= 0.5 || word.height <= 0.5 {
            continue;
        }
        let split = match groups.last().and_then(|g| g.last()) {
            Some(prev) => {
                let prev_right = prev.x + prev.width;
                let gap = word.x - prev_right;
                let ref_h = prev.height.max(word.height).max(8.0);
                gap > ref_h * 2.2 || (word.y - prev.y).abs() > ref_h * 1.4
            }
            None => true,
        };
        if split {
            groups.push(vec![word]);
        } else if let Some(last_group) = groups.last_mut() {
            last_group.push(word);
        }
    }

    let mut result = Vec::with_capacity(groups.len());
    for group in groups {
        let mut text = String::new();
        let mut chars: Vec<[f32; 5]> = Vec::new();
        let mut char_index: usize = 0;
        let mut prev_word: Option<&RawOcrWord> = None;

        for word in group {
            let trimmed = word.text.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(prev) = prev_word {
                let prev_char = text.chars().last();
                let next_char = trimmed.chars().next();
                let gap = word.x - (prev.x + prev.width);
                let ref_h = prev.height.max(word.height).max(8.0);
                let both_ascii = prev_char.is_some_and(is_ascii_word_char)
                    && next_char.is_some_and(is_ascii_word_char);
                let wide_gap = gap > ref_h * 0.78;
                if both_ascii || wide_gap {
                    text.push(' ');
                    char_index += 1;
                }
            }

            let word_chars: Vec<char> = trimmed.chars().collect();
            let total_weight: f32 = word_chars.iter().map(|&c| char_width_weight(c)).sum::<f32>().max(0.01);
            let mut cursor_x = word.x;
            let wy = offset_y + word.y * coord_scale;
            let wh = (word.height * coord_scale).max(4.0);

            for ch in word_chars {
                let share = (char_width_weight(ch) / total_weight) * word.width;
                let cx = offset_x + cursor_x * coord_scale;
                let cw = (share * coord_scale).max(2.0);
                text.push(ch);
                if !ch.is_whitespace() {
                    chars.push([char_index as f32, cx, wy, cw, wh]);
                }
                char_index += 1;
                cursor_x += share;
            }
            prev_word = Some(word);
        }

        if !chars.is_empty() {
            result.push(OcrOverlayLine { text, chars });
        }
    }
    result
}

/// Drops OCR lines that substantially overlap already-placed hooked text rows
/// so hooked text always wins and is never double-highlighted.
pub fn filter_overlapping_lines(
    ocr_lines: Vec<OcrOverlayLine>,
    hooked_rows: &[[i32; 4]],
) -> Vec<OcrOverlayLine> {
    if hooked_rows.is_empty() {
        return ocr_lines;
    }
    ocr_lines
        .into_iter()
        .filter(|line| {
            let Some((l, t, r, b)) = line_bounds(&line.chars) else {
                return false;
            };
            let area = ((r - l) * (b - t)).max(1.0);
            let mut overlap = 0.0f32;
            for &[hl, ht, hr, hb] in hooked_rows {
                let ix0 = l.max(hl as f32);
                let iy0 = t.max(ht as f32);
                let ix1 = r.min(hr as f32);
                let iy1 = b.min(hb as f32);
                if ix1 > ix0 && iy1 > iy0 {
                    overlap += (ix1 - ix0) * (iy1 - iy0);
                }
            }
            (overlap / area) < 0.30
        })
        .collect()
}

fn line_bounds(chars: &[[f32; 5]]) -> Option<(f32, f32, f32, f32)> {
    let first = chars.first()?;
    let mut l = first[1];
    let mut t = first[2];
    let mut r = first[1] + first[3];
    let mut b = first[2] + first[4];
    for c in chars.iter().skip(1) {
        l = l.min(c[1]);
        t = t.min(c[2]);
        r = r.max(c[1] + c[3]);
        b = b.max(c[2] + c[4]);
    }
    Some((l, t, r, b))
}

#[cfg(target_os = "windows")]
mod mokuro_ocr {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::path::PathBuf;
    use std::process::{Child, ChildStdin, ChildStdout, Stdio};

    const MOKURO_FLOW_WORKER: &str = r#"
import sys, json, os
os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
try:
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

import numpy as np
import cv2
import torch
from PIL import Image
from mokuro import MangaPageOcr
from manga_ocr.ocr import post_process

device = 'cuda' if torch.cuda.is_available() else 'cpu'
try:
    mpocr = MangaPageOcr(force_cpu=(device == 'cpu'))
except Exception:
    os.environ.pop('HF_HUB_OFFLINE', None)
    os.environ.pop('TRANSFORMERS_OFFLINE', None)
    mpocr = MangaPageOcr(force_cpu=(device == 'cpu'))

print(json.dumps({'ready': True, 'device': device}), flush=True)

def overlaps_hooked(x0, y0, x1, y1, hooked):
    if not hooked:
        return False
    area = max(1.0, (x1 - x0) * (y1 - y0))
    ov = 0.0
    for hl, ht, hr, hb in hooked:
        ix0 = max(x0, hl)
        iy0 = max(y0, ht)
        ix1 = min(x1, hr)
        iy1 = min(y1, hb)
        if ix1 > ix0 and iy1 > iy0:
            ov += (ix1 - ix0) * (iy1 - iy0)
    return (ov / area) >= 0.30

mocr = mpocr.mocr
proc = getattr(mocr, 'processor', None) or getattr(mocr, 'feature_extractor', None)

while True:
    raw_line = sys.stdin.readline()
    if not raw_line:
        break
    raw_line = raw_line.strip()
    if not raw_line:
        continue
    try:
        req = json.loads(raw_line)
        if req.get('cmd') == 'quit':
            break
        path = req['path']
        w = int(req['width'])
        h = int(req['height'])
        ox = float(req.get('offsetX', 0.0))
        oy = float(req.get('offsetY', 0.0))
        hooked = req.get('hooked') or []
        buf = np.fromfile(path, dtype=np.uint8)
        if buf.size < w * h * 4:
            print(json.dumps({'ok': True, 'lines': []}), flush=True)
            continue
        bgra = buf[:w * h * 4].reshape((h, w, 4))
        img = bgra[:, :, :3].copy()
        mask, mask_refined, blk_list = mpocr.text_detector(img, refine_mode=1, keep_undetected_mask=True)

        line_meta = []
        pil_crops = []
        for blk in blk_list:
            vert = bool(blk.vertical)
            max_ratio = mpocr.max_ratio_vert if vert else mpocr.max_ratio_hor
            for line_idx, line in enumerate(blk.lines_array()):
                xs = line[:, 0]
                ys = line[:, 1]
                x0 = float(xs.min()) + ox
                y0 = float(ys.min()) + oy
                x1 = float(xs.max()) + ox
                y1 = float(ys.max()) + oy
                lw = x1 - x0
                lh = y1 - y0
                if lw < 10.0 or lh < 10.0:
                    continue
                if overlaps_hooked(x0, y0, x1, y1, hooked):
                    continue
                crops, _ = mpocr.split_into_chunks(
                    img, mask_refined, blk, line_idx,
                    textheight=mpocr.text_height,
                    max_ratio=max_ratio,
                    anchor_window=mpocr.anchor_window,
                )
                start_i = len(pil_crops)
                for crop in crops:
                    if crop.size == 0:
                        continue
                    if vert:
                        crop = cv2.rotate(crop, cv2.ROTATE_90_CLOCKWISE)
                    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
                    rgb = cv2.cvtColor(gray, cv2.COLOR_GRAY2RGB)
                    pil_crops.append(Image.fromarray(rgb))
                if len(pil_crops) > start_i:
                    line_meta.append((x0, y0, lw, lh, vert, start_i, len(pil_crops)))

        decoded_texts = []
        if pil_crops:
            if proc is not None and hasattr(mocr, 'model') and hasattr(mocr, 'tokenizer'):
                # Batched GPU inference (much faster than sequential 1-by-1 calls).
                chunk_size = 24
                for ci in range(0, len(pil_crops), chunk_size):
                    batch = pil_crops[ci:ci + chunk_size]
                    pv = proc(batch, return_tensors='pt').pixel_values.to(mocr.model.device)
                    with torch.inference_mode():
                        ids = mocr.model.generate(pv, max_length=64)
                    part = mocr.tokenizer.batch_decode(ids, skip_special_tokens=True)
                    decoded_texts.extend(post_process(t) for t in part)
            else:
                decoded_texts = [mocr(img_crop) for img_crop in pil_crops]

        out_lines = []
        for x0, y0, lw, lh, vert, s_idx, e_idx in line_meta:
            text = ''.join(decoded_texts[s_idx:e_idx]).strip()
            if text:
                out_lines.append({
                    'text': text,
                    'x': x0, 'y': y0, 'w': lw, 'h': lh,
                    'vertical': vert,
                })
        print(json.dumps({'ok': True, 'lines': out_lines}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), flush=True)
"#;

    /// Caches the resolved direct `python.exe` path (never `py.exe` wrapper, so
    /// terminating the child cleanly frees GPU memory without orphaning python.exe).
    static CACHED_PYTHON_EXE: OnceLock<Mutex<Option<Option<String>>>> = OnceLock::new();
    static CACHED_DEVICE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

    pub fn detect_python_exe(force_refresh: bool) -> Option<String> {
        let lock = CACHED_PYTHON_EXE.get_or_init(|| Mutex::new(None));
        if !force_refresh {
            if let Ok(guard) = lock.lock() {
                if let Some(cached) = guard.as_ref() {
                    return cached.clone();
                }
            }
        }
        const PROBE: &str = "import sys, mokuro, manga_ocr; print(sys.executable)";
        let mut found = None;
        for (prog, prefix) in crate::mokuro_setup::python_candidates() {
            let mut cmd = crate::mokuro_setup::quiet_command(&prog);
            cmd.args(&prefix).arg("-c").arg(PROBE);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let exe = String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .last()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if !exe.is_empty() && std::path::Path::new(&exe).is_file() {
                        found = Some(exe);
                        break;
                    }
                }
            }
        }
        if let Ok(mut guard) = lock.lock() {
            *guard = Some(found.clone());
        }
        found
    }

    pub fn last_device() -> Option<String> {
        CACHED_DEVICE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    #[derive(Deserialize)]
    struct WorkerLine {
        text: String,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        vertical: bool,
    }

    #[derive(Deserialize)]
    struct WorkerResp {
        ok: bool,
        #[serde(default)]
        lines: Vec<WorkerLine>,
        #[serde(default)]
        error: String,
    }

    pub struct MokuroOcrWorker {
        child: Child,
        stdin: ChildStdin,
        stdout: BufReader<ChildStdout>,
        frame_path: PathBuf,
    }

    impl MokuroOcrWorker {
        pub fn start() -> Result<Self, String> {
            let exe = detect_python_exe(false)
                .or_else(|| detect_python_exe(true))
                .ok_or_else(|| "no_mokuro".to_string())?;
            let mut cmd = crate::mokuro_setup::quiet_command(&exe);
            cmd.arg("-u")
                .arg("-c")
                .arg(MOKURO_FLOW_WORKER)
                .env("PYTHONUNBUFFERED", "1")
                .env("PYTHONIOENCODING", "utf-8")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Failed to start Mokuro Flow OCR worker: {e}"))?;
            let stdin = child.stdin.take().ok_or("Missing Mokuro worker stdin")?;
            let stdout_pipe = child.stdout.take().ok_or("Missing Mokuro worker stdout")?;
            let mut stdout = BufReader::new(stdout_pipe);

            // Wait for the JSON `{"ready": true, "device": ...}` handshake line.
            let mut ready_line = String::new();
            loop {
                ready_line.clear();
                let n = stdout
                    .read_line(&mut ready_line)
                    .map_err(|e| format!("Mokuro OCR startup read failed: {e}"))?;
                if n == 0 {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("Mokuro OCR worker exited during startup".into());
                }
                let trimmed = ready_line.trim();
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    if val.get("ready").and_then(|v| v.as_bool()) == Some(true) {
                        if let Some(dev) = val.get("device").and_then(|v| v.as_str()) {
                            if let Ok(mut guard) = CACHED_DEVICE.get_or_init(|| Mutex::new(None)).lock() {
                                *guard = Some(dev.to_string());
                            }
                        }
                        break;
                    }
                }
            }

            let frame_path = std::env::temp_dir()
                .join(format!("setsuna-flow-ocr-{}.bgra", std::process::id()));
            Ok(Self {
                child,
                stdin,
                stdout,
                frame_path,
            })
        }

        pub fn recognize_bgra(
            &mut self,
            width: usize,
            height: usize,
            bgra: &[u8],
            offset_x: f32,
            offset_y: f32,
            hooked_rows: &[[i32; 4]],
        ) -> Result<Vec<OcrOverlayLine>, String> {
            std::fs::write(&self.frame_path, bgra)
                .map_err(|e| format!("Failed to stage OCR frame: {e}"))?;
            let req = serde_json::json!({
                "path": self.frame_path.to_string_lossy(),
                "width": width,
                "height": height,
                "offsetX": offset_x,
                "offsetY": offset_y,
                "hooked": hooked_rows,
            });
            writeln!(self.stdin, "{req}")
                .and_then(|_| self.stdin.flush())
                .map_err(|e| format!("Mokuro OCR write failed: {e}"))?;

            let mut resp_line = String::new();
            loop {
                resp_line.clear();
                let n = self
                    .stdout
                    .read_line(&mut resp_line)
                    .map_err(|e| format!("Mokuro OCR read failed: {e}"))?;
                if n == 0 {
                    return Err("Mokuro OCR worker terminated".into());
                }
                let trimmed = resp_line.trim();
                if trimmed.starts_with('{') {
                    let parsed: WorkerResp = serde_json::from_str(trimmed)
                        .map_err(|e| format!("Invalid Mokuro OCR JSON: {e}"))?;
                    if !parsed.ok {
                        return Err(if parsed.error.is_empty() {
                            "Mokuro OCR error".into()
                        } else {
                            parsed.error
                        });
                    }
                    let lines = parsed
                        .lines
                        .into_iter()
                        .filter_map(|item| {
                            build_line_from_box(&item.text, item.x, item.y, item.w, item.h, item.vertical)
                        })
                        .collect();
                    return Ok(lines);
                }
            }
        }
    }

    impl Drop for MokuroOcrWorker {
        fn drop(&mut self) {
            let _ = writeln!(self.stdin, "{{\"cmd\":\"quit\"}}");
            let _ = self.stdin.flush();
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::remove_file(&self.frame_path);
        }
    }
}

#[cfg(target_os = "windows")]
mod win_ocr {
    use super::*;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    fn ensure_com() {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
    }

    pub fn available_languages() -> Vec<String> {
        ensure_com();
        let Ok(list) = OcrEngine::AvailableRecognizerLanguages() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let count = list.Size().unwrap_or(0);
        for i in 0..count {
            if let Ok(lang) = list.GetAt(i) {
                if let Ok(tag) = lang.LanguageTag() {
                    out.push(tag.to_string());
                }
            }
        }
        out
    }

    fn pick_japanese_tag(languages: &[String]) -> Option<String> {
        languages
            .iter()
            .find(|tag| {
                let lower = tag.to_ascii_lowercase();
                lower == "ja" || lower.starts_with("ja-")
            })
            .cloned()
    }

    pub fn status() -> FlowOcrStatus {
        let languages = available_languages();
        let jp = pick_japanese_tag(&languages);
        let has_win_jp = jp.is_some();
        let has_mokuro = mokuro_ocr::detect_python_exe(false).is_some();
        let active_engine = if has_mokuro {
            "mokuro"
        } else if !languages.is_empty() {
            "windows"
        } else {
            "none"
        };
        let active_language = if has_mokuro {
            "ja".into()
        } else {
            jp.clone()
                .or_else(|| languages.first().cloned())
                .unwrap_or_default()
        };
        FlowOcrStatus {
            available: has_mokuro || !languages.is_empty(),
            has_japanese: has_mokuro || has_win_jp,
            has_mokuro,
            has_windows_japanese: has_win_jp,
            languages,
            active_language,
            active_engine: active_engine.into(),
            mokuro_device: mokuro_ocr::last_device(),
        }
    }

    /// Downscales a BGRA buffer cleanly when it exceeds `OcrEngine::MaxImageDimension` (e.g. 4K).
    fn fit_to_max_dim(
        width: usize,
        height: usize,
        bgra: &[u8],
        max_dim: usize,
    ) -> (usize, usize, Vec<u8>, f32) {
        if width <= max_dim && height <= max_dim {
            return (width, height, bgra.to_vec(), 1.0);
        }
        let scale = (max_dim as f32 / width.max(height) as f32).min(1.0);
        let nw = ((width as f32 * scale).round() as usize).max(1);
        let nh = ((height as f32 * scale).round() as usize).max(1);
        let mut out = vec![0u8; nw * nh * 4];
        for ny in 0..nh {
            let sy = ((ny as f32 / scale) as usize).min(height - 1);
            for nx in 0..nw {
                let sx = ((nx as f32 / scale) as usize).min(width - 1);
                let src = (sy * width + sx) * 4;
                let dst = (ny * nw + nx) * 4;
                out[dst..dst + 4].copy_from_slice(&bgra[src..src + 4]);
            }
        }
        (nw, nh, out, width as f32 / nw as f32)
    }

    pub struct NativeOcrSession {
        engine: Option<OcrEngine>,
        has_japanese: bool,
        active_language: String,
    }

    impl NativeOcrSession {
        pub fn new() -> Self {
            ensure_com();
            let mut session = Self {
                engine: None,
                has_japanese: false,
                active_language: String::new(),
            };
            session.reload();
            session
        }

        pub fn reload(&mut self) {
            ensure_com();
            let languages = available_languages();
            if let Some(jp_tag) = pick_japanese_tag(&languages) {
                if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(&jp_tag)) {
                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                        self.engine = Some(engine);
                        self.has_japanese = true;
                        self.active_language = jp_tag;
                        return;
                    }
                }
            }
            if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
                let lang_tag = engine
                    .RecognizerLanguage()
                    .ok()
                    .and_then(|l| l.LanguageTag().ok())
                    .map(|t| t.to_string())
                    .unwrap_or_default();
                let is_jp = {
                    let lower = lang_tag.to_ascii_lowercase();
                    lower == "ja" || lower.starts_with("ja-")
                };
                self.engine = Some(engine);
                self.has_japanese = is_jp;
                self.active_language = lang_tag;
                return;
            }
            if let Some(first_tag) = languages.first() {
                if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(first_tag)) {
                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                        self.engine = Some(engine);
                        self.has_japanese = false;
                        self.active_language = first_tag.clone();
                        return;
                    }
                }
            }
            self.engine = None;
            self.has_japanese = false;
            self.active_language.clear();
        }

        pub fn has_japanese(&self) -> bool {
            self.has_japanese
        }

        pub fn recognize_bgra(
            &mut self,
            width: usize,
            height: usize,
            bgra: &[u8],
            offset_x: f32,
            offset_y: f32,
        ) -> Result<Vec<OcrOverlayLine>, String> {
            if self.engine.is_none() {
                self.reload();
            }
            let Some(engine) = &self.engine else {
                return Err("no_ocr_engine".into());
            };
            if width < 8 || height < 8 || bgra.len() < width * height * 4 {
                return Ok(Vec::new());
            }

            let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600).max(256) as usize;
            let (fit_w, fit_h, fitted, coord_scale) = fit_to_max_dim(width, height, bgra, max_dim);

            let writer = DataWriter::new().map_err(|e| format!("OCR DataWriter failed: {e}"))?;
            writer
                .WriteBytes(&fitted)
                .map_err(|e| format!("OCR WriteBytes failed: {e}"))?;
            let buffer = writer
                .DetachBuffer()
                .map_err(|e| format!("OCR DetachBuffer failed: {e}"))?;

            let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
                &buffer,
                BitmapPixelFormat::Bgra8,
                fit_w as i32,
                fit_h as i32,
            )
            .map_err(|e| format!("OCR SoftwareBitmap failed: {e}"))?;

            let async_op = engine
                .RecognizeAsync(&bitmap)
                .map_err(|e| format!("OCR RecognizeAsync failed: {e}"))?;
            let ocr_result = async_op
                .get()
                .map_err(|e| format!("OCR recognition failed: {e}"))?;
            let _ = bitmap.Close();

            let lines_vec = ocr_result
                .Lines()
                .map_err(|e| format!("OCR Lines failed: {e}"))?;
            let line_count = lines_vec.Size().unwrap_or(0);
            let mut out = Vec::new();
            for li in 0..line_count {
                let Ok(line) = lines_vec.GetAt(li) else { continue };
                let Ok(words_vec) = line.Words() else { continue };
                let word_count = words_vec.Size().unwrap_or(0);
                let mut raw_words = Vec::with_capacity(word_count as usize);
                for wi in 0..word_count {
                    let Ok(word) = words_vec.GetAt(wi) else { continue };
                    let Ok(text) = word.Text() else { continue };
                    let Ok(rect) = word.BoundingRect() else { continue };
                    raw_words.push(RawOcrWord {
                        text: text.to_string(),
                        x: rect.X,
                        y: rect.Y,
                        width: rect.Width,
                        height: rect.Height,
                    });
                }
                out.extend(build_lines_from_words(&raw_words, offset_x, offset_y, coord_scale));
            }
            Ok(out)
        }
    }

    /// Unified OCR session running on `flow_overlay`'s dedicated background thread.
    pub struct FlowOcrSession {
        win: Option<NativeOcrSession>,
        mokuro: Option<mokuro_ocr::MokuroOcrWorker>,
        mokuro_failed: bool,
    }

    impl FlowOcrSession {
        pub fn new() -> Self {
            Self {
                win: None,
                mokuro: None,
                mokuro_failed: false,
            }
        }

        pub fn shutdown_mokuro(&mut self) {
            self.mokuro = None;
        }

        pub fn reload(&mut self) {
            self.mokuro_failed = false;
            let _ = mokuro_ocr::detect_python_exe(true);
            if let Some(win) = &mut self.win {
                win.reload();
            }
        }

        fn want_mokuro(&self, pref: OcrEnginePref) -> bool {
            match pref {
                OcrEnginePref::Mokuro => true,
                OcrEnginePref::Windows => false,
                OcrEnginePref::Auto => !self.mokuro_failed && mokuro_ocr::detect_python_exe(false).is_some(),
            }
        }

        /// Pre-warms Mokuro in VRAM right when the user enables Extra OCR
        /// (even while the HUD is still open), so the first Hold/Toggle/Always
        /// scan runs immediately with no cold-start delay.
        pub fn warmup(&mut self, pref: OcrEnginePref) -> Result<(), String> {
            if self.want_mokuro(pref) {
                if self.mokuro.is_none() {
                    match mokuro_ocr::MokuroOcrWorker::start() {
                        Ok(worker) => self.mokuro = Some(worker),
                        Err(err) => {
                            if pref == OcrEnginePref::Mokuro {
                                return Err(err);
                            }
                            self.mokuro_failed = true;
                        }
                    }
                }
            } else if self.mokuro.is_some() {
                self.mokuro = None;
            }
            Ok(())
        }

        pub fn recognize_bgra(
            &mut self,
            pref: OcrEnginePref,
            width: usize,
            height: usize,
            bgra: &[u8],
            offset_x: f32,
            offset_y: f32,
            hooked_rows: &[[i32; 4]],
        ) -> (bool, Result<Vec<OcrOverlayLine>, String>) {
            if self.want_mokuro(pref) {
                if self.mokuro.is_none() {
                    match mokuro_ocr::MokuroOcrWorker::start() {
                        Ok(worker) => self.mokuro = Some(worker),
                        Err(err) => {
                            if pref == OcrEnginePref::Mokuro {
                                return (false, Err(err));
                            }
                            self.mokuro_failed = true;
                        }
                    }
                }
                if let Some(worker) = &mut self.mokuro {
                    match worker.recognize_bgra(width, height, bgra, offset_x, offset_y, hooked_rows) {
                        Ok(lines) => return (true, Ok(lines)),
                        Err(err) => {
                            // Drop dead worker; fall back cleanly in Auto mode.
                            self.mokuro = None;
                            if pref == OcrEnginePref::Mokuro {
                                return (false, Err(err));
                            }
                            self.mokuro_failed = true;
                        }
                    }
                }
            } else if self.mokuro.is_some() {
                // Free GPU VRAM if user switched to Windows OCR.
                self.mokuro = None;
            }

            let win = self.win.get_or_insert_with(NativeOcrSession::new);
            let res = win.recognize_bgra(width, height, bgra, offset_x, offset_y);
            (win.has_japanese(), res)
        }
    }

    pub fn open_language_settings(install_elevated: bool) -> Result<(), String> {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::shellapi::ShellExecuteW;
        use winapi::um::winuser::SW_SHOWNORMAL;

        let to_wide = |s: &str| -> Vec<u16> {
            OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
        };

        let (verb, file, params) = if install_elevated {
            (
                "runas",
                "powershell.exe",
                "-NoProfile -NoExit -Command \"Write-Host 'Installing Windows Japanese OCR pack (Language.OCR~~~ja-JP~0.0.1.0)...' -ForegroundColor Cyan; Add-WindowsCapability -Online -Name Language.OCR~~~ja-JP~0.0.1.0; Write-Host ''; Write-Host 'Done! Close this window and click Refresh in Setsuna.' -ForegroundColor Green\"",
            )
        } else {
            ("open", "ms-settings:regionlanguage", "")
        };

        let verb_w = to_wide(verb);
        let file_w = to_wide(file);
        let params_w = to_wide(params);
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb_w.as_ptr(),
                file_w.as_ptr(),
                if params.is_empty() { std::ptr::null() } else { params_w.as_ptr() },
                std::ptr::null(),
                SW_SHOWNORMAL,
            ) as isize
        };
        if res <= 32 {
            return Err(format!("ShellExecuteW failed (code {res})"));
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub use win_ocr::{open_language_settings, status as ocr_status, FlowOcrSession};

#[cfg(not(target_os = "windows"))]
pub fn ocr_status() -> FlowOcrStatus {
    FlowOcrStatus::default()
}

#[cfg(not(target_os = "windows"))]
pub fn open_language_settings(_install_elevated: bool) -> Result<(), String> {
    Err("Windows only".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_japanese_ocr_words_without_spaces_and_splits_columns() {
        let words = vec![
            RawOcrWord { text: "笠".into(), x: 100.0, y: 400.0, width: 28.0, height: 30.0 },
            RawOcrWord { text: "鷺".into(), x: 130.0, y: 400.0, width: 28.0, height: 30.0 },
            RawOcrWord { text: "渡".into(), x: 188.0, y: 400.0, width: 28.0, height: 30.0 },
            RawOcrWord { text: "瀬".into(), x: 218.0, y: 400.0, width: 28.0, height: 30.0 },
            // Distant right column (> 2.2 * 30 = 66px away)
            RawOcrWord { text: "ラボ".into(), x: 900.0, y: 400.0, width: 56.0, height: 30.0 },
            RawOcrWord { text: "に".into(), x: 958.0, y: 400.0, width: 26.0, height: 30.0 },
        ];
        let lines = build_lines_from_words(&words, 10.0, 20.0, 1.0);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "笠鷺 渡瀬");
        assert_eq!(lines[0].chars.len(), 4);
        assert_eq!(lines[0].chars[0][0], 0.0);
        assert_eq!(lines[0].chars[2][0], 3.0); // after space
        assert_eq!(lines[1].text, "ラボに");
        assert_eq!(lines[1].chars.len(), 3);
        // Offset applied cleanly
        assert!((lines[1].chars[0][1] - 910.0).abs() < 0.1);
        assert!((lines[1].chars[0][2] - 420.0).abs() < 0.1);
    }

    #[test]
    fn keeps_spaces_between_ascii_words() {
        let words = vec![
            RawOcrWord { text: "ROUTE".into(), x: 50.0, y: 30.0, width: 100.0, height: 24.0 },
            RawOcrWord { text: "SELECT".into(), x: 160.0, y: 30.0, width: 120.0, height: 24.0 },
        ];
        let lines = build_lines_from_words(&words, 0.0, 0.0, 1.0);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "ROUTE SELECT");
        assert_eq!(lines[0].chars.len(), 11);
    }

    #[test]
    fn builds_horizontal_and_vertical_mokuro_lines_with_fullwidth_ascii_normalized() {
        let h = build_line_from_box("２０３０／０９／１６", 100.0, 200.0, 200.0, 40.0, false).unwrap();
        assert_eq!(h.text, "2030/09/16");
        assert_eq!(h.chars.len(), 10);
        assert!((h.chars[0][1] - 100.0).abs() < 0.1);

        let v = build_line_from_box("笠鷺渡瀬", 300.0, 100.0, 40.0, 160.0, true).unwrap();
        assert_eq!(v.text, "笠鷺渡瀬");
        assert_eq!(v.chars.len(), 4);
        assert!((v.chars[1][2] - 140.0).abs() < 0.1);
        assert!((v.chars[1][4] - 40.0).abs() < 0.1);
    }

    #[test]
    fn filters_ocr_lines_overlapping_hooked_rows() {
        let ocr = vec![
            OcrOverlayLine {
                text: "重複行".into(),
                chars: vec![[0.0, 100.0, 500.0, 30.0, 30.0], [1.0, 130.0, 500.0, 30.0, 30.0]],
            },
            OcrOverlayLine {
                text: "笠鷺渡瀬".into(),
                chars: vec![[0.0, 100.0, 200.0, 30.0, 30.0], [1.0, 130.0, 200.0, 30.0, 30.0]],
            },
        ];
        let hooked = vec![[90, 495, 400, 535]];
        let kept = filter_overlapping_lines(ocr, &hooked);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].text, "笠鷺渡瀬");
    }

    #[test]
    fn frame_change_detector_ignores_identical_frames_and_catches_edits() {
        let mut frame_a = vec![40u8; 64 * 36 * 4];
        let fp_a = frame_fingerprint(64, 36, &frame_a);
        assert!(!frame_changed(&fp_a, &fp_a));
        for px in frame_a.chunks_exact_mut(4).take(400) {
            px[0] = 220;
            px[1] = 220;
            px[2] = 220;
        }
        let fp_b = frame_fingerprint(64, 36, &frame_a);
        assert!(frame_changed(&fp_a, &fp_b));
    }
}
