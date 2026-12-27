//! Pictures of characters, drawn with the fonts every Windows has. The game's
//! own font is different, but close enough for telling where a known character is.
use std::collections::HashMap;
use std::rc::Rc;

const EM: usize = 96;
#[cfg(target_os = "windows")]
const FACES: [&str; 2] = ["Yu Gothic", "MS Gothic"];

#[derive(Default)]
pub struct Glyphs {
    /// Ink of the character in its em square, averaged over the fonts.
    drawn: HashMap<char, Rc<Vec<f32>>>,
    templates: HashMap<(char, usize, bool), Rc<Vec<f32>>>,
}

impl Glyphs {
    /// Zero-mean, unit-length template of `cell` x `cell` pixels.
    /// `lined` ones are for pictures of strokes (see `Gray::strokes`).
    pub fn template(&mut self, ch: char, cell: usize, lined: bool) -> Rc<Vec<f32>> {
        if let Some(found) = self.templates.get(&(ch, cell, lined)) {
            return found.clone();
        }
        let ink = self.drawn.entry(ch).or_insert_with(|| Rc::new(draw(ch))).clone();
        let em = crate::picture::Gray { width: EM, height: EM, data: ink.to_vec() };
        let em = if lined { em.strokes(crate::stroke_reach(EM as f32)) } else { em };
        let mut data = em.sample(0.0, 0.0, EM as f32 / cell as f32, cell, cell).data;
        let mean = data.iter().sum::<f32>() / data.len() as f32;
        data.iter_mut().for_each(|value| *value -= mean);
        let length = data.iter().map(|value| value * value).sum::<f32>().sqrt().max(1e-3);
        data.iter_mut().for_each(|value| *value /= length);
        let template = Rc::new(data);
        self.templates.insert((ch, cell, lined), template.clone());
        template
    }
}

#[cfg(target_os = "windows")]
fn draw(ch: char) -> Vec<f32> {
    let mut ink = vec![0f32; EM * EM];
    for face in FACES {
        let picture = render(&ch.to_string(), face, EM, EM, EM, 0, 0);
        for (sum, value) in ink.iter_mut().zip(picture) {
            *sum += value / FACES.len() as f32;
        }
    }
    ink
}

#[cfg(not(target_os = "windows"))]
fn draw(_ch: char) -> Vec<f32> {
    vec![0f32; EM * EM]
}

/// White text on black, `size` px per em; the em square starts at (`x`, `y`).
#[cfg(target_os = "windows")]
pub fn render(text: &str, face: &str, size: usize, width: usize, height: usize, x: i32, y: i32) -> Vec<f32> {
    use winapi::um::wingdi::*;
    let face: Vec<u16> = face.encode_utf16().chain([0]).collect();
    let text: Vec<u16> = text.encode_utf16().collect();
    let mut out = vec![0f32; width * height];
    unsafe {
        let dc = CreateCompatibleDC(std::ptr::null_mut());
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = width as i32;
        info.bmiHeader.biHeight = -(height as i32);
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        if !dc.is_null() && !bitmap.is_null() && !bits.is_null() {
            let old_bitmap = SelectObject(dc, bitmap as _);
            let font = CreateFontW(
                -(size as i32), 0, 0, 0, FW_MEDIUM, 0, 0, 0, SHIFTJIS_CHARSET, OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, DEFAULT_PITCH, face.as_ptr(),
            );
            let old_font = SelectObject(dc, font as _);
            SetTextColor(dc, RGB(255, 255, 255));
            SetBkMode(dc, TRANSPARENT as i32);
            SetTextAlign(dc, TA_BASELINE);
            // The baseline of Japanese fonts is 88% down the em square.
            TextOutW(dc, x, y + (size as f32 * 0.88).round() as i32, text.as_ptr(), text.len() as i32);
            GdiFlush();
            let pixels = std::slice::from_raw_parts(bits as *const u8, width * height * 4);
            for (value, pixel) in out.iter_mut().zip(pixels.chunks_exact(4)) {
                *value = pixel[1] as f32;
            }
            SelectObject(dc, old_font);
            SelectObject(dc, old_bitmap);
            DeleteObject(font as _);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap as _);
        }
        DeleteDC(dc);
    }
    out
}
