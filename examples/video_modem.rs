//! How many bits a picture of data blocks keeps through a video platform's
//! transcode, for `scripts/experiment/video_modem_compare.sh`: the question
//! behind carrying a compressed, encrypted video as a modem signal instead of
//! shuffling tiles.
//!
//! The probe is 1920×1080 4:2:0 frames tiled with `block`-pixel squares; in
//! each square the luma and both chroma planes (half size, 4:2:0) take one of
//! `levels` evenly spaced values, drawn independently per frame from the seed,
//! so nothing repeats between frames: the encrypted stream would not either.
//! `measure` regenerates the symbols, averages each received square (a pixel
//! in from its edge when it is big enough) and reports, per plane, the mutual
//! information between sent level and received average (bits a good code
//! could carry per square) and the error rate of a nearest-level decision.
//!
//! Usage (raw yuv420p 1920×1080 on stdout / stdin):
//!   video_modem gen     <block, even> <levels ≥ 2> <frames> <seed>
//!   video_modem measure <block> <levels> <frames> <seed>
//! `measure` prints `Y:<bits>,<error> U:… V:… <Mbps at 30 fps, all planes> <Mbps luma only>`.

use std::io::{BufWriter, Read, Write};

use vatrix_core::seed_from_text;

#[path = "common/rng.rs"]
mod rng;
use rng::splitmix64;

const WIDTH: usize = 1920;
const HEIGHT: usize = 1080;
const FPS: f64 = 30.0;
/// Limited range: luma 16–235, chroma 16–240.
const RANGES: [(f64, f64); 3] = [(16.0, 235.0), (16.0, 240.0), (16.0, 240.0)];

struct Probe {
    block: usize,
    levels: usize,
    seed: u64,
    columns: usize,
    rows: usize,
}

impl Probe {
    fn new(block: usize, levels: usize, seed: u64) -> Self {
        assert!(block >= 2 && block % 2 == 0, "block must be even");
        assert!(levels >= 2, "at least two levels");
        Self {
            block,
            levels,
            seed,
            columns: WIDTH / block,
            rows: HEIGHT / block,
        }
    }

    fn value(&self, plane: usize, level: usize) -> f64 {
        let (lo, hi) = RANGES[plane];
        lo + (hi - lo) * level as f64 / (self.levels - 1) as f64
    }

    /// Per plane, per square in raster order: the level sent in `frame`.
    fn symbols(&self, frame: usize) -> [Vec<usize>; 3] {
        let mut state = self.seed ^ (frame as u64).wrapping_mul(0xD1B5_4A32_D192_ED03);
        let count = self.columns * self.rows;
        std::array::from_fn(|_| {
            (0..count)
                .map(|_| (splitmix64(&mut state) % self.levels as u64) as usize)
                .collect()
        })
    }

    /// The planes' (offset in the frame, width, height, square size).
    fn planes(&self) -> [(usize, usize, usize, usize); 3] {
        let (cw, ch) = (WIDTH / 2, HEIGHT / 2);
        [
            (0, WIDTH, HEIGHT, self.block),
            (WIDTH * HEIGHT, cw, ch, self.block / 2),
            (WIDTH * HEIGHT + cw * ch, cw, ch, self.block / 2),
        ]
    }

    fn frame(&self, frame: usize, out: &mut [u8]) {
        out[..WIDTH * HEIGHT].fill(126);
        out[WIDTH * HEIGHT..].fill(128);
        let symbols = self.symbols(frame);
        for (p, &(offset, width, _, size)) in self.planes().iter().enumerate() {
            for (i, &level) in symbols[p].iter().enumerate() {
                let value = self.value(p, level).round() as u8;
                let (x0, y0) = ((i % self.columns) * size, (i / self.columns) * size);
                for y in y0..y0 + size {
                    let row = offset + y * width;
                    out[row + x0..row + x0 + size].fill(value);
                }
            }
        }
    }
}

