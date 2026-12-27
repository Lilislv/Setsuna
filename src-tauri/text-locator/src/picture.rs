//! Brightness pictures and template matching on them.

/// A brightness picture, 0..255 per pixel.
#[derive(Clone)]
pub struct Gray {
    pub width: usize,
    pub height: usize,
    pub data: Vec<f32>,
}

/// Source pixels and weights that make up one output pixel.
type Taps = Vec<(usize, Vec<f32>)>;

fn taps(start: f32, step: f32, count: usize, limit: usize) -> Taps {
    let last = limit as i64 - 1;
    (0..count)
        .map(|index| {
            // Average over the covered pixels when shrinking, blend two when enlarging.
            let half = (step / 2.0).max(0.5);
            let center = start + (index as f32 + 0.5) * step;
            let (from, to) = (center - half, center + half);
            let first = from.floor() as i64;
            let mut weights = Vec::new();
            let base = first.clamp(0, last);
            for pixel in first..(to.ceil() as i64) {
                let weight = (to.min(pixel as f32 + 1.0) - from.max(pixel as f32)).max(0.0);
                let slot = (pixel.clamp(0, last) - base) as usize;
                if weights.len() <= slot {
                    weights.resize(slot + 1, 0.0);
                }
                weights[slot] += weight / (to - from);
            }
            (base as usize, weights)
        })
        .collect()
}

impl Gray {
    /// From 32-bit BGRA rows, as Windows bitmaps are stored.
    pub fn from_bgra(width: usize, height: usize, pixels: &[u8]) -> Self {
        let data = pixels
            .chunks_exact(4)
            .take(width * height)
            .map(|p| 0.114 * p[0] as f32 + 0.587 * p[1] as f32 + 0.299 * p[2] as f32)
            .collect();
        Self { width, height, data }
    }

    /// Only what is thinner than `reach` pixels: light strokes above zero, dark
    /// ones below. White letters with a dark outline stay clear on a bright,
    /// busy background, where plain brightness hardly shows them.
    pub fn strokes(&self, reach: usize) -> Gray {
        // Whole steps of brightness are enough here and take a quarter of the memory.
        let bytes: Vec<u8> = self.data.iter().map(|value| (*value + 0.5) as u8).collect();
        let opened = spread(&spread(&bytes, self.width, reach, false), self.width, reach, true);
        let closed = spread(&spread(&bytes, self.width, reach, true), self.width, reach, false);
        let data = self.data.iter().zip(opened.iter().zip(&closed)).map(|(value, (low, high))| 2.0 * value - *low as f32 - *high as f32).collect();
        Gray { width: self.width, height: self.height, data }
    }

    /// The area starting at (`x`, `y`) with one output pixel per `step` source pixels.
    /// Outside the picture the edge is repeated.
    pub fn sample(&self, x: f32, y: f32, step: f32, width: usize, height: usize) -> Gray {
        let columns = taps(x, step, width, self.width);
        let rows = taps(y, step, height, self.height);
        let mut data = vec![0.0; width * height];
        // Neighbouring output rows share source rows when enlarging: keep a few.
        let mut cache: Vec<(usize, Vec<f32>)> = Vec::new();
        for (out, (first, weights)) in data.chunks_exact_mut(width.max(1)).zip(&rows) {
            for (offset, weight) in weights.iter().enumerate() {
                let source = first + offset;
                if !cache.iter().any(|(row, _)| *row == source) {
                    let line = &self.data[source * self.width..(source + 1) * self.width];
                    let shrunk = columns
                        .iter()
                        .map(|(first, weights)| line[*first..].iter().zip(weights).map(|(a, b)| a * b).sum())
                        .collect();
                    if cache.len() >= 4 {
                        cache.remove(0);
                    }
                    cache.push((source, shrunk));
                }
                let line = &cache.iter().find(|(row, _)| *row == source).unwrap().1;
                for (value, sample) in out.iter_mut().zip(line) {
                    *value += sample * weight;
                }
            }
        }
        Gray { width, height, data }
    }
}

/// How well something matches with its top-left corner at each pixel.
pub struct Map {
    pub width: usize,
    pub height: usize,
    pub data: Vec<f32>,
}

/// A picture prepared for matching square `cell` x `cell` templates.
pub struct Field {
    picture: Gray,
    cell: usize,
    /// 1 / (contrast of the cell) at each position.
    scale: Vec<f32>,
    width: usize,
    height: usize,
}

/// Contrast (in brightness steps) below which a cell counts as empty.
const NOISE: f64 = 8.0;

