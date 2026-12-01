//! Portrait phone footage: the picture is stored landscape with a display
//! matrix, and ffmpeg turns it upright while decoding. Probe and job must use
//! the upright size, or the job either fails or scrambles a misread frame.
//! Skips (passes) when ffmpeg is not available.

use std::path::{Path, PathBuf};
use std::process::Command;

use vatrix_app_lib::ffmpeg::{JobParams, Mode, Tools, probe, run_job};

fn ffmpeg_dir() -> PathBuf {
    std::env::var("VATRIX_FFMPEG_DIR").map_or_else(
        |_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/ffmpeg"),
        PathBuf::from,
    )
}

fn ffmpeg(args: &[&str]) {
    let program = ffmpeg_dir().join(if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    });
    let status = Command::new(program)
        .args(["-v", "error", "-y"])
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "ffmpeg {args:?}");
}

/// Upright grey frames of `path`, as ffmpeg decodes them by default.
fn grey_frames(path: &str, out: &Path) -> Vec<u8> {
    let raw = out.to_string_lossy().into_owned();
    ffmpeg(&["-i", path, "-f", "rawvideo", "-pix_fmt", "gray", &raw]);
    std::fs::read(out).unwrap()
}

#[test]
fn quarter_turned_footage_scrambles_and_restores_upright() {
    let Ok(tools) = Tools::locate() else {
        eprintln!("skipped: ffmpeg not found");
        return;
    };
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("pipeline-rotation");
    std::fs::create_dir_all(&dir).unwrap();
    let plain = dir.join("plain.mp4").to_string_lossy().into_owned();
    let rotated = dir.join("rotated.mp4").to_string_lossy().into_owned();
    // Stored 160×96, both sides divisible by the tile: a wrong size would not fail loudly.
    ffmpeg(&[
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x96:rate=10",
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-crf",
        "12",
        "-pix_fmt",
        "yuv420p",
        &plain,
    ]);
    ffmpeg(&[
        "-display_rotation",
        "90",
        "-i",
        &plain,
        "-c",
        "copy",
        &rotated,
    ]);

    let info = probe(&tools, &rotated).unwrap();
    assert_eq!((info.width, info.height), (96, 160));

    let out_dir = dir.to_string_lossy().into_owned();
    let params = |input: &str, mode| JobParams {
        input: input.to_string(),
        output_dir: out_dir.clone(),
        mode,
        width: 96,
        height: 160,
        tile: 16,
        margin: 0,
        seed: "turn".into(),
        invert: false,
        intro: false,
        seed_in_intro: false,
        gpu: false,
        audio_ms: 0,
        audio_mirror: false,
    };
    let scrambled = run_job(&tools, &params(&rotated, Mode::Scramble), |_| {}).unwrap();
    assert_eq!((scrambled.upload_width, scrambled.upload_height), (96, 160));
    let restored = run_job(&tools, &params(&scrambled.output, Mode::Restore), |_| {}).unwrap();

    let expected = grey_frames(&rotated, &dir.join("expected.gray"));
    let actual = grey_frames(&restored.output, &dir.join("actual.gray"));
    assert_eq!(actual.len(), expected.len());
    let error = expected
        .iter()
        .zip(&actual)
        .map(|(a, b)| u64::from(a.abs_diff(*b)))
        .sum::<u64>() as f64
        / expected.len() as f64;
    // Two lossy generations stay within a few levels; a misread frame is noise.
    assert!(error < 4.0, "mean error {error}");
}