/// Mutual information (bits) of a joint histogram `counts[level][bin]`.
fn mutual_information(counts: &[Vec<u64>]) -> f64 {
    let total: u64 = counts.iter().flatten().sum();
    let bins = counts[0].len();
    let column: Vec<u64> = (0..bins)
        .map(|b| counts.iter().map(|c| c[b]).sum())
        .collect();
    let mut bits = 0.0;
    for row in counts {
        let row_total: u64 = row.iter().sum();
        for (b, &n) in row.iter().enumerate() {
            if n > 0 {
                let joint = n as f64 / total as f64;
                bits += joint
                    * (joint / (row_total as f64 / total as f64 * column[b] as f64 / total as f64))
                        .log2();
            }
        }
    }
    bits
}

/// Error rate of deciding each bin for the level whose received mean is nearest.
fn decision_error(counts: &[Vec<u64>]) -> f64 {
    let means: Vec<f64> = counts
        .iter()
        .map(|row| {
            let n: u64 = row.iter().sum();
            row.iter()
                .enumerate()
                .map(|(b, &c)| b as f64 * c as f64)
                .sum::<f64>()
                / n as f64
        })
        .collect();
    let (mut wrong, mut total) = (0u64, 0u64);
    for (level, row) in counts.iter().enumerate() {
        for (b, &n) in row.iter().enumerate() {
            let decided = (0..means.len())
                .min_by(|&x, &y| {
                    (means[x] - b as f64)
                        .abs()
                        .total_cmp(&(means[y] - b as f64).abs())
                })
                .unwrap();
            total += n;
            if decided != level {
                wrong += n;
            }
        }
    }
    wrong as f64 / total as f64
}

fn measure(probe: &Probe, frames: usize) {
    let frame_len = WIDTH * HEIGHT * 3 / 2;
    let mut buffer = vec![0u8; frame_len];
    let mut stdin = std::io::stdin().lock();
    let mut counts = vec![vec![vec![0u64; 256]; probe.levels]; 3];
    let mut seen = 0;
    for frame in 0..frames {
        if stdin.read_exact(&mut buffer).is_err() {
            break;
        }
        seen += 1;
        let symbols = probe.symbols(frame);
        for (p, &(offset, width, _, size)) in probe.planes().iter().enumerate() {
            let inset = usize::from(size >= 6);
            let area = ((size - 2 * inset) * (size - 2 * inset)) as f64;
            for (i, &level) in symbols[p].iter().enumerate() {
                let (x0, y0) = ((i % probe.columns) * size, (i / probe.columns) * size);
                let mut sum = 0u64;
                for y in y0 + inset..y0 + size - inset {
                    let row = offset + y * width;
                    sum += buffer[row + x0 + inset..row + x0 + size - inset]
                        .iter()
                        .map(|&v| u64::from(v))
                        .sum::<u64>();
                }
                let bin = ((sum as f64 / area) as usize).min(255);
                counts[p][level][bin] += 1;
            }
        }
    }
    assert!(seen > 0, "no frames on stdin");
    let squares = (probe.columns * probe.rows) as f64;
    let bits: Vec<f64> = counts.iter().map(|c| mutual_information(c)).collect();
    let mbps = |planes: &[f64]| planes.iter().sum::<f64>() * squares * FPS / 1e6;
    for (name, (c, b)) in ["Y", "U", "V"].iter().zip(counts.iter().zip(&bits)) {
        print!("{name}:{b:.3},{:.4} ", decision_error(c));
    }
    println!("{:.2} {:.2}", mbps(&bits), mbps(&bits[..1]));
    if seen < frames {
        eprintln!("only {seen} of {frames} frames arrived");
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 6 {
        eprintln!("see the header of examples/video_modem.rs for usage");
        std::process::exit(2);
    }
    let number = |i: usize| args[i].parse::<usize>().expect("a whole number");
    let probe = Probe::new(number(2), number(3), seed_from_text(&args[5]));
    let frames = number(4);
    match args[1].as_str() {
        "gen" => {
            let mut out = BufWriter::new(std::io::stdout().lock());
            let mut buffer = vec![0u8; WIDTH * HEIGHT * 3 / 2];
            for frame in 0..frames {
                probe.frame(frame, &mut buffer);
                if out.write_all(&buffer).is_err() {
                    return;
                }
            }
        }
        "measure" => measure(&probe, frames),
        _ => {
            eprintln!("see the header of examples/video_modem.rs for usage");
            std::process::exit(2);
        }
    }
}
