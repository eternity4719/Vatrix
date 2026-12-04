//! Shared by the audio experiments (`audio_variants`, `audio_modem`): raw
//! interleaved stereo f32le at 48 kHz, a radix-2 FFT and splitmix64.

use std::f64::consts::PI;

pub const RATE: f64 = 48_000.0;
pub const CHANNELS: usize = 2;

pub fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Radix-2 complex FFT; `inverse` without the 1/N.
pub struct Fft {
    size: usize,
    reversed: Vec<usize>,
    cos: Vec<f64>,
    sin: Vec<f64>,
}

impl Fft {
    pub fn new(size: usize) -> Self {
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

    pub fn run(&self, re: &mut [f64], im: &mut [f64], inverse: bool) {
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

pub fn read(path: &str) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

pub fn write(path: &str, samples: &[f32]) {
    let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    std::fs::write(path, bytes).unwrap_or_else(|e| panic!("{path}: {e}"));
}

pub fn split(interleaved: &[f32]) -> Vec<Vec<f64>> {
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

pub fn join(channels: &[Vec<f64>]) -> Vec<f32> {
    (0..channels[0].len())
        .flat_map(|n| channels.iter().map(move |ch| ch[n] as f32))
        .collect()
}
