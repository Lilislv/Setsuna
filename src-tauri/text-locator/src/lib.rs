//! Finds where a known line of text is drawn in a picture of a game window.
//!
//! The text hook already tells what the line says, so nothing has to be
//! recognised: every character is drawn with a system font and matched against
//! the picture. One character matches in many places, but a dozen of them in a
//! row, at the right spacing, match only where the line really is.
mod glyphs;
mod picture;

use glyphs::Glyphs;
pub use picture::Gray;
use picture::{best_sum, Field, Map};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::OnceLock;

/// Cell size (px per character) for scanning the whole picture and for placing.
const COARSE: usize = 12;
const FINE: usize = 20;
/// The widest stroke that is kept, in character sizes.
const STROKES: f32 = 0.3;
/// How many places are remembered.
const KNOWN: usize = 4;
/// How many characters are matched together when looking for the line's start.
const PROBE: usize = 10;
/// A character matching worse than this speaks against the place.
const BASELINE: f32 = 0.17;
/// Mean match needed to believe a whole line where the previous one was, a
/// whole line anywhere, and a line that is only partly there.
const ACCEPT_KNOWN: f32 = 0.34;
const ACCEPT_NEW: f32 = 0.43;
const PARTIAL: f32 = 0.06;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Where the text of a game sits; the next lines are looked for there first.
#[derive(Clone, Copy, Debug)]
struct Place {
    x: f32,
    y: f32,
    size: f32,
    /// Distance between characters, in character sizes.
    pitch: f32,
    /// 1 for light text, -1 for dark text.
    sign: f32,
    /// Found by its strokes (see `Gray::strokes`), not by plain brightness.
    lined: bool,
}

/// The picture as it is, and its strokes for every range of text sizes.
struct Views<'a> {
    width: usize,
    height: usize,
    plain: &'a Gray,
    lined: Vec<(f32, OnceLock<Gray>)>,
}

impl<'a> Views<'a> {
    const RANGE: f32 = 1.35;

    fn new(plain: &'a Gray) -> Self {
        let first = (plain.height as f32 * 0.018).max(10.0);
        let lined = (0..6).map(|at| (first * Self::RANGE.powi(at), OnceLock::new())).collect();
        Self { width: plain.width, height: plain.height, plain, lined }
    }

    fn of(&self, lined: bool, size: f32) -> &Gray {
        if !lined {
            return self.plain;
        }
        let (from, view) = self.lined.iter().rev().find(|(from, _)| *from <= size).unwrap_or(&self.lined[0]);
        view.get_or_init(|| self.plain.strokes(stroke_reach(from * Self::RANGE.sqrt())))
    }
}

#[derive(Clone, Debug)]
pub struct Located {
    /// One entry per `char` of the text; `None` for spaces, line breaks and
    /// characters that are not on screen (a speaker name, text still being typed).
    pub chars: Vec<Option<Rect>>,
    /// Mean match of the placed characters.
    pub score: f32,
    /// Every character from the line's start to its end was found.
    pub complete: bool,
    place: Place,
}

impl Located {
    /// The smallest rectangle around all placed characters.
    pub fn bounds(&self) -> Option<Rect> {
        let mut placed = self.chars.iter().flatten();
        let first = *placed.next()?;
        Some(placed.fold(first, |a, b| {
            let (x, y) = (a.x.min(b.x), a.y.min(b.y));
            Rect { x, y, width: (a.x + a.width).max(b.x + b.width) - x, height: (a.y + a.height).max(b.y + b.height) - y }
        }))
    }
}

/// A character to look for: its index in the text, itself and its say in the score.
#[derive(Clone, Copy)]
struct Letter {
    index: usize,
    ch: char,
    weight: f32,
    /// Width in characters sizes.
    width: f32,
}

#[derive(Default)]
pub struct Locator {
    glyphs: Glyphs,
    /// Newest first. Most games switch between a few: the text box, full-screen
    /// narration, a line in the middle of the screen.
    known: Vec<Place>,
}

struct Trace {
    /// Left edge and row of each letter, in picture pixels.
    placed: Vec<(usize, f32, f32)>,
    gain: f32,
    matched: f32,
    weight: f32,
    place: Place,
    start: usize,
    end: usize,
}

fn letters(text: &str) -> Vec<Letter> {
    text.chars()
        .enumerate()
        .filter(|(_, ch)| !matches!(ch, '\n' | '\r' | '\u{200b}' | '\u{feff}'))
        .map(|(index, ch)| {
            let narrow = matches!(ch as u32, 0x20..=0x7e | 0xff61..=0xff9f);
            let blank = ch.is_whitespace();
            // Dots and brackets look like specks and edges anywhere.
            let faint = narrow || "、。，．・…‥ー—―－「」『』（）【】〈〉《》〜～゛゜".contains(ch);
            Letter { index, ch, weight: if blank { 0.0 } else if faint { 0.35 } else { 1.0 }, width: if narrow { 0.5 } else { 1.0 } }
        })
        .collect()
}

/// Places where the visible line may start: the text can begin with a speaker's
/// name that the game shows elsewhere.
fn starts(letters: &[Letter]) -> Vec<usize> {
    let mut starts = vec![0];
    let mut row = 0;
    for (at, letter) in letters.iter().enumerate() {
        // The hook often puts the speaker, or several messages, on rows of their own.
        if at > 0 && letter.index > letters[at - 1].index + 1 {
            row = at;
            starts.push(at);
        }
        if at - row >= 16 {
            continue;
        }
        if "】』」：:".contains(letter.ch) && at + 3 < letters.len() {
            starts.push(at + 1);
        }
        if "「『（".contains(letter.ch) && at > 0 {
            starts.push(at);
        }
    }
    starts.dedup();
    // The latest messages are the ones on screen.
    if starts.len() > 6 {
        starts.drain(2..starts.len() - 4);
    }
    starts
}

/// Offsets (in character sizes) of the first `count` letters from the start.
/// Punctuation takes a whole cell in some fonts and half of one in others.
fn is_mark(ch: char) -> bool {
    "、。，．！？・「」『』（）【】〈〉《》".contains(ch)
}