impl Field {
    pub fn new(picture: Gray, cell: usize) -> Option<Self> {
        if picture.width < cell || picture.height < cell {
            return None;
        }
        let stride = picture.width + 1;
        let mut sum = vec![0f64; stride * (picture.height + 1)];
        let mut squares = sum.clone();
        for y in 0..picture.height {
            let (mut a, mut b) = (0f64, 0f64);
            for x in 0..picture.width {
                let value = picture.data[y * picture.width + x] as f64;
                a += value;
                b += value * value;
                sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + a;
                squares[(y + 1) * stride + x + 1] = squares[y * stride + x + 1] + b;
            }
        }
        let (width, height) = (picture.width - cell + 1, picture.height - cell + 1);
        let area = (cell * cell) as f64;
        let mut scale = Vec::with_capacity(width * height);
        for y in 0..height {
            for x in 0..width {
                let block = |t: &[f64]| {
                    t[(y + cell) * stride + x + cell] - t[y * stride + x + cell] - t[(y + cell) * stride + x] + t[y * stride + x]
                };
                let mean = block(&sum);
                let variance = (block(&squares) - mean * mean / area).max(0.0);
                scale.push((variance + area * NOISE * NOISE).sqrt().recip() as f32);
            }
        }
        Some(Self { picture, cell, scale, width, height })
    }

    /// Correlation with a template (zero mean, unit length), -1..1.
    pub fn correlate(&self, template: &[f32]) -> Map {
        self.correlate_rows(template, 0..self.height)
    }

    /// Positions down and across.
    pub fn height(&self) -> usize {
        self.height
    }

    /// Only for some rows of positions, so that the work fits the processor cache.
    pub fn correlate_rows(&self, template: &[f32], rows: std::ops::Range<usize>) -> Map {
        #[cfg(target_arch = "x86_64")]
        if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
            // SAFETY: the processor has just been asked for these instructions.
            return unsafe { self.correlate_fast(template, rows) };
        }
        self.correlate_plain(template, rows)
    }

    /// The same as `correlate_plain`, 32 positions at a time.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2,fma")]
    unsafe fn correlate_fast(&self, template: &[f32], rows: std::ops::Range<usize>) -> Map {
        use std::arch::x86_64::*;
        const LANES: usize = 32;
        let stride = self.picture.width;
        let mut data = vec![0f32; self.width * rows.len()];
        assert!(template.len() == self.cell * self.cell && self.scale.len() == self.width * self.height && rows.end <= self.height);
        assert!(self.picture.data.len() == stride * self.picture.height);
        for (y, out) in rows.clone().zip(data.chunks_exact_mut(self.width)) {
            let scale = &self.scale[y * self.width..][..self.width];
            let mut x = 0;
            while x + LANES <= self.width {
                let mut sums = [_mm256_setzero_ps(); 4];
                for (row, weights) in template.chunks_exact(self.cell).enumerate() {
                    // In bounds: x + LANES + cell - 1 <= picture width, y + row < picture height.
                    let line = self.picture.data.as_ptr().add((y + row) * stride + x);
                    for (column, weight) in weights.iter().enumerate() {
                        let weight = _mm256_set1_ps(*weight);
                        for (lane, sum) in sums.iter_mut().enumerate() {
                            *sum = _mm256_fmadd_ps(_mm256_loadu_ps(line.add(column + lane * 8)), weight, *sum);
                        }
                    }
                }
                for (lane, sum) in sums.iter().enumerate() {
                    let scale = _mm256_loadu_ps(scale.as_ptr().add(x + lane * 8));
                    _mm256_storeu_ps(out.as_mut_ptr().add(x + lane * 8), _mm256_mul_ps(*sum, scale));
                }
                x += LANES;
            }
            for x in x..self.width {
                let mut sum = 0f32;
                for (row, weights) in template.chunks_exact(self.cell).enumerate() {
                    let line = &self.picture.data[(y + row) * stride + x..][..self.cell];
                    sum += line.iter().zip(weights).map(|(a, b)| a * b).sum::<f32>();
                }
                out[x] = sum * scale[x];
            }
        }
        Map { width: self.width, height: rows.len(), data }
    }

    fn correlate_plain(&self, template: &[f32], rows: std::ops::Range<usize>) -> Map {
        let mut data = vec![0f32; self.width * rows.len()];
        for (y, out) in rows.clone().zip(data.chunks_exact_mut(self.width)) {
            for (row, weights) in template.chunks_exact(self.cell).enumerate() {
                let line = &self.picture.data[(y + row) * self.picture.width..][..self.picture.width];
                for (column, weight) in weights.iter().enumerate() {
                    for (value, sample) in out.iter_mut().zip(&line[column..]) {
                        *value += sample * weight;
                    }
                }
            }
            for (value, scale) in out.iter_mut().zip(&self.scale[y * self.width..]) {
                *value *= scale;
            }
        }
        Map { width: self.width, height: rows.len(), data }
    }
}

impl Map {
    /// Flips the sign for dark text and lets every match move by one pixel sideways.
    pub fn loosened(&self, sign: f32) -> Map {
        Map { width: self.width, height: self.height, data: loosen(&self.data, self.width, sign) }
    }

    pub fn get(&self, x: i64, y: i64) -> Option<f32> {
        (x >= 0 && y >= 0 && (x as usize) < self.width && (y as usize) < self.height)
            .then(|| self.data[y as usize * self.width + x as usize])
    }
}

