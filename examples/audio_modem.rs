//! How many bits a data signal keeps through a video platform's audio
//! transcode, for `scripts/experiment/modem_compare.sh`: the question behind
//! replacing the spectrum mirror with a compressed, encrypted track carried as
//! a modem signal (GitHub issue #1 follow-up).
//!
//! The probe is plain OFDM, independent per channel: symbols of `size`
//! samples plus a quarter-length cyclic prefix, carriers from 300 Hz to 20 kHz,
//! each carrier active with probability `density` and then sent at unit
//! amplitude with a random phase. `measure` regenerates the same symbols from
//! the seed, aligns the received track, estimates each carrier's gain and
//! measures the noise left around it. Nothing is decoded: the rates are
//! estimates from those SNRs, see `measure`.
//!
//! Usage:
//!   audio_modem gen     <size 512|1024|2048> <density 0–1> <seconds> <seed> <out.f32>
//!   audio_modem measure <size> <density> <seconds> <seed> <received.f32>
//! Files are raw interleaved stereo f32le at 48 kHz.

use std::f64::consts::PI;

use vatrix_core::seed_from_text;

#[path = "common/audio.rs"]
mod common;
#[path = "common/rng.rs"]
mod rng;
use common::{CHANNELS, Fft, RATE, join, read, split, write};
use rng::splitmix64;

const LOW_HZ: f64 = 300.0;
const HIGH_HZ: f64 = 20_000.0;
/// Overall level, -20 dBFS RMS: OFDM peaks run ~4× RMS, so no clipping in s16.
const RMS: f64 = 0.1;
/// Gap to capacity of a practical code (LDPC-class at moderate block length).
const GAP_DB: f64 = 4.0;

struct Probe {
    size: usize,
    prefix: usize,
    low: usize,
    high: usize,
    /// Per channel, per symbol, per carrier in low..=high: the sent value, None when silent.
    symbols: Vec<Vec<Vec<Option<(f64, f64)>>>>,
}

impl Probe {
    fn new(size: usize, density: f64, seconds: f64, seed: u64) -> Self {
        let prefix = size / 4;
        let count = (seconds * RATE / (size + prefix) as f64) as usize;
        let bin = |hz: f64| (hz * size as f64 / RATE).round() as usize;
        let (low, high) = (bin(LOW_HZ), bin(HIGH_HZ));
        let mut state = seed;
        let symbols = (0..CHANNELS)
            .map(|_| {
                (0..count)
                    .map(|_| {
                        (low..=high)
                            .map(|_| {
                                let on =
                                    (splitmix64(&mut state) >> 11) as f64 / (1u64 << 53) as f64;
                                let phase =
                                    (splitmix64(&mut state) >> 11) as f64 / (1u64 << 53) as f64;
                                let angle = 2.0 * PI * phase;
                                (on < density).then(|| (angle.cos(), angle.sin()))
                            })
                            .collect()
                    })
                    .collect()
            })
            .collect();
        Self {
            size,
            prefix,
            low,
            high,
            symbols,
        }
    }

    fn period(&self) -> usize {
        self.size + self.prefix
    }

    fn signal(&self) -> Vec<Vec<f64>> {
        let n = self.size;
        let fft = Fft::new(n);
        let mut channels: Vec<Vec<f64>> = self
            .symbols
            .iter()
            .map(|symbols| {
                let mut out = Vec::with_capacity(symbols.len() * self.period());
                for carriers in symbols {
                    let (mut re, mut im) = (vec![0.0; n], vec![0.0; n]);
                    for (i, value) in carriers.iter().enumerate() {
                        if let Some((r, q)) = *value {
                            let k = self.low + i;
                            (re[k], im[k]) = (r, q);
                            (re[n - k], im[n - k]) = (r, -q);
                        }
                    }
                    fft.run(&mut re, &mut im, true);
                    out.extend_from_slice(&re[n - self.prefix..]);
                    out.extend_from_slice(&re);
                }
                out
            })
            .collect();
        let power = channels.iter().flatten().map(|s| s * s).sum::<f64>()
            / channels.iter().map(Vec::len).sum::<usize>() as f64;
        let gain = RMS / power.sqrt();
        channels.iter_mut().flatten().for_each(|s| *s *= gain);
        channels
    }
}

/// Lag (±3000 samples) of `received` against `sent`, by mono correlation over 4 s from 1 s in.
fn lag(sent: &[Vec<f64>], received: &[Vec<f64>]) -> i64 {
    let mono = |chs: &[Vec<f64>], n: usize| {
        chs.iter()
            .map(|c| c.get(n).copied().unwrap_or(0.0))
            .sum::<f64>()
    };
    let probe = 48_000..48_000 + 192_000;
    (-3_000i64..=3_000)
        .max_by(|&a, &b| {
            let score = |lag: i64| {
                probe
                    .clone()
                    .map(|n| {
                        let m = n as i64 + lag;
                        if m < 0 {
                            0.0
                        } else {
                            mono(sent, n) * mono(received, m as usize)
                        }
                    })
                    .sum::<f64>()
            };
            score(a).total_cmp(&score(b))
        })
        .unwrap()
}

fn binary_entropy(p: f64) -> f64 {
    if p <= 0.0 || p >= 1.0 {
        return 0.0;
    }
    -p * p.log2() - (1.0 - p) * (1.0 - p).log2()
}