/// The same letters with half-width punctuation; `None` if there is none.
fn tight(letters: &[Letter]) -> Option<Vec<Letter>> {
    letters.iter().any(|letter| is_mark(letter.ch)).then(|| {
        letters
            .iter()
            .map(|letter| match letter.ch {
                // Opening marks are drawn in the right half of their cell, which is cut here.
                '「' | '『' | '（' | '【' | '〈' | '《' => Letter { width: 0.5, weight: 0.0, ..*letter },
                ch if is_mark(ch) => Letter { width: 0.5, ..*letter },
                _ => *letter,
            })
            .collect()
    })
}

/// The same letters with full-width ASCII alphanumerics (many Japanese games
/// draw digits/letters from the hook at full kanji width); `None` if none present.
fn wide_ascii(letters: &[Letter]) -> Option<Vec<Letter>> {
    letters.iter().any(|letter| letter.width < 1.0 && letter.ch.is_ascii_alphanumeric()).then(|| {
        letters
            .iter()
            .map(|letter| {
                if letter.width < 1.0 && letter.ch.is_ascii_alphanumeric() {
                    Letter { width: 1.0, ..*letter }
                } else {
                    *letter
                }
            })
            .collect()
    })
}

fn offsets(letters: &[Letter], count: usize) -> Vec<(Letter, f32)> {
    let mut at = 0.0;
    letters
        .iter()
        .take(count)
        .map(|letter| {
            let here = at;
            at += letter.width;
            (*letter, here)
        })
        .collect()
}

/// The best mean match of a line at one spacing, and where it is.
fn best_place(maps: &HashMap<char, Map>, line: &[(Letter, f32)], pitch: f32, cell: usize) -> Option<(f32, usize, usize)> {
    let used: Vec<(&Map, usize, f32)> = line
        .iter()
        .filter(|(letter, _)| letter.weight > 0.0)
        .map(|(letter, offset)| (&maps[&letter.ch], (offset * pitch * cell as f32).round() as usize, letter.weight))
        .collect();
    let weight: f32 = used.iter().map(|(_, _, weight)| weight).sum();
    let (value, x, y) = best_sum(&used);
    (weight > 0.0).then(|| (value / weight, x, y))
}

