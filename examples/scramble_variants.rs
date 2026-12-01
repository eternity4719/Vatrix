//! Raw-frame filter for `scripts/experiment/scramble_compare.sh`: the shipped
//! scramble plus two variants the format does not have, measured before any
//! change to it.
//!
//! - `mirror` margins: each block's margin reflects its own tile instead of
//!   carrying the neighbours' pixels (which also tells anyone which tiles meet).
//! - `rotate`: every block, margin included, in one of eight orientations
//!   (rotations and flips) picked from the seed; blocks are square, so each
//!   stays in place.
//!
//! Restoring discards margins, so the margin fill needs no undoing; the
//! orientation is undone before the shipped restore.
//!
//! Usage: scramble_variants <scramble|restore> <width> <height> <tile> <margin> <neighbor|mirror> <rotate 0|1> <seed>
//! Width and height are the padded work size, multiples of the tile; frames are packed yuv420p.

use std::io::{BufWriter, Read, Write};

use vatrix_core::{Yuv420Layout, Yuv420Plan, seed_from_text, seeded_permutation};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 9 {
        eprintln!(
            "usage: scramble_variants <scramble|restore> <width> <height> <tile> <margin> <neighbor|mirror> <rotate 0|1> <seed>"
        );
        std::process::exit(2);
    }
    let scramble = args[1] == "scramble";
    let number = |i: usize| args[i].parse::<usize>().expect("a whole number");
    let (width, height, tile, margin) = (number(2), number(3), number(4), number(5));
    let mirror = args[6] == "mirror";
    let rotate = args[7] == "1";
    let seed = seed_from_text(&args[8]);

    let layout = Yuv420Layout::packed(width, height).expect("even frame size");
    let count = (width / tile) * (height / tile);
    let plan = Yuv420Plan::new(layout, tile, tile, margin, &seeded_permutation(count, seed))
        .expect("tile and margin fit the frame");
    let (original, scrambled) = (plan.original_layout(), plan.scrambled_layout());
    let (columns, rows) = (width / tile, height / tile);
    // A stream of its own, apart from the one the permutation uses.
    let orientations: Vec<u8> = {
        let mut state = seed ^ 0xA5A5_5A5A_DEAD_BEEF;
        (0..count)
            .map(|_| (splitmix64(&mut state) % 8) as u8)
            .collect()
    };
    // Luma at full size, both chroma planes at half.
    let plane = |scale: usize| (tile / scale, margin / scale, scrambled.width() / scale);

    let (input_len, output_len) = if scramble {
        (original.buffer_len(), scrambled.buffer_len())
    } else {
        (scrambled.buffer_len(), original.buffer_len())
    };
    let mut input = vec![0u8; input_len];
    let mut output = vec![0u8; output_len];
    let mut stdin = std::io::stdin().lock();
    let mut stdout = BufWriter::new(std::io::stdout().lock());
    while read_frame(&mut stdin, &mut input) {
        if scramble {
            plan.scramble(
                original.split(&input).unwrap(),
                scrambled.split_mut(&mut output).unwrap(),
            )
            .unwrap();
            let [y, u, v] = scrambled.split_mut(&mut output).unwrap();
            for (pixels, scale) in [(y, 1), (u, 2), (v, 2)] {
                let (t, m, stride) = plane(scale);
                if mirror {
                    mirror_margins(pixels, stride, columns, rows, t, m);
                }
                if rotate {
                    orient_blocks(
                        pixels,
                        stride,
                        columns,
                        rows,
                        t + 2 * m,
                        &orientations,
                        false,
                    );
                }
            }
        } else {
            if rotate {
                let [y, u, v] = scrambled.split_mut(&mut input).unwrap();
                for (pixels, scale) in [(y, 1), (u, 2), (v, 2)] {
                    let (t, m, stride) = plane(scale);
                    orient_blocks(
                        pixels,
                        stride,
                        columns,
                        rows,
                        t + 2 * m,
                        &orientations,
                        true,
                    );
                }
            }
            plan.restore(
                scrambled.split(&input).unwrap(),
                original.split_mut(&mut output).unwrap(),
            )
            .unwrap();
        }
        stdout.write_all(&output).unwrap();
    }
}

/// Replaces every block's margin with its tile reflected outwards (the edge pixel repeated once).
fn mirror_margins(
    pixels: &mut [u8],
    stride: usize,
    columns: usize,
    rows: usize,
    t: usize,
    m: usize,
) {
    if m == 0 {
        return;
    }
    let block = t + 2 * m;
    let reflect = |v: usize| {
        if v < m {
            m + (m - 1 - v).min(t - 1)
        } else if v >= m + t {
            m + t - 1 - (v - (m + t)).min(t - 1)
        } else {
            v
        }
    };
    for by in 0..rows {
        for bx in 0..columns {
            let (ox, oy) = (bx * block, by * block);
            for y in 0..block {
                for x in 0..block {
                    if (m..m + t).contains(&x) && (m..m + t).contains(&y) {
                        continue;
                    }
                    pixels[(oy + y) * stride + ox + x] =
                        pixels[(oy + reflect(y)) * stride + ox + reflect(x)];
                }
            }
        }
    }
}

/// Where orientation `o` takes the pixel at (x, y) of an n×n block:
/// bit 4 transposes, bit 1 flips left-right, bit 2 flips top-bottom.
fn transform(o: u8, x: usize, y: usize, n: usize) -> (usize, usize) {
    let (mut a, mut b) = if o & 4 != 0 { (y, x) } else { (x, y) };
    if o & 1 != 0 {
        a = n - 1 - a;
    }
    if o & 2 != 0 {
        b = n - 1 - b;
    }
    (a, b)
}

/// Turns every block to its orientation, or back with `inverse`.
fn orient_blocks(
    pixels: &mut [u8],
    stride: usize,
    columns: usize,
    rows: usize,
    n: usize,
    orientations: &[u8],
    inverse: bool,
) {
    let mut block = vec![0u8; n * n];
    for by in 0..rows {
        for bx in 0..columns {
            let o = orientations[by * columns + bx];
            let (ox, oy) = (bx * n, by * n);
            for y in 0..n {
                let row = (oy + y) * stride + ox;
                block[y * n..(y + 1) * n].copy_from_slice(&pixels[row..row + n]);
            }
            for y in 0..n {
                for x in 0..n {
                    let (tx, ty) = transform(o, x, y, n);
                    if inverse {
                        pixels[(oy + y) * stride + ox + x] = block[ty * n + tx];
                    } else {
                        pixels[(oy + ty) * stride + ox + tx] = block[y * n + x];
                    }
                }
            }
        }
    }
}

/// Fills `frame` from the stream; false at its end.
fn read_frame(reader: &mut impl Read, frame: &mut [u8]) -> bool {
    let mut filled = 0;
    while filled < frame.len() {
        match reader.read(&mut frame[filled..]) {
            Ok(0) => return false,
            Ok(n) => filled += n,
            Err(e) => panic!("reading frames: {e}"),
        }
    }
    true
}

fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}