/// Prints `lag shannon_kbps practical_kbps on_off_error` then per band
/// `band:median_snr_db`. Rates are per second over both channels:
/// active carriers carry log2(1 + SNR/gap) bits each (gap 0 dB for Shannon,
/// GAP_DB for practical); when only some carriers are active, which ones also
/// carries information, H(density) − H(on/off error) per carrier.
fn measure(probe: &Probe, density: f64, received: &[f32]) {
    let sent = probe.signal();
    let received = split(received);
    let lag = lag(&sent, &received);
    let n = probe.size;
    let fft = Fft::new(n);
    let carriers = probe.high - probe.low + 1;
    // A second at each end is left out. The level the probe was scaled to
    // needs no undoing: the per-carrier gain estimate absorbs it.
    let skip = (RATE / probe.period() as f64).ceil() as usize;
    let mut snr = vec![vec![0.0; carriers]; CHANNELS];
    let mut errors = 0usize;
    let mut decisions = 0usize;
    for (c, symbols) in probe.symbols.iter().enumerate() {
        let used = &symbols[skip..symbols.len() - skip];
        let spectra: Vec<(Vec<f64>, Vec<f64>)> = (skip..symbols.len() - skip)
            .map(|s| {
                let start = s * probe.period() + probe.prefix;
                let (mut re, mut im) = (vec![0.0; n], vec![0.0; n]);
                for m in 0..n {
                    let at = start as i64 + m as i64 + lag;
                    re[m] = if at >= 0 {
                        received[c].get(at as usize).copied().unwrap_or(0.0)
                    } else {
                        0.0
                    };
                }
                fft.run(&mut re, &mut im, false);
                (re, im)
            })
            .collect();
        for i in 0..carriers {
            let k = probe.low + i;
            // Least-squares gain over the active symbols.
            let (mut hr, mut hi, mut norm) = (0.0, 0.0, 0.0);
            for (carriers, (re, im)) in used.iter().zip(&spectra) {
                if let Some((xr, xi)) = carriers[i] {
                    hr += re[k] * xr + im[k] * xi;
                    hi += im[k] * xr - re[k] * xi;
                    norm += xr * xr + xi * xi;
                }
            }
            if norm == 0.0 {
                continue;
            }
            let (hr, hi) = (hr / norm, hi / norm);
            let (mut signal, mut noise) = (0.0, 0.0);
            let level = hr * hr + hi * hi;
            for (carriers, (re, im)) in used.iter().zip(&spectra) {
                let energy = re[k] * re[k] + im[k] * im[k];
                match carriers[i] {
                    Some((xr, xi)) => {
                        let (er, ei) = (re[k] - (hr * xr - hi * xi), im[k] - (hr * xi + hi * xr));
                        signal += level;
                        noise += er * er + ei * ei;
                        errors += usize::from(energy < level / 4.0);
                    }
                    None => errors += usize::from(energy >= level / 4.0),
                }
                decisions += 1;
            }
            snr[c][i] = signal / noise;
        }
    }
    let on_off_error = errors as f64 / decisions as f64;
    let symbol_rate = RATE / probe.period() as f64;
    let index_bits = if density < 1.0 {
        (binary_entropy(density) - binary_entropy(on_off_error)).max(0.0)
    } else {
        0.0
    };
    let rate = |gap_db: f64| {
        let gap = 10f64.powf(gap_db / 10.0);
        snr.iter()
            .flatten()
            .map(|s| density * (1.0 + s / gap).log2() + index_bits)
            .sum::<f64>()
            * symbol_rate
            / 1_000.0
    };
    print!(
        "{lag} {:.1} {:.1} {:.4}",
        rate(0.0),
        rate(GAP_DB),
        on_off_error
    );
    for (lo, hi) in [
        (300.0, 1_000.0),
        (1_000.0, 2_000.0),
        (2_000.0, 4_000.0),
        (4_000.0, 8_000.0),
        (8_000.0, 12_000.0),
        (12_000.0, 16_000.0),
        (16_000.0, 20_000.0),
    ] {
        let mut values: Vec<f64> = snr
            .iter()
            .flat_map(|ch| {
                ch.iter().enumerate().filter_map(move |(i, s)| {
                    let hz = (probe.low + i) as f64 * RATE / n as f64;
                    (lo..hi).contains(&hz).then_some(10.0 * s.log10())
                })
            })
            .collect();
        values.sort_by(f64::total_cmp);
        print!(" {:.0}k:{:.1}", lo / 1_000.0, values[values.len() / 2]);
    }
    println!();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 7 {
        eprintln!("see the header of examples/audio_modem.rs for usage");
        std::process::exit(2);
    }
    let size: usize = args[2].parse().expect("size");
    let density: f64 = args[3].parse().expect("density");
    let seconds: f64 = args[4].parse().expect("seconds");
    let probe = Probe::new(size, density, seconds, seed_from_text(&args[5]));
    match args[1].as_str() {
        "gen" => write(&args[6], &join(&probe.signal())),
        "measure" => measure(&probe, density, &read(&args[6])),
        _ => {
            eprintln!("see the header of examples/audio_modem.rs for usage");
            std::process::exit(2);
        }
    }
}