impl Locator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Forget where the previous lines were (another game or window).
    pub fn reset(&mut self) {
        self.known.clear();
    }

    pub fn locate(&mut self, picture: &Gray, text: &str) -> Option<Located> {
        self.look_and_keep(picture, text, true)
    }

    /// Only where text has been before: quick enough to repeat all the time.
    pub fn locate_known(&mut self, picture: &Gray, text: &str) -> Option<Located> {
        self.look_and_keep(picture, text, false)
    }

    /// The remembered places as plain numbers, to be kept for the next time.
    pub fn places(&self) -> Vec<[f32; 6]> {
        self.known.iter().map(|at| [at.x, at.y, at.size, at.pitch, at.sign, at.lined as u8 as f32]).collect()
    }

    /// Takes back what `places` gave for the same game and window size.
    pub fn remember(&mut self, places: &[[f32; 6]]) {
        self.known = places
            .iter()
            .filter(|place| place.iter().all(|value| value.is_finite()) && (8.0..400.0).contains(&place[2]) && (0.8..1.5).contains(&place[3]))
            .map(|&[x, y, size, pitch, sign, lined]| Place { x, y, size, pitch, sign: if sign < 0.0 { -1.0 } else { 1.0 }, lined: lined > 0.5 })
            .take(KNOWN)
            .collect();
    }

    fn look_and_keep(&mut self, picture: &Gray, text: &str, everywhere: bool) -> Option<Located> {
        let found = self.look(picture, text, everywhere)?;
        if found.complete {
            let place = found.place;
            self.known.retain(|known| (known.y - place.y).abs() > place.size * 0.5 || (known.size / place.size - 1.0).abs() > 0.08);
            self.known.insert(0, place);
            self.known.truncate(KNOWN);
        }
        Some(found)
    }

    fn look(&mut self, picture: &Gray, text: &str, everywhere: bool) -> Option<Located> {
        let picture = &Views::new(picture);
        let letters = letters(text);
        let total: f32 = letters.iter().map(|letter| letter.weight).sum();
        if total < 1.0 || picture.width < 64 || picture.height < 64 {
            return None;
        }
        let starts = starts(&letters);
        let layouts: Vec<Vec<Letter>> = [Some(letters.clone()), tight(&letters), wide_ascii(&letters)].into_iter().flatten().collect();
        let mut best: Option<Trace> = None;
        let mut places = self.known.clone();
        if everywhere {
            places.extend(self.known.iter().map(|place| Place { lined: !place.lined, ..*place }));
        }
        for known in places {
            for start in &starts {
                for letters in &layouts {
                    // Dialogue in 「」 is often set one character to the left or right.
                    let place = self.settle(picture, &letters[*start..], known, 1.4, 0.35, &[1.0]);
                    best = place.and_then(|place| self.trace(picture, letters, *start, place)).into_iter().chain(best).max_by(|a, b| a.gain.total_cmp(&b.gain));
                }
            }
        }
        // A cached lower paragraph can match the tail while skipping an entire
        // upper paragraph (much longer than a speaker name). On a full-screen
        // pass, keep it as a fallback and still check if the full text exists above.
        let known_found = best.and_then(|trace| {
            let skipped: f32 = letters[..trace.start].iter().map(|letter| letter.weight).sum();
            let gain = trace.gain;
            self.finish(&letters, text, trace, true).map(|located| (located, gain, skipped))
        });
        if let Some((found, _, skipped)) = &known_found {
            if !everywhere || *skipped < 12.0 {
                return Some(found.clone());
            }
        }
        // A couple of characters could be anywhere on the screen.
        if !everywhere || total < 4.0 {
            return known_found.map(|(found, _, _)| found);
        }
        // Narration moves down the screen line by line: first the known sizes
        // anywhere, then every size.
        let mut sizes: Vec<f32> = self.known.iter().map(|place| place.size).collect();
        sizes.dedup_by(|a, b| (*a / *b - 1.0).abs() < 0.03);
        // Game text is 2% to 8% of the window height.
        let smallest = (picture.height as f32 * 0.021).max(13.0);
        let largest = (picture.height as f32 * 0.085).max(smallest * 2.0);
        let every: Vec<f32> = std::iter::successors(Some(smallest), |size| Some(size * 1.085)).take_while(|size| *size <= largest).collect();
        // The way that worked before goes first.
        let lined = self.known.first().is_some_and(|place| place.lined);
        let mut partial: Option<(Located, f32)> = known_found.map(|(found, _, skipped)| (found, skipped));
        for (sizes, lined) in [(&sizes, lined), (&every, lined), (&every, !lined)] {
            if sizes.is_empty() {
                continue;
            }
            if let Some(found) = self.anywhere(picture, text, &layouts, &starts, sizes, lined) {
                let first_char = found.chars.iter().position(|c| c.is_some()).unwrap_or(0);
                let skipped: f32 = letters
                    .iter()
                    .take_while(|l| l.index < first_char)
                    .map(|l| l.weight)
                    .sum();
                let count = found.chars.iter().flatten().count();
                let prev_count = partial.as_ref().map_or(0, |(p, _)| p.chars.iter().flatten().count());
                if found.complete && skipped < 12.0 && count >= prev_count {
                    return Some(found);
                }
                if count > prev_count {
                    partial = Some((found, skipped));
                }
            }
        }
        partial.map(|(found, _)| found)
    }

    fn anywhere(&mut self, picture: &Views, text: &str, layouts: &[Vec<Letter>], starts: &[usize], sizes: &[f32], lined: bool) -> Option<Located> {
        let mut best: Option<Trace> = None;
        for (layout, start, place) in self.scan(picture, layouts, starts, sizes, lined) {
            let letters = &layouts[layout];
            let Some(place) = self.settle(picture, &letters[start..], place, 0.4, 0.4, &[0.94, 0.97, 1.0, 1.03, 1.06]) else { continue };
            best = self.trace(picture, letters, start, place).into_iter().chain(best).max_by(|a, b| a.gain.total_cmp(&b.gain));
        }
        best.and_then(|trace| {
            // The whole search may well end where text has been before.
            let place = trace.place;
            let known = self.known.iter().any(|known| {
                (known.x - place.x).abs() < place.size * 1.5
                    && (known.y - place.y).abs() < place.size * 0.35
                    && (known.size / place.size - 1.0).abs() < 0.1
                    && known.sign == place.sign
            });
            self.finish(&layouts[0], text, trace, known)
        })
    }

    /// How well the found line still matches in place, to notice that the game
    /// hid it. `picture` may be a part of the window that starts at (`left`, `top`).
    pub fn presence(&mut self, picture: &Gray, left: f32, top: f32, text: &str, found: &Located) -> f32 {
        let lined = found.place.lined;
        let strokes = lined.then(|| picture.strokes(stroke_reach(found.place.size)));
        let picture = strokes.as_ref().unwrap_or(picture);
        let letters: Vec<(Letter, Rect)> = letters(text)
            .into_iter()
            .filter(|letter| letter.weight == 1.0)
            .filter_map(|letter| found.chars.get(letter.index).copied().flatten().map(|rect| (letter, rect)))
            .collect();
        let every = letters.len().div_ceil(24).max(1);
        let (mut sum, mut count) = (0.0, 0.0);
        for (letter, rect) in letters.iter().step_by(every) {
            let step = rect.height / COARSE as f32;
            let part = picture.sample(rect.x - left - step, rect.y - top - step, step, COARSE + 2, COARSE + 2);
            let Some(field) = Field::new(part, COARSE) else { continue };
            let map = field.correlate(&self.glyphs.template(letter.ch, COARSE, lined));
            sum += map.data.iter().map(|value| value * found.place.sign).fold(f32::MIN, f32::max);
            count += 1.0;
        }
        if count > 0.0 { sum / count } else { 0.0 }
    }

    fn templates(&mut self, line: &[Letter], cell: usize, lined: bool) -> Vec<(char, Rc<Vec<f32>>)> {
        let mut out: Vec<(char, Rc<Vec<f32>>)> = Vec::new();
        for letter in line.iter().filter(|letter| letter.weight > 0.0) {
            if !out.iter().any(|(ch, _)| *ch == letter.ch) {
                out.push((letter.ch, self.glyphs.template(letter.ch, cell, lined)));
            }
        }
        out
    }

    /// Looks for the first characters over the whole picture at the given sizes.
    fn scan(&mut self, picture: &Views, layouts: &[Vec<Letter>], starts: &[usize], sizes: &[f32], lined: bool) -> Vec<(usize, usize, Place)> {
        let letters = &layouts[0];
        let probed: Vec<Letter> = starts.iter().flat_map(|start| letters[*start..].iter().take(PROBE)).copied().collect();
        let templates: Vec<(char, Vec<f32>)> =
            self.templates(&probed, COARSE, lined).into_iter().map(|(ch, data)| (ch, data.to_vec())).collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let workers = std::thread::available_parallelism().map_or(2, |count| (count.get() / 2).clamp(1, 6)).min(sizes.len());
        let mut found: Vec<(f32, usize, usize, Place)> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|_| {
                    scope.spawn(|| {
                        let mut found = Vec::new();
                        while let Some(size) = sizes.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                            scan_size(picture.of(lined, *size), layouts, starts, &templates, *size, lined, &mut found);
                        }
                        found
                    })
                })
                .collect();
            handles.into_iter().flat_map(|handle| handle.join().unwrap_or_default()).collect()
        });
        found.sort_by(|a, b| b.0.total_cmp(&a.0));
        let same_spot = |other: &(usize, usize, Place), start: usize, place: Place| {
            other.1 == start
                && other.2.sign == place.sign
                && (other.2.x - place.x).abs() < place.size * 0.5
                && (other.2.y - place.y).abs() < place.size * 0.5
                && (other.2.size / place.size - 1.0).abs() < 0.05
        };
        let mut out: Vec<(usize, usize, Place)> = Vec::new();
        // Keep the top 2 distinct spots for every candidate `start` so higher-contrast
        // lower paragraphs can never evict `start = 0` (the top paragraph) or a later
        // clear line before `trace()` evaluates total matched gain.
        for &target_start in starts {
            let mut per_start = 0usize;
            for &(_, layout, start, place) in &found {
                if start != target_start {
                    continue;
                }
                if !out.iter().any(|other| same_spot(other, start, place)) {
                    out.push((layout, start, place));
                    per_start += 1;
                    if per_start == 2 {
                        break;
                    }
                }
            }
        }
        for (_, layout, start, place) in found {
            if out.len() >= 12 {
                break;
            }
            if !out.iter().any(|other| same_spot(other, start, place)) {
                out.push((layout, start, place));
            }
        }
        out
    }

    /// Adjusts a rough place on the first characters: `side` and `rise` say how
    /// far (in character sizes) the start may be off.
    fn settle(&mut self, picture: &Views, line: &[Letter], place: Place, side: f32, rise: f32, sizes: &[f32]) -> Option<Place> {
        let line = offsets(line, PROBE);
        let only: Vec<Letter> = line.iter().map(|(letter, _)| *letter).collect();
        let templates = self.templates(&only, FINE, place.lined);
        let length = line.last()?.1 + 1.0;
        let mut best: Option<(f32, Place)> = None;
        for factor in sizes {
            let size = place.size * factor;
            let step = size / FINE as f32;
            let (left, top) = (place.x - side * size, place.y - rise * size);
            let width = ((2.0 * side + (length + 0.5) * place.pitch * 1.06 + 1.0) * FINE as f32) as usize;
            let height = ((2.0 * rise + 1.0) * FINE as f32) as usize + 1;
            let field = Field::new(picture.of(place.lined, place.size).sample(left, top, step, width, height), FINE)?;
            let maps: HashMap<char, Map> =
                templates.iter().map(|(ch, template)| (*ch, field.correlate(template).loosened(place.sign))).collect();
            for spread in [0.97, 1.0, 1.03] {
                let pitch = place.pitch * spread;
                let Some((score, x, y)) = best_place(&maps, &line, pitch, FINE) else { continue };
                if best.as_ref().is_none_or(|(best, _)| score > *best) {
                    best = Some((score, Place { x: left + x as f32 * step, y: top + y as f32 * step, size, pitch, ..place }));
                }
            }
        }
        best.filter(|(score, _)| *score > BASELINE).map(|(_, place)| place)
    }

    /// Follows the text from its start through all its rows.
    fn trace(&mut self, picture: &Views, letters: &[Letter], start: usize, place: Place) -> Option<Trace> {
        let mut trace = Trace { placed: Vec::new(), gain: 0.0, matched: 0.0, weight: 0.0, place, start, end: start };
        let mut row = place;
        let mut leading: Option<f32> = None;
        while trace.end < letters.len() {
            let (cells, sums) = self.row(picture, &letters[trace.end..], row)?;
            let rest = &letters[trace.end..];
            // Best place to break the row: what is before it matches here and
            // what follows matches at the start of a row below.
            let below = if rest.len() > 1 { self.below(picture, rest, cells.len(), row, place.x, leading) } else { Vec::new() };
            let mut cut = (sums[cells.len() - 1], cells.len(), None);
            for (count, gain, next) in below {
                let value = sums[count - 1] + gain;
                if value > cut.0 + 0.2 {
                    cut = (value, count, Some(next));
                }
            }
            let mut count = cut.1;
            if cut.2.is_none() {
                // The last row: drop a tail that is not on screen (yet).
                let top = sums.iter().cloned().fold(f32::MIN, f32::max);
                count = sums.iter().position(|sum| *sum >= top - 0.05).map_or(1, |at| at + 1);
                while count < cells.len() && rest[count].weight < 1.0 && sums[count] > top - 0.15 {
                    count += 1;
                }
            }
            for (letter, (x, match_)) in rest[..count].iter().zip(&cells) {
                if letter.weight > 0.0 {
                    trace.placed.push((letter.index, *x, row.y));
                    trace.matched += match_ * letter.weight;
                    trace.weight += letter.weight;
                }
            }
            trace.gain += sums[count - 1];
            trace.end += count;
            let Some(next) = cut.2 else { break };
            let refined = self.settle(picture, &letters[trace.end..], next, 0.25, 0.2, &[1.0]).unwrap_or(next);
            leading = Some(leading.map_or(refined.y - row.y, |leading| leading.min(refined.y - row.y)));
            row = Place { x: refined.x, y: refined.y, ..row };
        }
        (!trace.placed.is_empty()).then_some(trace)
    }

    /// Places as many letters as fit into one row. Returns their left edges and
    /// matches, and the summed gain up to each of them.
    #[allow(clippy::type_complexity)]
    fn row(&mut self, picture: &Views, line: &[Letter], row: Place) -> Option<(Vec<(f32, f32)>, Vec<f32>)> {
        const DRIFT: i64 = 2;
        /// Punctuation may be narrower or wider than expected.
        const JUMP: i64 = 7;
        /// ASCII digits/letters from the hook are often drawn full-width (1.0 vs 0.5).
        const JUMP_ASCII: i64 = 14;
        /// Visual novels often draw wide visual gaps where the hook has a single space.
        const JUMP_SPACE: i64 = 22;
        let step = row.size / FINE as f32;
        let mut room = 0.0;
        let fits = line
            .iter()
            .take_while(|letter| {
                room += letter.width * row.pitch;
                row.x + (room - 0.4) * row.size <= picture.width as f32
            })
            .count();
        if fits == 0 {
            return None;
        }
        let line = &line[..fits];
        let margin = DRIFT + 1;
        let width = (room * FINE as f32) as usize + FINE * 2;
        let field = Field::new(picture.of(row.lined, row.size).sample(row.x - margin as f32 * step, row.y - step, step, width, FINE + 2), FINE)?;
        let maps: HashMap<char, Vec<f32>> = self
            .templates(line, FINE, row.lined)
            .iter()
            .map(|(ch, template)| {
                // The row may be off by a pixel vertically.
                let map = field.correlate(template);
                let best = (0..map.width)
                    .map(|x| (0..map.height).map(|y| map.data[y * map.width + x] * row.sign).fold(f32::MIN, f32::max))
                    .collect();
                (*ch, best)
            })
            .collect();
        let columns = field_width(width);
        // Best chain of positions: each letter is one step after the previous, give or take a little.
        let mut sums: Vec<Vec<f32>> = Vec::with_capacity(fits);
        let mut from: Vec<Vec<i8>> = Vec::with_capacity(fits);
        let mut offset = 0f32;
        let mut previous = 0i64;
        let mut marks = 0i64;
        for (at, letter) in line.iter().enumerate() {
            let here = (offset * row.pitch * FINE as f32).round() as i64;
            let advance = here - previous;
            let mut sum = vec![f32::MIN / 2.0; columns];
            let mut link = vec![0i8; columns];
            // Fonts drift from the even grid only a little, however long the row is,
            // except across spaces, punctuation, or ASCII chars drawn full-width.
            let after_space = at > 0 && line[at - 1].weight == 0.0;
            let after_ascii = (at > 0 && line[at - 1].width < 1.0 && !is_mark(line[at - 1].ch) && line[at - 1].weight > 0.0)
                || (letter.width < 1.0 && !is_mark(letter.ch) && letter.weight > 0.0);
            let after_mark = at > 0 && is_mark(line[at - 1].ch);
            marks += (after_space || after_mark || after_ascii) as i64;
            let step_jump = if after_space { JUMP_SPACE } else if after_ascii { JUMP_ASCII } else if after_mark { JUMP } else { DRIFT };
            let slack = (margin + at as i64 / 3 + marks * JUMP_ASCII).min(4 * FINE as i64);
            let most = step_jump;
            let drift_cost = if after_space { 0.006 } else if after_ascii { 0.012 } else { 0.03 };
            for x in (margin + here - slack).max(0)..=(margin + here + slack).min(columns as i64 - 1) {
                let (mut value, mut shift) = (if at == 0 { 0.0 } else { f32::MIN / 2.0 }, 0);
                if at > 0 {
                    for drift in -most..=most {
                        let source = x - advance - drift;
                        if source >= 0 && (source as usize) < columns {
                            let sum = sums[at - 1][source as usize] - drift_cost * drift.abs() as f32;
                            if sum > value {
                                (value, shift) = (sum, drift as i8);
                            }
                        }
                    }
                }
                let gain = if letter.weight > 0.0 { letter.weight * (maps[&letter.ch][x as usize] - BASELINE) } else { 0.0 };
                sum[x as usize] = value + gain;
                link[x as usize] = shift;
            }
            sums.push(sum);
            from.push(link);
            previous = here;
            offset += letter.width;
        }
        let best: Vec<f32> = sums.iter().map(|sum| sum.iter().cloned().fold(f32::MIN, f32::max)).collect();
        // Read the chain back from where the row matches best.
        let last = best.iter().enumerate().fold((0, f32::MIN), |top, (at, sum)| if *sum > top.1 { (at, *sum) } else { top }).0;
        let mut xs = vec![0i64; fits];
        let mut x = peak_at(&sums[last]) as i64;
        let grid: Vec<i64> = offsets(line, fits).iter().map(|(_, offset)| (offset * row.pitch * FINE as f32).round() as i64).collect();
        for at in (0..=last).rev() {
            xs[at] = x;
            if at > 0 {
                x -= grid[at] - grid[at - 1] + from[at][x as usize] as i64;
            }
        }
        for at in last + 1..fits {
            xs[at] = xs[at - 1] + grid[at] - grid[at - 1];
        }
        let cells = line
            .iter()
            .zip(&xs)
            .map(|(letter, x)| {
                let score = if letter.weight > 0.0 { maps[&letter.ch].get(*x as usize).copied().unwrap_or(0.0) } else { 0.0 };
                (row.x + (x - margin) as f32 * step, score)
            })
            .collect();
        Some((cells, best))
    }

    /// For every break after `count` letters: how well the letters after it match
    /// at the start of a row below this one, and where.
    fn below(&mut self, picture: &Views, line: &[Letter], most: usize, row: Place, first_x: f32, leading: Option<f32>) -> Vec<(usize, f32, Place)> {
        const AHEAD: usize = 6;
        let cell = COARSE;
        let step = row.size / cell as f32;
        // Paragraphs may be indented and stand apart by an empty row or two.
        let (top, rise) = (row.y + 1.02 * row.size, 2.7);
        let (left, side) = (first_x - 1.8 * row.size, 3.6);
        if top + row.size > picture.height as f32 {
            return Vec::new();
        }
        let width = ((side + (AHEAD as f32 + 0.5) * row.pitch + 1.0) * cell as f32) as usize;
        let height = ((rise + 1.0) * cell as f32) as usize + 1;
        let Some(field) = Field::new(picture.of(row.lined, row.size).sample(left, top, step, width, height), cell) else { return Vec::new() };
        // Only what can be looked at: a page of narration has many more characters.
        let last = most.min(line.len() - 1);
        let used = offsets(&line[last..], AHEAD).last().map_or(0, |(letter, _)| letter.index);
        let used = line.iter().take_while(|letter| letter.index <= used).count().max(last + 1);
        let maps: HashMap<char, Map> = self
            .templates(&line[1..used], cell, row.lined)
            .iter()
            .map(|(ch, template)| (*ch, field.correlate(template).loosened(row.sign)))
            .collect();
        let reach = (side * cell as f32) as usize + 1;
        (1..=last)
            .filter_map(|count| {
                let next = offsets(&line[count..], AHEAD);
                let mut best = (f32::MIN, 0, 0);
                let sample = maps.values().next()?;
                for y in 0..sample.height {
                    if top + (y + cell) as f32 * step > picture.height as f32 {
                        break;
                    }
                    // Between equals, the usual distance to the next row wins.
                    let odd = leading.is_some_and(|leading| (top + y as f32 * step - row.y - leading).abs() > 0.25 * row.size);
                    let odd = if odd { 0.3 } else { 0.0 };
                    for x in 0..reach.min(sample.width) {
                        let sum: f32 = next
                            .iter()
                            .filter(|(letter, _)| letter.weight > 0.0)
                            .map(|(letter, offset)| {
                                let at = x as i64 + (offset * row.pitch * cell as f32).round() as i64;
                                letter.weight * (maps[&letter.ch].get(at, y as i64).unwrap_or(-0.2) - BASELINE)
                            })
                            .sum::<f32>()
                            - odd;
                        if sum > best.0 {
                            best = (sum, x, y);
                        }
                    }
                }
                // Japanese rows do not begin with closing marks or in the middle of a dash.
                let (before, after) = (line[count - 1].ch, line[count].ch);
                if "。、．，」』）】〉》！？!?ー・".contains(after) || (before == after && "―—…‥─".contains(after)) {
                    best.0 -= 0.6;
                }
                let mut found = (best.0, Place { x: left + best.1 as f32 * step, y: top + best.2 as f32 * step, ..row });
                // Explicit newline breaks in VN title/NVL screens can jump far left or
                // right (centered/staggered lines) and leave larger vertical gaps.
                let explicit_break = line[count].index > line[count - 1].index + 1;
                if explicit_break && found.0 < 1.1 {
                    if let Some(wide) = self.below_wide(picture, &line[count..], row) {
                        if wide.0 > found.0 {
                            found = wide;
                        }
                    }
                }
                Some((count, found.0, found.1))
            })
            .collect()
    }

    /// Searches across the full screen width below `row` for an explicit-newline
    /// paragraph/title line that is staggered or centered far from `first_x`.
    fn below_wide(&mut self, picture: &Views, next_line: &[Letter], row: Place) -> Option<(f32, Place)> {
        const AHEAD: usize = 6;
        let cell = COARSE;
        let step = row.size / cell as f32;
        let top = row.y + 1.02 * row.size;
        if top + row.size > picture.height as f32 {
            return None;
        }
        let rise = 4.2f32;
        let width = (picture.width as f32 / step) as usize;
        let height = ((rise + 1.0) * cell as f32) as usize + 1;
        if width <= cell || height <= cell {
            return None;
        }
        let next = offsets(next_line, AHEAD);
        let used: Vec<Letter> = next.iter().map(|(letter, _)| *letter).collect();
        let field = Field::new(picture.of(row.lined, row.size).sample(0.0, top, step, width, height), cell)?;
        let maps: HashMap<char, Map> = self
            .templates(&used, cell, row.lined)
            .iter()
            .map(|(ch, template)| (*ch, field.correlate(template).loosened(row.sign)))
            .collect();
        let sample = maps.values().next()?;
        let mut best = (f32::MIN, 0usize, 0usize);
        for y in 0..sample.height {
            if top + (y + cell) as f32 * step > picture.height as f32 {
                break;
            }
            for x in 0..sample.width {
                let sum: f32 = next
                    .iter()
                    .filter(|(letter, _)| letter.weight > 0.0)
                    .map(|(letter, offset)| {
                        let at = x as i64 + (offset * row.pitch * cell as f32).round() as i64;
                        letter.weight * (maps[&letter.ch].get(at, y as i64).unwrap_or(-0.2) - BASELINE)
                    })
                    .sum();
                if sum > best.0 {
                    best = (sum, x, y);
                }
            }
        }
        (best.0 > 0.4).then_some((best.0, Place { x: best.1 as f32 * step, y: top + best.2 as f32 * step, ..row }))
    }

    fn finish(&self, letters: &[Letter], text: &str, trace: Trace, known: bool) -> Option<Located> {
        let score = trace.matched / trace.weight.max(0.01);
        let left: f32 = letters[trace.end..].iter().map(|letter| letter.weight).sum();
        let skipped: f32 = letters[..trace.start].iter().map(|letter| letter.weight).sum();
        // A match that skipped an entire upper paragraph (>= 12 weight, well beyond
        // any speaker name) is NOT complete, so the worker must still run a full-screen
        // pass to find the upper paragraph instead of locking forever onto paragraph 2.
        let complete = left < 0.5 && skipped < 12.0;
        // Few characters prove little, more so in an unknown place. Long lines
        // never matched a wrong place better than 0.32 in the test scenes.
        let doubt = 12.0 - trace.weight;
        let doubt = if doubt > 0.0 { (0.015 * doubt).min(0.12) } else { (0.004 * doubt).max(-0.05) };
        let needed = if known { ACCEPT_KNOWN } else { ACCEPT_NEW + doubt }
            + if left < 0.5 { 0.0 } else { PARTIAL };
        if score < needed || (left >= 0.5 && trace.weight < 2.5) || (!known && trace.weight < 3.0) {
            return None;
        }
        let mut chars = vec![None; text.chars().count()];
        for (at, (index, x, y)) in trace.placed.iter().enumerate() {
            let width = match trace.placed.get(at + 1) {
                Some((_, next, row)) if row == y && *next > *x => (next - x).min(trace.place.size * trace.place.pitch * 1.2),
                _ => trace.place.size * trace.place.pitch,
            };
            chars[*index] = Some(Rect { x: *x, y: *y, width, height: trace.place.size });
        }
        Some(Located { chars, score, complete, place: trace.place })
    }
}

