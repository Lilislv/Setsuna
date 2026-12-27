// Runs the locator on a folder of scenes: N.gray (w,h as u32 LE + bytes) and N.txt
// (text on the first line, then "index x y" lines, then "size").
use std::time::Instant;
use text_locator::{Gray, Locator};
fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|f| f.path()).filter(|p| p.extension().is_some_and(|e| e == "gray")).collect();
    files.sort();
    // Every n-th scene only, for a quick look.
    let step = std::env::args().nth(2).map_or(1, |n| n.parse().unwrap());
    let files: Vec<_> = files.into_iter().step_by(step).collect();
    let mut scores = Vec::new();
    let (mut good, mut wrong, mut missed, mut worst, mut time) = (0, 0, 0, 0f32, 0f32);
    for file in &files {
        let raw = std::fs::read(file).unwrap();
        let n = |a: usize| u32::from_le_bytes(raw[a..a + 4].try_into().unwrap()) as usize;
        let (w, h) = (n(0), n(4));
        let picture = Gray { width: w, height: h, data: raw[8..].iter().map(|v| *v as f32).collect() };
        let info = std::fs::read_to_string(file.with_extension("txt")).unwrap();
        let mut lines = info.lines();
        let text = &lines.next().unwrap().replace("\\n", "\n");
        let size: f32 = lines.next().unwrap().parse().unwrap();
        let expected: Vec<(usize, f32, f32)> = lines.map(|l| { let v: Vec<f32> = l.split(' ').map(|v| v.parse().unwrap()).collect(); (v[0] as usize, v[1], v[2]) }).collect();
        let started = Instant::now();
        let found = Locator::new().locate(&picture, text);
        let took = started.elapsed().as_secs_f32() * 1000.0;
        time += took; worst = worst.max(took);
        let name = file.file_stem().unwrap().to_string_lossy().to_string();
        match found {
            None => { if expected.is_empty() { good += 1 } else { missed += 1; println!("MISS {name} {text}") } }
            Some(found) => {
                let off = expected.iter().filter(|(i, x, y)| !found.chars[*i].is_some_and(|r| (r.x - x).abs() < size * 0.35 && (r.y - y).abs() < size * 0.35)).count();
                if !expected.is_empty() && off == 0 { good += 1; scores.push(found.score) } else { wrong += 1; println!("WRONG {name} off {off}/{} score {:.2} complete {} {text}", expected.len(), found.score, found.complete) }
            }
        }
    }
    scores.sort_by(f32::total_cmp);
    println!("lowest good scores {:.2?}", &scores[..scores.len().min(14)]);
    println!("good {good} wrong {wrong} missed {missed} of {} | mean {:.0} ms worst {:.0} ms", files.len(), time / files.len() as f32, worst);
}
