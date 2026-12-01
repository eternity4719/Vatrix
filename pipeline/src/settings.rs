//! What the desktop app decides before a job, for the command line to decide
//! the same way: its defaults, the tiles to offer for a frame, and the line
//! viewers paste into the userscript.

use std::sync::OnceLock;

use serde::Deserialize;

/// The desktop app's default plan, read from the very file it ships with.
/// Its switches all default to on, which the command line's `--no-…` flags mirror.
#[derive(Debug, Clone, Deserialize)]
pub struct Defaults {
    pub tile: usize,
    pub margin: usize,
    pub seed: String,
}

pub fn defaults() -> &'static Defaults {
    static DEFAULTS: OnceLock<Defaults> = OnceLock::new();
    DEFAULTS.get_or_init(|| {
        serde_json::from_str(include_str!("../../app/src/default-settings.json"))
            .expect("app/src/default-settings.json holds the defaults")
    })
}

/// The tile range the app's slider spans.
const TILE_MIN: usize = 16;
const TILE_MAX: usize = 256;
/// The slider's step where no tile divides the frame.
const TILE_STEP: usize = 16;

/// The tiles worth using on a frame: even ones dividing both sides, so nothing
/// is padded and a platform has no odd size to rescale (padding cost 8–9 VMAF
/// in scripts/experiment/scramble_compare.sh). A size with fewer than two
/// such tiles falls back to every multiple of 16. Same rule as the app's
/// slider, `tileStops` in app/src/components/PlanPanel.tsx.
pub fn tile_stops(width: usize, height: usize) -> Vec<usize> {
    let common = gcd(width, height);
    let aligned: Vec<usize> = (TILE_MIN..=TILE_MAX)
        .step_by(2)
        .filter(|tile| common % tile == 0)
        .collect();
    if aligned.len() >= 2 {
        return aligned;
    }
    (TILE_MIN..=TILE_MAX).step_by(TILE_STEP).collect()
}

/// The stop closest to `value`, the larger one on a tie.
pub fn nearest_stop(stops: &[usize], value: usize) -> usize {
    stops.iter().copied().fold(stops[0], |best, stop| {
        if stop.abs_diff(value) <= best.abs_diff(value) {
            stop
        } else {
            best
        }
    })
}

fn gcd(a: usize, b: usize) -> usize {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// Where viewers get the script; the link it updates itself from.
pub const SCRIPT_URL: &str =
    "https://github.com/WJZ-P/Vatrix/releases/latest/download/vatrix.user.js";

/// What a scrambled video needs to be watched, as [`share_text`] writes it.
#[derive(Debug, Clone)]
pub struct SharePlan<'a> {
    pub width: usize,
    pub height: usize,
    pub tile: usize,
    pub margin: usize,
    pub seed: &'a str,
    pub invert: bool,
    pub audio_mirror: bool,
}

/// The line for a video description or a viewer, in the format the
/// userscript's description import reads (`shareText` in
/// userscript/src/settings.js writes the same), then where to get the script.
/// A seed that is not one word is left out; the flag says so.
pub fn share_text(plan: &SharePlan) -> (String, bool) {
    // The userscript's import reads `seed\s*[:：=]?\s*([^\s，,；;]+)`: a seed with those
    // characters, or starting with a separator the pattern swallows, would not come back whole.
    let seed_fits = !plan.seed.is_empty()
        && !plan.seed.starts_with([':', '：', '='])
        && !plan
            .seed
            .chars()
            .any(|c| js_space(c) || "，,；;".contains(c));
    let mut fields = vec![
        format!("原始宽 {}，高 {}", plan.width, plan.height),
        format!("tile {}", plan.tile),
        format!("margin {}", plan.margin),
    ];
    if seed_fits {
        fields.push(format!("seed {}", plan.seed));
    }
    fields.push(format!("反色={}", u8::from(plan.invert)));
    fields.push(format!("音频翻转={}", u8::from(plan.audio_mirror)));
    let mut lines = vec![format!("Vatrix 参数：{}", fields.join(" "))];
    if !seed_fits {
        lines.push("seed 含空格或标点，写不进简介，请单独告诉观众。".into());
    }
    lines.push(format!(
        "装 Vatrix 油猴脚本后打开播放页即可还原：{SCRIPT_URL}"
    ));
    (lines.join("\n"), !seed_fits)
}

/// Exactly what `\s` matches in a JavaScript pattern, which is what the
/// userscript reads with; Rust's `char::is_whitespace` differs (U+0085, U+FEFF).
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_defaults_are_the_apps() {
        let defaults = defaults();
        assert_eq!(defaults.tile, 40);
        assert_eq!(defaults.margin, 0);
    }

    #[test]
    fn tiles_divide_the_frame_where_they_can() {
        assert_eq!(tile_stops(1920, 1080), [20, 24, 30, 40, 60, 120]);
        assert_eq!(tile_stops(1080, 1920), [20, 24, 30, 40, 60, 120]);
        assert_eq!(tile_stops(1280, 720), [16, 20, 40, 80]);
        let fallback = tile_stops(1366, 768);
        assert_eq!(
            (fallback[0], *fallback.last().unwrap(), fallback.len()),
            (16, 256, 16)
        );
        assert_eq!(nearest_stop(&tile_stops(1920, 1080), 32), 30);
        assert_eq!(nearest_stop(&tile_stops(1920, 1080), 128), 120);
        assert_eq!(nearest_stop(&[20, 24], 22), 24, "a tie goes up");
    }

    /// Byte for byte what the userscript's shareText writes for the same plan.
    #[test]
    fn the_share_text_matches_the_userscripts() {
        let plan = SharePlan {
            width: 1080,
            height: 1920,
            tile: 32,
            margin: 4,
            seed: "+007",
            invert: true,
            audio_mirror: false,
        };
        let (text, omitted) = share_text(&plan);
        assert!(!omitted);
        assert_eq!(
            text,
            format!(
                "Vatrix 参数：原始宽 1080，高 1920 tile 32 margin 4 seed +007 反色=1 音频翻转=0\n装 Vatrix 油猴脚本后打开播放页即可还原：{SCRIPT_URL}"
            )
        );
        let (spaced, omitted) = share_text(&SharePlan {
            seed: "我的 密码",
            ..plan.clone()
        });
        assert!(omitted);
        assert!(!spaced.contains("seed 我的"));
        // The import would read "abc" back, or stop at the invisible U+FEFF.
        for seed in ["=abc", "：abc", "a\u{feff}b", "a\u{3000}b"] {
            assert!(
                share_text(&SharePlan {
                    seed,
                    ..plan.clone()
                })
                .1,
                "{seed:?}"
            );
        }
        // U+0085 is whitespace to Rust but not to the import: it comes back whole.
        assert!(
            !share_text(&SharePlan {
                seed: "a\u{85}b",
                ..plan
            })
            .1
        );
    }
}