fn field_width(width: usize) -> usize {
    width - FINE + 1
}

/// Wider than any stroke of the text, narrower than most of what is behind it.
fn stroke_reach(size: f32) -> usize {
    (size * STROKES).max(5.0) as usize | 1
}

fn peak_at(values: &[f32]) -> usize {
    values.iter().enumerate().fold((0, f32::MIN), |best, (at, value)| if *value > best.1 { (at, *value) } else { best }).0
}

fn scan_size(picture: &Gray, layouts: &[Vec<Letter>], starts: &[usize], templates: &[(char, Vec<f32>)], size: f32, lined: bool, found: &mut Vec<(f32, usize, usize, Place)>) {
    let step = size / COARSE as f32;
    let (width, height) = ((picture.width as f32 / step) as usize, (picture.height as f32 / step) as usize);
    let Some(field) = Field::new(picture.sample(0.0, 0.0, step, width, height), COARSE) else { return };
    const BAND: usize = 12;
    let lines: Vec<(usize, usize, Vec<(Letter, f32)>)> = starts
        .iter()
        .flat_map(|start| (0..layouts.len()).map(move |layout| (layout, *start)))
        .map(|(layout, start)| (layout, start, offsets(&layouts[layout][start..], PROBE)))
        .collect();
    let mut best: Vec<(f32, usize, usize, Place)> = Vec::new();
    for top in (0..field.height()).step_by(BAND) {
        let maps: Vec<(char, Map)> =
            templates.iter().map(|(ch, template)| (*ch, field.correlate_rows(template, top..(top + BAND).min(field.height())))).collect();
        let mut at = 0;
        for sign in [1.0, -1.0] {
            let maps: HashMap<char, Map> = maps.iter().map(|(ch, map)| (*ch, map.loosened(sign))).collect();
            for (layout, start, line) in &lines {
                for pitch in [1.0, 1.05, 1.1] {
                    let Some((score, x, y)) = best_place(&maps, line, pitch, COARSE) else { continue };
                    let place = Place { x: x as f32 * step, y: (top + y) as f32 * step, size, pitch, sign, lined };
                    match best.get_mut(at) {
                        Some(best) if best.0 >= score => {}
                        Some(best) => *best = (score, *layout, *start, place),
                        None => best.push((score, *layout, *start, place)),
                    }
                    at += 1;
                }
            }
        }
    }
    found.append(&mut best);
}

