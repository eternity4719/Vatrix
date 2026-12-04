//! Raw-audio filter and meters for `scripts/experiment/audio_compare.sh`: the
//! shipped spectrum mirror next to seeded variants the format does not have,
//! measured before any change to it (GitHub issue #1).
//!
//! The band the mirror works on (164 Hz–10 kHz) is cut into segments on the
//! viewer's 8192-point grid, so a restore there and the desktop's 16384-point
//! scramble see the same edges. Every variant is a set of moves, each one a
//! carrier times a band limit, anchored at the first content sample like the
//! shipped mirror, so the restore may run on any frame grid:
//!
//! - `flip N`: N seeded segments, each turned upside down where it lies.
//!   `flip 1` is the shipped mirror (`selfcheck` compares the two).
//! - `perm N`: N seeded segments placed in a seeded order, each flipped or not
//!   by the seed.
//! - `none`: nothing moved, only the treble cut; the reference.
//!
//! Usage:
//!   audio_variants scramble <kind> <segments> <seed> <in.f32> <out.f32>
//!   audio_variants restore  <kind> <segments> <seed> <in.f32> <out.f32> <frame 8192|16384> <grid offset>
//!   audio_variants measure  <reference.f32> <plain.f32> <restored.f32>
//!   audio_variants leak     <reference.f32> <scrambled.f32>
//!   audio_variants selfcheck
//! Files are raw interleaved stereo f32le at 48 kHz.

use std::f64::consts::PI;

use vatrix_core::{SpectrumMirror, seed_from_text, seeded_permutation};

const RATE: f64 = 48_000.0;
const CHANNELS: usize = 2;
/// The shipped band, 164 Hz–10.17 kHz, in bins of the 8192-point grid.
const LOW: usize = 28;
const HIGH: usize = 1_708;
const CUT_HZ: usize = 9_700;
/// Narrowest segment, in 8192-point bins (~117 Hz).
const MIN_WIDTH: usize = 20;

/// One segment moved: `width` bins from `src` to `dst` (8192-point bins), turned over or not.
#[derive(Clone, Copy)]
struct Move {
    src: usize,
    dst: usize,
    width: usize,
    flip: bool,
}

impl Move {
    fn inverse(self) -> Self {
        Self {
            src: self.dst,
            dst: self.src,
            ..self
        }
    }
}

fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Segment starts over LOW..=HIGH, evenly spaced in log frequency, each cut
/// jittered by up to ±35 % of the spacing from the seed.
fn segments(count: usize, seed: u64) -> Vec<(usize, usize)> {
    let mut state = seed ^ 0x5EED_A0D1_0000_0001;
    let (low, high) = ((LOW as f64).ln(), ((HIGH + 1) as f64).ln());
    let step = (high - low) / count as f64;
    let mut cuts = vec![LOW];
    for i in 1..count {
        let jitter = (splitmix64(&mut state) % 1_000) as f64 / 1_000.0 * 0.7 - 0.35;
        let at = (low + step * (i as f64 + jitter)).exp().round() as usize;
        let at = at.max(cuts[i - 1] + MIN_WIDTH);
        cuts.push(at);
    }
    cuts.push(HIGH + 1);
    assert!(
        cuts.windows(2).all(|w| w[1] >= w[0] + MIN_WIDTH),
        "segments too narrow: {cuts:?}"
    );
    cuts.windows(2).map(|w| (w[0], w[1] - w[0])).collect()
}

fn plan(kind: &str, count: usize, seed: u64) -> Vec<Move> {
    match kind {
        "none" => Vec::new(),
        "flip" => segments(count, seed)
            .into_iter()
            .map(|(start, width)| Move {
                src: start,
                dst: start,
                width,
                flip: true,
            })
            .collect(),
        "perm" => {
            let parts = segments(count, seed);
            let order = seeded_permutation(count, seed ^ 0x0BAD_5EED);
            let mut state = seed ^ 0xF11F_F11F;
            let mut cursor = LOW;
            order
                .into_iter()
                .map(|i| {
                    let (src, width) = parts[i];
                    let dst = cursor;
                    cursor += width;
                    // A segment left where it was is always flipped, never in the clear.
                    Move {
                        src,
                        dst,
                        width,
                        flip: splitmix64(&mut state) & 1 == 1 || src == dst,
                    }
                })
                .collect()
        }
        other => panic!("unknown kind {other}"),
    }
}

