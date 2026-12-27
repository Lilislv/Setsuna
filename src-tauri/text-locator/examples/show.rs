// Runs the locator on every scene of a folder with one Locator, in name order,
// and prints the rows it found. The scene format is the one of `scenes`.
use text_locator::{Gray, Locator};
fn main() {
    let mut files: Vec<_> = std::fs::read_dir(std::env::args().nth(1).unwrap()).unwrap().flatten().map(|f| f.path()).filter(|p| p.extension().is_some_and(|e| e == "gray")).collect();
    files.sort();
    let mut kept = Locator::new();
    for file in files {
        let raw = std::fs::read(&file).unwrap();
        let n = |a: usize| u32::from_le_bytes(raw[a..a + 4].try_into().unwrap()) as usize;
        let picture = Gray { width: n(0), height: n(4), data: raw[8..].iter().map(|v| *v as f32).collect() };
        let info = std::fs::read_to_string(file.with_extension("txt")).unwrap();
        let text: Vec<char> = info.lines().next().unwrap().replace("\\n", "\n").chars().collect();
        for (name, locator) in [("new", &mut Locator::new()), ("kept", &mut kept)] {
            let started = std::time::Instant::now();
            let found = locator.locate(&picture, &text.iter().collect::<String>());
            println!("{} {name} {:.0} ms", file.file_stem().unwrap().to_string_lossy(), started.elapsed().as_secs_f32() * 1000.0);
            let Some(found) = found else { println!("  nothing"); continue };
            println!("  score {:.2} complete {}", found.score, found.complete);
            let mut row = f32::MIN;
            for (ch, rect) in text.iter().zip(&found.chars) {
                let Some(rect) = rect else { continue };
                if rect.y != row { row = rect.y; print!("\n  {:4.0},{:4.0} size {:.1}: ", rect.x, rect.y, rect.height); }
                print!("{ch}");
            }
            println!("\n");
        }
    }
}