#[cfg(target_os = "windows")]
pub use glyphs::render;

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    const LINE: &str = "窓の外では、いつの間にか雪が降り始めていた。白い息を吐きながら、俺は駅までの道を急いだ。";

    /// A game screen: a noisy picture, a text box and rows of text in a font the locator does not use.
    fn screen(rows: &[&str], x: i32, y: i32, size: usize, leading: i32, dark_text: bool) -> Gray {
        let (width, height) = (1280, 720);
        let ink = rows.iter().enumerate().fold(vec![0f32; width * height], |mut sum, (row, text)| {
            let drawn = render(text, "Yu Mincho", size, width, height, x, y + row as i32 * leading);
            sum.iter_mut().zip(drawn).for_each(|(a, b)| *a = a.max(b));
            sum
        });
        let data = ink
            .iter()
            .enumerate()
            .map(|(at, ink)| {
                let (px, py) = (at % width, at / width);
                let art = 128.0 + 90.0 * ((px as f32 * 0.021).sin() * (py as f32 * 0.034).cos()) + ((px * 7919 + py * 104_729) % 23) as f32;
                let paper = if py as i32 > y - 20 { if dark_text { art * 0.3 + 160.0 } else { art * 0.3 } } else { art };
                let color = if dark_text { 20.0 } else { 245.0 };
                paper + (color - paper) * ink / 255.0
            })
            .collect();
        Gray { width, height, data }
    }

    fn assert_at(found: &Located, index: usize, x: f32, y: f32, size: f32) {
        let rect = found.chars[index].unwrap_or_else(|| panic!("character {index} not found: {found:?}"));
        assert!((rect.x - x).abs() < size * 0.35 && (rect.y - y).abs() < size * 0.35, "character {index}: {rect:?}, expected {x} {y}");
    }

    #[test]
    fn follows_a_line_over_its_rows() {
        let rows = ["窓の外では、いつの間にか雪が降り始めていた。白い", "息を吐きながら、俺は駅までの道を急いだ。"];
        let found = Locator::new().locate(&screen(&rows, 140, 520, 30, 46, false), LINE).unwrap();
        assert!(found.complete);
        for index in 0..LINE.chars().count() {
            let (row, column) = if index < 24 { (0, index) } else { (1, index - 24) };
            assert_at(&found, index, 140.0 + column as f32 * 30.0, 520.0 + row as f32 * 46.0, 30.0);
        }
    }

    #[test]
    fn finds_dark_text_and_skips_a_speaker_name() {
        let found = Locator::new().locate(&screen(&["「ふざけるな。そんな話、信じられるわけがない」"], 200, 540, 28, 40, true), "【蓮】「ふざけるな。そんな話、信じられるわけがない」").unwrap();
        assert!(found.complete && found.chars[1].is_none());
        assert_at(&found, 4, 228.0, 540.0, 28.0);
    }

    #[test]
    fn paragraphs_stand_apart_and_known_places_are_kept() {
        let rows = ["ラボに閉じ込められた９人の男女。", "彼らはラボの脱出を試みる。", "", "だが生き延びようとする者たちを", "現実が嘲り笑う。"];
        let narration = screen(&rows, 700, 120, 34, 38, false);
        let text = rows.concat();
        let mut locator = Locator::new();
        let found = locator.locate(&narration, &text).unwrap();
        assert!(found.complete);
        let last = text.chars().count() - 2;
        assert_at(&found, last, 700.0 + 6.0 * 34.0, 120.0 + 4.0 * 38.0, 34.0);
        let spoken = "そう言って、彼は静かに扉を閉めた。";
        assert!(locator.locate(&screen(&[spoken], 140, 540, 28, 40, false), spoken).unwrap().complete);
        assert_eq!(locator.known.len(), 2);
        // The next session starts with the same places.
        let mut later = Locator::new();
        assert!(later.locate_known(&narration, &text).is_none());
        later.remember(&locator.places());
        assert!(later.locate_known(&narration, &text).unwrap().complete);
        // Too short to be found anywhere else but in a known place.
        let short = locator.locate(&screen(&["なに？"], 700, 120, 34, 38, false), "なに？").unwrap();
        assert_at(&short, 0, 700.0, 120.0, 34.0);
    }

    /// White letters with a black outline over stripes as bright as the letters.
    #[test]
    fn finds_outlined_text_with_narrow_punctuation_on_a_bright_background() {
        let (width, height, size) = (1280usize, 720usize, 32usize);
        let mut picture = Gray { width, height, data: vec![0.0; width * height] };
        for y in 0..height {
            for x in 0..width {
                picture.data[y * width + x] = if (x + 2 * y) / 46 % 2 == 0 { 250.0 } else { 150.0 };
            }
        }
        let body = "「俺に怒るなよ。だいたい、自業自得だろ？だから忠告したんだ。";
        let mut x = 200i32;
        let mut expected = Vec::new();
        for ch in body.chars() {
            let narrow = is_mark(ch);
            let left = if ch == '「' { x - size as i32 / 2 } else { x };
            let ink = glyphs::render(&ch.to_string(), "Yu Gothic", size, width, height, left, 500);
            for y in 490..550 {
                for at in 190..width - 3 {
                    let near = (y - 2..=y + 2).flat_map(|row| (at - 2..=at + 2).map(move |column| (row, column)));
                    let edge = near.map(|(row, column)| ink[row * width + column]).fold(0.0, f32::max) / 255.0;
                    let value = &mut picture.data[y * width + at];
                    *value = *value * (1.0 - edge) + ink[y * width + at];
                }
            }
            expected.push(left as f32);
            x += if narrow { size as i32 / 2 } else { size as i32 };
        }
        // The speaker comes from the hook, but is not on the screen as text.
        let found = Locator::new().locate(&picture, &format!("伊藤真二\n{body}")).unwrap();
        assert!(found.complete);
        for index in [1, 4, 8, 14, 22, 28] {
            assert_at(&found, 5 + index, expected[index], 500.0, size as f32);
        }
    }

    #[test]
    fn does_not_invent_a_place() {
        let picture = screen(&["教室に残っていたのは、俺と委員長の二人だけだった。"], 140, 520, 30, 46, false);
        assert!(Locator::new().locate(&picture, "昨日の夜から、ずっと同じことを考えている。").is_none());
        assert!(Locator::new().locate(&picture, "").is_none());
        assert!(Locator::new().locate(&picture, "……。").is_none());
    }

    #[test]
    fn remembers_the_place_for_short_and_unfinished_lines() {
        let mut locator = Locator::new();
        assert!(locator.locate(&screen(&["そう言って、彼は静かに扉を閉めた。"], 140, 520, 30, 46, false), "そう言って、彼は静かに扉を閉めた。").unwrap().complete);
        let picture = screen(&["そう言って、彼は静かに扉を閉めた。"], 140, 520, 30, 46, false);
        let found = locator.locate(&picture, "そう言って、彼は静かに扉を閉めた。").unwrap();
        let bounds = found.bounds().unwrap();
        assert!((bounds.width - 510.0).abs() < 20.0 && bounds.height < 32.0);
        assert!(locator.presence(&picture, 0.0, 0.0, "そう言って、彼は静かに扉を閉めた。", &found) > 0.5);
        let hidden = screen(&["　"], 140, 520, 30, 46, false);
        assert!(locator.presence(&hidden, 0.0, 0.0, "そう言って、彼は静かに扉を閉めた。", &found) < 0.25);
        let short = locator.locate(&screen(&["え？"], 140, 520, 30, 46, false), "え？").unwrap();
        assert_at(&short, 0, 140.0, 520.0, 30.0);
        let typing = locator.locate(&screen(&["教室に残っていた"], 140, 520, 30, 46, false), "教室に残っていたのは、俺と委員長の二人だけだった。").unwrap();
        assert!(!typing.complete && typing.chars[12].is_none());
        assert_at(&typing, 7, 350.0, 520.0, 30.0);
    }

    #[test]
    fn catches_top_paragraph_with_fullwidth_drawn_ascii_digit_even_with_lower_known_place() {
        let rows = [
            "ラボに閉じ込められた９人の",
            "男女。絶望的な状況を前に、",
            "彼らはラボの脱出を試みる。",
            "",
            "――だが生き延びようとする者",
            "たちを現実が嘲り笑う。",
        ];
        let picture = screen(&rows, 760, 100, 32, 38, false);
        let hooked = "ラボに閉じ込められた9人の男女。絶望的な状況を前に、彼らはラボの脱出を試みる。\n――だが生き延びようとする者たちを現実が嘲り笑う。";
        let mut locator = Locator::new();
        // Seed a stale cached place at paragraph 2 (y = 252) to mimic the reported bug.
        locator.remember(&[[760.0, 252.0, 32.0, 1.0, 1.0, 0.0]]);
        // First, locate_known must NOT mark a skipped-top-paragraph hit as `complete`
        // (otherwise flow_overlay would stop searching and never run `locate()`!).
        if let Some(partial) = locator.locate_known(&picture, hooked) {
            assert!(!partial.complete, "locate_known skipping top paragraph must stay incomplete");
        }
        let found = locator.locate(&picture, hooked).unwrap();
        assert!(found.complete);
        assert!(found.chars[0].is_some(), "top paragraph must be matched");
        assert_at(&found, 0, 760.0, 100.0, 32.0);
    }

    #[test]
    fn follows_staggered_explicit_newline_rows_across_screen() {
        let (width, height) = (1280, 720);
        let size = 40usize;
        let mut ink = vec![0f32; width * height];
        for (text, x, y) in [
            ("――２０３０年　０９月　１６日", 160i32, 180i32),
            ("０６時　１９分――", 680i32, 240i32),
            ("鹿鳴市郊外の、科学研究施設", 240i32, 340i32),
        ] {
            let drawn = render(text, "Yu Gothic", size, width, height, x, y);
            ink.iter_mut().zip(drawn).for_each(|(a, b)| *a = a.max(b));
        }
        let data = ink.into_iter().map(|v| 28.0 + (245.0 - 28.0) * v / 255.0).collect();
        let picture = Gray { width, height, data };
        let hooked = "――2030年 09月 16日\n06時 19分――\n鹿鳴市郊外の、科学研究施設";
        let found = Locator::new().locate(&picture, hooked).unwrap();
        assert!(found.complete, "all staggered rows should be located: {found:?}");
        assert!(found.chars[2].is_some(), "first row should match");
        let row3_idx = hooked.chars().position(|c| c == '鹿').unwrap();
        assert!(found.chars[row3_idx].is_some(), "third staggered row should match");
    }

    #[test]
    fn high_contrast_lower_paragraphs_never_evict_top_paragraph_in_scan() {
        let rows = [
            "ラボに閉じ込められた９人の",
            "男女。絶望的な状況を前に、",
            "彼らはラボの脱出を試みる。",
            "",
            "――だが生き延びようとする者",
            "たちを現実が嘲り笑う。",
            "",
            "極限状態による疲労と心労が",
            "頂点に達し、死の臭いが漂う。",
            "",
            "『未来』を切り開くことは、",
            "できるのか？",
        ];
        let (width, height, size, leading, x0, y0) = (1280usize, 720usize, 28usize, 36i32, 720i32, 60i32);
        let ink = rows.iter().enumerate().fold(vec![0f32; width * height], |mut sum, (row, text)| {
            let drawn = render(text, "Yu Gothic", size, width, height, x0, y0 + row as i32 * leading);
            sum.iter_mut().zip(drawn).for_each(|(a, b)| *a = a.max(b));
            sum
        });
        // Brighter grey background behind paragraph 1 (lower contrast) and pitch black
        // behind paragraphs 2..4 (higher contrast), just like Root Double's Route Select.
        let data = ink
            .iter()
            .enumerate()
            .map(|(at, &v)| {
                let py = at / width;
                let bg = if py < 190 { 135.0 } else { 15.0 };
                bg + (245.0 - bg) * v / 255.0
            })
            .collect();
        let picture = Gray { width, height, data };
        let hooked = "ラボに閉じ込められた9人の男女。絶望的な状況を前に、彼らはラボの脱出を試みる。\n\n――だが生き延びようとする者たちを現実が嘲り笑う。\n\n極限状態による疲労と心労が頂点に達し、死の臭いが漂う。\n\n『未来』を切り開くことは、できるのか？";
        let found = Locator::new().locate(&picture, hooked).unwrap();
        assert!(found.complete);
        assert!(found.chars[0].is_some(), "top paragraph must not be evicted by higher-contrast lower paragraphs");
        assert_at(&found, 0, x0 as f32, y0 as f32, size as f32);
    }
}