/// Radix-2 complex FFT; `inverse` without the 1/N.
struct Fft {
    size: usize,
    reversed: Vec<usize>,
    cos: Vec<f64>,
    sin: Vec<f64>,
}

impl Fft {
    fn new(size: usize) -> Self {
        let bits = size.trailing_zeros();
        let angle = |i: usize| 2.0 * PI * i as f64 / size as f64;
        Self {
            size,
            reversed: (0..size)
                .map(|i| i.reverse_bits() >> (usize::BITS - bits))
                .collect(),
            cos: (0..size / 2).map(|i| angle(i).cos()).collect(),
            sin: (0..size / 2).map(|i| -angle(i).sin()).collect(),
        }
    }

    fn run(&self, re: &mut [f64], im: &mut [f64], inverse: bool) {
        let n = self.size;
        for i in 0..n {
            let j = self.reversed[i];
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let sign = if inverse { -1.0 } else { 1.0 };
        let mut len = 2;
        while len <= n {
            let (half, step) = (len / 2, n / len);
            for base in (0..n).step_by(len) {
                for k in 0..half {
                    let (wr, wi) = (self.cos[k * step], sign * self.sin[k * step]);
                    let (a, b) = (base + k, base + k + half);
                    let tr = re[b] * wr - im[b] * wi;
                    let ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            len *= 2;
        }
    }
}

/// Applies `moves` to one channel with sqrt-Hann frames at half overlap,
/// frames starting `offset` samples before the shipped grid. `cut_input`
/// drops the treble before moving (scramble), otherwise after (restore).
fn apply(input: &[f64], moves: &[Move], size: usize, offset: usize, cut_input: bool) -> Vec<f64> {
    let scale = size / 8_192;
    let hop = size / 2;
    let cut = (CUT_HZ * size + 24_000) / 48_000;
    let (low, high) = (LOW * scale, HIGH * scale);
    let fft = Fft::new(size);
    let window: Vec<f64> = (0..size)
        .map(|m| (PI * m as f64 / size as f64).sin())
        .collect();
    let mut output = vec![0.0; input.len()];
    let (mut re, mut im) = (vec![0.0; size], vec![0.0; size]);
    let (mut yr, mut yi) = (vec![0.0; size], vec![0.0; size]);
    let drop_treble = |re: &mut [f64], im: &mut [f64]| {
        re[cut..=size - cut].fill(0.0);
        im[cut..=size - cut].fill(0.0);
    };
    let mut start = -(hop as i64) - offset as i64;
    while start < input.len() as i64 {
        for m in 0..size {
            let at = start + m as i64;
            re[m] = if (0..input.len() as i64).contains(&at) {
                input[at as usize] * window[m]
            } else {
                0.0
            };
            im[m] = 0.0;
        }
        fft.run(&mut re, &mut im, false);
        if cut_input {
            drop_treble(&mut re, &mut im);
        }
        yr.copy_from_slice(&re);
        yi.copy_from_slice(&im);
        if !moves.is_empty() {
            yr[low..=high].fill(0.0);
            yi[low..=high].fill(0.0);
        }
        let t0 = start.rem_euclid(size as i64) as u64;
        for mv in moves {
            let (src, dst, width) = (mv.src * scale, mv.dst * scale, (mv.width - 1) * scale + 1);
            // Carrier in bins: the centre sum for a flip, the shift otherwise.
            let carrier = if mv.flip {
                (src + dst + width - 1) as i64
            } else {
                dst as i64 - src as i64
            };
            let turns = (carrier.rem_euclid(size as i64) as u64 * t0) % size as u64;
            let (s, c) = (2.0 * PI * turns as f64 / size as f64).sin_cos();
            for i in 0..width {
                let k = dst + i;
                let (xr, xi) = if mv.flip {
                    let j = src + width - 1 - i;
                    (re[j], -im[j])
                } else {
                    (re[src + i], im[src + i])
                };
                yr[k] = c * xr - s * xi;
                yi[k] = s * xr + c * xi;
            }
        }
        if !moves.is_empty() {
            for k in low..=high {
                yr[size - k] = yr[k];
                yi[size - k] = -yi[k];
            }
        }
        if !cut_input {
            drop_treble(&mut yr, &mut yi);
        }
        fft.run(&mut yr, &mut yi, true);
        for m in 0..size {
            let at = start + m as i64;
            if (0..input.len() as i64).contains(&at) {
                output[at as usize] += yr[m] * window[m] / size as f64;
            }
        }
        start += hop as i64;
    }
    output
}

fn read(path: &str) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

fn write(path: &str, samples: &[f32]) {
    let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    std::fs::write(path, bytes).unwrap_or_else(|e| panic!("{path}: {e}"));
}

fn split(interleaved: &[f32]) -> Vec<Vec<f64>> {
    (0..CHANNELS)
        .map(|c| {
            interleaved
                .iter()
                .skip(c)
                .step_by(CHANNELS)
                .map(|&s| f64::from(s))
                .collect()
        })
        .collect()
}

fn join(channels: &[Vec<f64>]) -> Vec<f32> {
    (0..channels[0].len())
        .flat_map(|n| channels.iter().map(move |ch| ch[n] as f32))
        .collect()
}

fn transform(args: &[String], restore: bool) {
    let (kind, count) = (
        args[2].as_str(),
        args[3].parse::<usize>().expect("segments"),
    );
    let seed = seed_from_text(&args[4]);
    let moves = plan(kind, count.max(1), seed);
    let (size, offset) = if restore {
        (
            args[7].parse().expect("frame"),
            args[8].parse().expect("offset"),
        )
    } else {
        (16_384, 0)
    };
    let moves: Vec<Move> = if restore {
        moves.into_iter().map(Move::inverse).collect()
    } else {
        moves
    };
    let channels: Vec<Vec<f64>> = split(&read(&args[5]))
        .iter()
        .map(|ch| apply(ch, &moves, size, offset, !restore))
        .collect();
    write(&args[6], &join(&channels));
}

/// Mono mix, aligned to `reference` by the lag (±3000 samples) with the
/// highest correlation over a 4 s stretch; both trimmed to the overlap and
/// stripped of their first and last second.
fn aligned(reference: &[f32], other: &[f32]) -> (Vec<Vec<f64>>, Vec<Vec<f64>>, i64) {
    let (r, o) = (split(reference), split(other));
    let mono = |chs: &[Vec<f64>], n: usize| chs.iter().map(|c| c[n]).sum::<f64>();
    let probe = 48_000..48_000 + 192_000;
    let lag = (-3_000i64..=3_000)
        .max_by(|&a, &b| {
            let score = |lag: i64| {
                probe
                    .clone()
                    .filter_map(|n| {
                        let m = n as i64 + lag;
                        (0..o[0].len() as i64)
                            .contains(&m)
                            .then(|| mono(&r, n) * mono(&o, m as usize))
                    })
                    .sum::<f64>()
            };
            score(a).total_cmp(&score(b))
        })
        .unwrap();
    let len = (r[0].len() as i64).min(o[0].len() as i64 - lag) as usize;
    let range = 48_000..len - 48_000;
    let take = |chs: &[Vec<f64>], shift: i64| {
        chs.iter()
            .map(|c| {
                range
                    .clone()
                    .map(|n| c[(n as i64 + shift) as usize])
                    .collect()
            })
            .collect::<Vec<Vec<f64>>>()
    };
    (take(&r, 0), take(&o, lag), lag)
}

/// Third-octave bands from 160 Hz to the treble cut.
fn bands() -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let mut centre = 200.0f64;
    while centre * 2f64.powf(1.0 / 6.0) <= CUT_HZ as f64 {
        out.push((centre / 2f64.powf(1.0 / 6.0), centre * 2f64.powf(1.0 / 6.0)));
        centre *= 2f64.powf(1.0 / 3.0);
    }
    out
}

/// Per band, signal power over the power of the difference, summed over all frames and channels.
fn band_snr(reference: &[Vec<f64>], test: &[Vec<f64>]) -> Vec<f64> {
    let size = 4_096;
    let fft = Fft::new(size);
    let window: Vec<f64> = (0..size)
        .map(|m| 0.5 - 0.5 * (2.0 * PI * m as f64 / size as f64).cos())
        .collect();
    let bands = bands();
    let (mut signal, mut error) = (vec![0.0; bands.len()], vec![0.0; bands.len()]);
    for (r, t) in reference.iter().zip(test) {
        for start in (0..r.len().saturating_sub(size)).step_by(size / 2) {
            let (mut re, mut im) = (vec![0.0; size], vec![0.0; size]);
            let (mut er, mut ei) = (vec![0.0; size], vec![0.0; size]);
            for m in 0..size {
                re[m] = r[start + m] * window[m];
                er[m] = (r[start + m] - t[start + m]) * window[m];
            }
            fft.run(&mut re, &mut im, false);
            fft.run(&mut er, &mut ei, false);
            for (b, &(lo, hi)) in bands.iter().enumerate() {
                let (k0, k1) = (
                    (lo * size as f64 / RATE).ceil() as usize,
                    (hi * size as f64 / RATE).floor() as usize,
                );
                for k in k0..=k1 {
                    signal[b] += re[k] * re[k] + im[k] * im[k];
                    error[b] += er[k] * er[k] + ei[k] * ei[k];
                }
            }
        }
    }
    signal
        .iter()
        .zip(&error)
        .map(|(s, e)| 10.0 * (s / e).log10())
        .collect()
}

fn snr(reference: &[Vec<f64>], test: &[Vec<f64>]) -> f64 {
    let (mut signal, mut error) = (0.0, 0.0);
    for (r, t) in reference.iter().zip(test) {
        for (a, b) in r.iter().zip(t) {
            signal += a * a;
            error += (a - b) * (a - b);
        }
    }
    10.0 * (signal / error).log10()
}

/// Prints `snr_plain snr_restored worst_drop_db worst_band_hz mean_drop_db lag_plain lag_restored`.
fn measure(args: &[String]) {
    let reference = read(&args[2]);
    let (rp, plain, lag_plain) = aligned(&reference, &read(&args[3]));
    let (rt, restored, lag_restored) = aligned(&reference, &read(&args[4]));
    let (bp, bt) = (band_snr(&rp, &plain), band_snr(&rt, &restored));
    let drops: Vec<f64> = bp.iter().zip(&bt).map(|(p, t)| p - t).collect();
    let (worst, drop) = drops
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .unwrap();
    let (lo, hi) = bands()[worst];
    println!(
        "{:.2} {:.2} {:.2} {:.0} {:.2} {} {}",
        snr(&rp, &plain),
        snr(&rt, &restored),
        drop,
        (lo * hi).sqrt(),
        drops.iter().sum::<f64>() / drops.len() as f64,
        lag_plain,
        lag_restored
    );
}

/// How much of the source's spectral shape survives in the scrambled track:
/// per 20 ms frame, log energy in 16 log-spaced bands minus the frame's mean
/// (overall loudness removed), correlated band by band over time between the
/// source and the scrambled track, averaged. 1 = same shape, ~0 = unrelated.
fn leak(args: &[String]) {
    let mono = |path: &str| -> Vec<f64> {
        split(&read(path))
            .iter()
            .fold(None::<Vec<f64>>, |acc, ch| match acc {
                None => Some(ch.clone()),
                Some(mut a) => {
                    a.iter_mut().zip(ch).for_each(|(x, y)| *x += y);
                    Some(a)
                }
            })
            .unwrap()
    };
    let (source, scrambled) = (mono(&args[2]), mono(&args[3]));
    let size = 1_024;
    let fft = Fft::new(size);
    let window: Vec<f64> = (0..size)
        .map(|m| 0.5 - 0.5 * (2.0 * PI * m as f64 / size as f64).cos())
        .collect();
    let count = 16;
    let edges: Vec<usize> = (0..=count)
        .map(|i| {
            let hz = 164.0 * (CUT_HZ as f64 / 164.0).powf(i as f64 / count as f64);
            (hz * size as f64 / RATE).round() as usize
        })
        .collect();
    // Frames pair up by time; silence in the source (where the shape is noise) is skipped.
    let len = source.len().min(scrambled.len());
    let mut pairs: Vec<(Vec<f64>, Vec<f64>)> = Vec::new();
    for start in (0..len.saturating_sub(size)).step_by(960) {
        let profile = |signal: &[f64]| -> (f64, Vec<f64>) {
            let (mut re, mut im) = (vec![0.0; size], vec![0.0; size]);
            for m in 0..size {
                re[m] = signal[start + m] * window[m];
            }
            fft.run(&mut re, &mut im, false);
            let energy: Vec<f64> = edges
                .windows(2)
                .map(|w| {
                    (w[0]..w[1])
                        .map(|k| re[k] * re[k] + im[k] * im[k])
                        .sum::<f64>()
                })
                .collect();
            let logs: Vec<f64> = energy.iter().map(|e| (e + 1e-12).ln()).collect();
            let mean = logs.iter().sum::<f64>() / count as f64;
            (energy.iter().sum(), logs.iter().map(|l| l - mean).collect())
        };
        let (loud, a) = profile(&source);
        if loud > 1e-3 {
            pairs.push((a, profile(&scrambled).1));
        }
    }
    let correlations: Vec<f64> = (0..count)
        .map(|b| {
            let n = pairs.len() as f64;
            let (ma, mb) = (
                pairs.iter().map(|p| p.0[b]).sum::<f64>() / n,
                pairs.iter().map(|p| p.1[b]).sum::<f64>() / n,
            );
            let (mut ab, mut aa, mut bb) = (0.0, 0.0, 0.0);
            for (a, s) in &pairs {
                let (x, y) = (a[b] - ma, s[b] - mb);
                ab += x * y;
                aa += x * x;
                bb += y * y;
            }
            ab / (aa * bb).sqrt()
        })
        .collect();
    println!("{:.3}", correlations.iter().sum::<f64>() / count as f64);
}

/// `flip 1` against the shipped scrambling mirror on broadband noise.
fn selfcheck() {
    let mut state = 7u64;
    let noise: Vec<f32> = (0..CHANNELS * 200_000)
        .map(|_| ((splitmix64(&mut state) >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 0.5)
        .collect();
    let mut shipped = Vec::new();
    let mut mirror = SpectrumMirror::scrambling(CHANNELS).unwrap();
    mirror.process(&noise, &mut shipped).unwrap();
    mirror.finish(&mut shipped);
    let moves = plan("flip", 1, 0);
    let ours = join(
        &split(&noise)
            .iter()
            .map(|ch| apply(ch, &moves, 16_384, 0, true))
            .collect::<Vec<_>>(),
    );
    let (a, b) = (split(&shipped), split(&ours));
    println!("flip 1 vs shipped mirror: {:.1} dB", snr(&a, &b));
    for (kind, count) in [("flip", 1), ("flip", 4), ("perm", 8)] {
        let moves = plan(kind, count, seed_from_text("vatrix"));
        let back: Vec<Move> = moves.iter().map(|m| m.inverse()).collect();
        let channels = split(&noise);
        let reference: Vec<Vec<f64>> = channels
            .iter()
            .map(|ch| apply(ch, &[], 16_384, 0, true))
            .collect();
        let restored: Vec<Vec<f64>> = channels
            .iter()
            .map(|ch| {
                apply(
                    &apply(ch, &moves, 16_384, 0, true),
                    &back,
                    8_192,
                    3_001,
                    false,
                )
            })
            .collect();
        let trim = |chs: &[Vec<f64>]| -> Vec<Vec<f64>> {
            chs.iter().map(|c| c[20_000..180_000].to_vec()).collect()
        };
        println!(
            "{kind} {count} round trip, 8192 grid shifted: {:.1} dB",
            snr(&trim(&reference), &trim(&restored))
        );
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("scramble") if args.len() == 7 => transform(&args, false),
        Some("restore") if args.len() == 9 => transform(&args, true),
        Some("measure") if args.len() == 5 => measure(&args),
        Some("leak") if args.len() == 4 => leak(&args),
        Some("selfcheck") => selfcheck(),
        Some("segments") => {
            let moves = plan(&args[2], args[3].parse().unwrap(), seed_from_text(&args[4]));
            for m in moves {
                let hz = |bin: usize| bin as f64 * RATE / 8_192.0;
                println!(
                    "{:>6.0}-{:<6.0} Hz -> {:>6.0} Hz{}",
                    hz(m.src),
                    hz(m.src + m.width - 1),
                    hz(m.dst),
                    if m.flip { " flipped" } else { "" }
                );
            }
        }
        _ => {
            eprintln!("see the header of examples/audio_variants.rs for usage");
            std::process::exit(2);
        }
    }
}