/// Runs the body with AVX2 where the processor has it.
macro_rules! wide {
    ($(#[$doc:meta])* pub fn $name:ident($($arg:ident: $type:ty),*) -> $out:ty $body:block) => {
        $(#[$doc])*
        pub fn $name($($arg: $type),*) -> $out {
            #[inline(always)]
            fn body($($arg: $type),*) -> $out $body
            #[cfg(target_arch = "x86_64")]
            #[target_feature(enable = "avx2,fma")]
            unsafe fn fast($($arg: $type),*) -> $out {
                body($($arg),*)
            }
            #[cfg(target_arch = "x86_64")]
            if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
                // SAFETY: the processor has just been asked for these instructions.
                return unsafe { fast($($arg),*) };
            }
            body($($arg),*)
        }
    };
}

wide! {
    /// The best place for several maps on top of each other, each moved left by
    /// its shift and weighted: the sum there, and x and y.
    pub fn best_sum(maps: &[(&Map, usize, f32)]) -> (f32, usize, usize) {
        let mut best = (f32::MIN, 0, 0);
        let Some((sample, _, _)) = maps.first() else { return best };
        let (width, height) = (sample.width, sample.height);
        let mut sums = vec![0f32; width];
        for y in 0..height {
            sums.fill(0.0);
            for (map, shift, weight) in maps {
                let fit = width.saturating_sub(*shift);
                let line = &map.data[y * width..(y + 1) * width];
                for (sum, value) in sums[..fit].iter_mut().zip(&line[width - fit..]) {
                    *sum += value * weight;
                }
                // The line would run out of the window here.
                sums[fit..].iter_mut().for_each(|sum| *sum -= weight);
            }
            let mut top = [f32::MIN; 16];
            let blocks = sums.chunks_exact(16);
            let rest = blocks.remainder().iter().fold(f32::MIN, |a, b| if *b > a { *b } else { a });
            for block in blocks {
                for (top, value) in top.iter_mut().zip(block) {
                    *top = if *value > *top { *value } else { *top };
                }
            }
            let top = top.iter().fold(rest, |a, b| if *b > a { *b } else { a });
            if top > best.0 {
                best = (top, sums.iter().position(|sum| *sum == top).unwrap_or(0), y);
            }
        }
        best
    }
}

wide! {
    pub fn loosen(data: &[f32], width: usize, sign: f32) -> Vec<f32> {
        let larger = |a: f32, b: f32| if a > b { a } else { b };
        let mut out = vec![0f32; data.len()];
        for (line, out) in data.chunks_exact(width).zip(out.chunks_exact_mut(width)) {
            if width < 2 {
                out[0] = line[0] * sign;
                continue;
            }
            out[0] = larger(line[0] * sign, line[1] * sign);
            for (((value, a), b), c) in out[1..].iter_mut().zip(line).zip(&line[1..]).zip(&line[2..]) {
                *value = larger(larger(a * sign, b * sign), c * sign);
            }
            out[width - 1] = larger(line[width - 2] * sign, line[width - 1] * sign);
        }
        out
    }
}

#[inline(always)]
fn pick(a: u8, b: u8, more: bool) -> u8 {
    if (a > b) == more { a } else { b }
}

wide! {
    /// The least (or the greatest, with `more`) value in a square of `reach` (odd)
    /// pixels around each one. A window is built of two shorter ones that overlap.
    pub fn spread(data: &[u8], width: usize, reach: usize, more: bool) -> Vec<u8> {
        let half = reach / 2;
        let height = data.len() / width;
        let mut rows = vec![0u8; width * (height + 2 * half)];
        let mut line = vec![0u8; width + 2 * half];
        let mut next = line.clone();
        for (row, out) in data.chunks_exact(width).zip(rows[half * width..].chunks_exact_mut(width)) {
            line[..half].fill(row[0]);
            line[half..half + width].copy_from_slice(row);
            line[half + width..].fill(row[width - 1]);
            let mut span = 1;
            while span < reach {
                let shift = span.min(reach - span);
                let size = line.len() - shift;
                if more {
                    next[..size].iter_mut().zip(&line[..size]).zip(&line[shift..]).for_each(|((out, a), b)| *out = pick(*a, *b, true));
                } else {
                    next[..size].iter_mut().zip(&line[..size]).zip(&line[shift..]).for_each(|((out, a), b)| *out = pick(*a, *b, false));
                }
                std::mem::swap(&mut line, &mut next);
                span += shift;
            }
            out.copy_from_slice(&line[..width]);
        }
        for y in 0..half {
            rows.copy_within(half * width..(half + 1) * width, y * width);
            rows.copy_within((half + height - 1) * width..(half + height) * width, (half + height + y) * width);
        }
        let mut span = 1;
        while span < reach {
            let shift = span.min(reach - span);
            for y in 0..height + 2 * half - shift {
                let (above, below) = rows.split_at_mut((y + shift) * width);
                let (row, other) = (&mut above[y * width..(y + 1) * width], &below[..width]);
                if more {
                    row.iter_mut().zip(other).for_each(|(a, b)| *a = pick(*a, *b, true));
                } else {
                    row.iter_mut().zip(other).for_each(|(a, b)| *a = pick(*a, *b, false));
                }
            }
            span += shift;
        }
        rows.truncate(width * height);
        rows
    }
}
