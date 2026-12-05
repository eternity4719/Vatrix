//! ffmpeg as a sidecar process: probing, snapshots, and the scramble/restore
//! pipeline (decode → vatrix_core → encode) with the frames pumped through
//! pipes. Nothing here touches Tauri; `lib.rs` wraps it in commands.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use vatrix_core::{
    IntroHeader, MIRROR_SAMPLE_RATE, MIRROR_STREAM_LATENCY, SYNC_CHIRP_LEAD, SpectrumMirror,
    Yuv420Layout, Yuv420Plan, block_frames, invert_yuv420_limited, reverse_blocks, seed_from_text,
    seeded_permutation, sync_chirp,
};

use crate::{intro, preview};

/// How often a running job hands the UI a preview of its current frames.
pub(crate) const PREVIEW_INTERVAL: Duration = Duration::from_millis(100);

/// Tag written into scrambled files so restore can prefill the geometry.
/// The seed is deliberately not included.
const METADATA_PREFIX: &str = "vatrix/1";

/// Audio is pinned to 48 kHz so the block grid is the same number of samples
/// on both ends, whatever the source used; the spectrum mirror requires it too.
const AUDIO_RATE: u32 = MIRROR_SAMPLE_RATE;
/// One sample per channel, 16-bit: the transform only moves whole frames, so
/// the integer format costs nothing and halves the scratch file.
const AUDIO_SAMPLE_BYTES: usize = 2;

pub struct Tools {
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
}

impl Tools {
    /// Finds ffmpeg/ffprobe: `VATRIX_FFMPEG_DIR`, next to the executable,
    /// the development checkout's `tools/ffmpeg`, then `PATH`.
    pub fn locate() -> Result<Self, String> {
        let mut candidates = Vec::new();
        if let Ok(dir) = std::env::var("VATRIX_FFMPEG_DIR") {
            candidates.push(PathBuf::from(dir));
        }
        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
        {
            candidates.push(dir);
        }
        candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/ffmpeg"));
        for dir in candidates {
            let tools = Self {
                ffmpeg: dir.join(exe_name("ffmpeg")),
                ffprobe: dir.join(exe_name("ffprobe")),
            };
            if tools.ffmpeg.is_file() && tools.ffprobe.is_file() {
                return Ok(tools);
            }
        }
        let tools = Self {
            ffmpeg: PathBuf::from(exe_name("ffmpeg")),
            ffprobe: PathBuf::from(exe_name("ffprobe")),
        };
        // Both from PATH, or a missing ffmpeg would only show once a job starts encoding.
        let runs = |program: &Path| {
            command(program)
                .arg("-version")
                .output()
                .is_ok_and(|output| output.status.success())
        };
        if runs(&tools.ffprobe) && runs(&tools.ffmpeg) {
            return Ok(tools);
        }
        Err(
            "找不到 ffmpeg 和 ffprobe：请安装 ffmpeg（Linux 如 sudo apt install ffmpeg），\
             或把它们放在程序旁边，或用环境变量 VATRIX_FFMPEG_DIR 指定所在目录"
                .into(),
        )
    }

    /// The ffmpeg found, for callers that run it themselves (tests, experiments).
    pub fn ffmpeg(&self) -> &Path {
        &self.ffmpeg
    }
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

#[cfg(windows)]
pub(crate) fn command(program: &Path) -> Command {
    use std::os::windows::process::CommandExt;
    let mut command = Command::new(program);
    // Keep child consoles from flashing up in front of the window.
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}

#[cfg(not(windows))]
pub(crate) fn command(program: &Path) -> Command {
    Command::new(program)
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ColorTags {
    range: Option<String>,
    space: Option<String>,
    primaries: Option<String>,
    transfer: Option<String>,
}

impl ColorTags {
    /// Encoder flags that re-tag raw frames with the source's colour metadata.
    fn encoder_args(&self) -> Vec<String> {
        let mut args = Vec::new();
        for (flag, value) in [
            ("-color_range", &self.range),
            ("-colorspace", &self.space),
            ("-color_primaries", &self.primaries),
            ("-color_trc", &self.transfer),
        ] {
            if let Some(value) = value.as_deref().filter(|v| *v != "unknown") {
                args.push(flag.to_string());
                args.push(value.to_string());
            }
        }
        args
    }
}

/// A hardware H.264 encoder ffmpeg can drive on this machine. The bundled
/// build lists all three whatever the hardware, so availability is settled by
/// test-encoding a frame, see [`hardware_encoder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HwEncoder {
    Nvenc,
    Amf,
    Qsv,
}

impl HwEncoder {
    /// Detection order: with both present, a discrete NVIDIA card beats an AMD iGPU.
    const ALL: [Self; 3] = [Self::Nvenc, Self::Amf, Self::Qsv];

    pub fn codec(self) -> &'static str {
        match self {
            Self::Nvenc => "h264_nvenc",
            Self::Amf => "h264_amf",
            Self::Qsv => "h264_qsv",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Nvenc => "NVIDIA NVENC",
            Self::Amf => "AMD AMF",
            Self::Qsv => "Intel Quick Sync",
        }
    }

    /// Constant-quality settings matched to libx264 `medium` crf 16 on
    /// scrambled 2560×1376 content (10 s, VMAF against the source):
    /// x264 98.91 at 28.1 MB; NVENC p4 cq 19 98.81 at 25.2 MB and 3.5× the
    /// throughput; AMF cqp 17/19 on a Ryzen iGPU 98.10 at 27.7 MB. The QSV
    /// flags are ffmpeg's ICQ mode at a similar level and are unmeasured.
    fn args(self) -> &'static [&'static str] {
        match self {
            Self::Nvenc => &["-preset", "p4", "-rc", "vbr", "-cq", "19", "-b:v", "0"],
            Self::Amf => &[
                "-quality", "quality", "-rc", "cqp", "-qp_i", "17", "-qp_p", "19",
            ],
            Self::Qsv => &["-preset", "medium", "-global_quality", "19"],
        }
    }
}

/// The hardware encoder jobs use when asked to, or `None` for libx264.
/// Detected once per process: every candidate has to encode a frame with the
/// exact flags jobs use, because a listed encoder still fails without its
/// driver or GPU.
pub fn hardware_encoder(tools: &Tools) -> Option<HwEncoder> {
    static DETECTED: OnceLock<Option<HwEncoder>> = OnceLock::new();
    *DETECTED.get_or_init(|| {
        HwEncoder::ALL.into_iter().find(|encoder| {
            command(&tools.ffmpeg)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=gray:s=256x256:r=30",
                ])
                .args([
                    "-frames:v",
                    "1",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    encoder.codec(),
                ])
                .args(encoder.args())
                .args(["-f", "null", "-"])
                .stdin(Stdio::null())
                .output()
                .is_ok_and(|output| output.status.success())
        })
    })
}

/// Widest and tallest frame the hardware H.264 encoders take (NVENC: 4096
/// encodes, 4128 fails). A margin on 4K easily goes past it; such frames
/// fall back to libx264.
const HW_MAX_SIDE: usize = 4096;

/// `-c:v` and its quality flags: the hardware encoder when one is given,
/// otherwise libx264.
fn video_codec_args(hw: Option<HwEncoder>) -> Vec<&'static str> {
    let mut args = vec!["-c:v"];
    match hw {
        Some(encoder) => {
            args.push(encoder.codec());
            args.extend(encoder.args());
        }
        None => args.extend(["libx264", "-preset", "medium", "-crf", "16"]),
    }
    args
}

/// Geometry recovered from a scrambled file's metadata tag; `width`/`height`
/// are the source size before padding.
#[derive(Debug, Clone, Serialize)]
pub struct PlanHint {
    pub width: usize,
    pub height: usize,
    pub tile: usize,
    pub margin: usize,
    pub invert: bool,
    /// Length of the QR intro at the start of the file, 0 when there is none.
    pub intro_ms: u32,
    /// Audio block length in milliseconds, 0 when the audio was left alone.
    /// Both the metadata tag and the intro QR code carry it.
    pub audio_ms: u32,
    /// The audio was spectrum-mirrored as well; absent from older files.
    pub audio_mirror: bool,
    /// Numeric seed carried by the intro QR code, as a decimal string.
    pub seed: Option<String>,
}

impl From<IntroHeader> for PlanHint {
    fn from(header: IntroHeader) -> Self {
        Self {
            width: header.width,
            height: header.height,
            tile: header.tile,
            margin: header.margin,
            invert: header.invert,
            intro_ms: (intro::INTRO_SECONDS * 1000.0) as u32,
            audio_ms: header.audio_ms,
            audio_mirror: header.audio_mirror,
            seed: header.seed.map(|seed| seed.to_string()),
        }
    }
}

/// The frame size the plan runs on: the source padded up to a multiple of the
/// tile on the right and bottom edges (replicated edge pixels), and cropped
/// back after restore. This is how any source size fits a strict tile grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct WorkSize {
    pub width: usize,
    pub height: usize,
    pub pad_right: usize,
    pub pad_bottom: usize,
}

/// Largest source side accepted: 8K.
const MAX_SOURCE_SIDE: usize = 8192;
/// Largest side of the scrambled frame.
const MAX_UPLOAD_SIDE: usize = 16384;
/// Largest scrambled frame: about 200 MB per yuv420p buffer. Room for every
/// slider setting on 4K except the widest margins on the smallest tiles.
const MAX_UPLOAD_PIXELS: usize = 16384 * 8192;
/// Most tiles in one frame; the plan keeps several tables of this length.
const MAX_TILES: usize = 1 << 20;

/// Rejects geometry too large to allocate, before any buffer is sized from it.
/// The values may come from someone else's file (metadata tag or intro QR
/// code), and an absurd one would otherwise abort the app on allocation.
pub fn check_geometry(
    width: usize,
    height: usize,
    tile: usize,
    margin: usize,
) -> Result<(), String> {
    if !(1..=MAX_SOURCE_SIDE).contains(&width) || !(1..=MAX_SOURCE_SIDE).contains(&height) {
        return Err(format!(
            "视频尺寸 {width}×{height} 超出范围（每边最大 {MAX_SOURCE_SIDE}）"
        ));
    }
    if !(1..=MAX_UPLOAD_SIDE).contains(&tile) {
        return Err(format!("分块大小 {tile} 超出范围"));
    }
    let work = fit(width, height, tile);
    let (columns, rows) = (work.width / tile, work.height / tile);
    let block = margin.checked_mul(2).and_then(|m| m.checked_add(tile));
    let upload = block.and_then(|b| Some((columns.checked_mul(b)?, rows.checked_mul(b)?)));
    let too_large = || format!("分块 {tile}、边距 {margin} 打乱后的画面太大");
    let (upload_width, upload_height) = upload.ok_or_else(too_large)?;
    if upload_width > MAX_UPLOAD_SIDE
        || upload_height > MAX_UPLOAD_SIDE
        || upload_width * upload_height > MAX_UPLOAD_PIXELS
    {
        return Err(too_large());
    }
    if columns * rows > MAX_TILES {
        return Err(format!(
            "分块 {tile} 对这个尺寸太小，分块数超过 {MAX_TILES}"
        ));
    }
    Ok(())
}

pub fn fit(source_width: usize, source_height: usize, tile: usize) -> WorkSize {
    let tile = tile.max(1);
    let width = source_width.div_ceil(tile) * tile;
    let height = source_height.div_ceil(tile) * tile;
    WorkSize {
        width,
        height,
        pad_right: width - source_width,
        pad_bottom: height - source_height,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct VideoInfo {
    pub path: String,
    /// Index of the video stream described here, for `-map`.
    #[serde(skip)]
    stream_index: u64,
    /// Displayed size, after the rotation decoding applies.
    pub width: usize,
    pub height: usize,
    pub fps: f64,
    fps_rational: String,
    pub duration: f64,
    pub frames: u64,
    pub codec: String,
    pub has_audio: bool,
    /// Channels in the first audio stream, 0 when the file has none.
    pub audio_channels: usize,
    /// Codec of every audio stream, which a job without an audio pass copies.
    #[serde(skip)]
    audio_codecs: Vec<String>,
    color: ColorTags,
    pub hint: Option<PlanHint>,
    /// A high-strength upload (version-2 intro): what its player needs.
    pub strong: Option<StrongHint>,
}

/// The version-2 intro of a high-strength upload, in the shape the browser
/// player's meta takes (viewer/strong-worker.js): everything but, perhaps, the seed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrongHint {
    /// Hex.
    pub salt: String,
    /// `avc1.PPCCLL`.
    pub codec: String,
    pub fps: u32,
    /// The sound is in the encrypted stream.
    pub audio: bool,
    /// The upload's own track is the mirrored sound.
    pub audio_mirror: bool,
    pub seed: Option<String>,
    /// Seconds of intro before the carrier frames.
    pub intro: f64,
}

impl From<vatrix_core::StrongHeader> for StrongHint {
    fn from(header: vatrix_core::StrongHeader) -> Self {
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        Self {
            salt: hex(&header.salt),
            codec: format!("avc1.{}", hex(&header.codec)),
            fps: u32::from(header.fps),
            audio: header.audio_in_stream,
            audio_mirror: header.audio_mirror,
            seed: header.seed,
            intro: intro::INTRO_SECONDS,
        }
    }
}

pub fn probe(tools: &Tools, path: &str) -> Result<VideoInfo, String> {
    // ffprobe's own word for this is an English "Permission denied" or the like.
    if Path::new(path).is_dir() {
        return Err("这是一个文件夹，请选择里面的视频文件".into());
    }
    let output = command(&tools.ffprobe)
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("无法启动 ffprobe: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ffprobe 失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let json: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("ffprobe 输出无法解析: {e}"))?;
    let streams = json["streams"].as_array().cloned().unwrap_or_default();
    // Cover art in an MP4 is a video stream too; the job decodes this one by index.
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)
        .ok_or("文件里没有视频流")?;
    let stream_index = video["index"].as_u64().ok_or("视频流缺少编号")?;
    let stored_width = video["width"].as_u64().ok_or("缺少宽度")? as usize;
    let stored_height = video["height"].as_u64().ok_or("缺少高度")? as usize;
    // ffprobe reports the stored size; decoding turns phone footage upright.
    let (width, height) = if quarter_turned(video) {
        (stored_height, stored_width)
    } else {
        (stored_width, stored_height)
    };
    let audio = streams.iter().find(|s| s["codec_type"] == "audio");
    let has_audio = audio.is_some();
    let audio_codecs = streams
        .iter()
        .filter(|s| s["codec_type"] == "audio")
        .map(|s| s["codec_name"].as_str().unwrap_or_default().to_string())
        .collect();
    let audio_channels = audio.and_then(|s| s["channels"].as_u64()).unwrap_or(0) as usize;

    let text = |v: &serde_json::Value| v.as_str().map(str::to_string);
    let fps_rational = text(&video["r_frame_rate"]).unwrap_or_else(|| "30/1".into());
    let fps = parse_rational(&fps_rational).unwrap_or(30.0);
    let duration = text(&json["format"]["duration"])
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);
    let frames = text(&video["nb_frames"])
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or_else(|| (duration * fps).round() as u64);
    let tagged = text(&json["format"]["tags"]["comment"]).and_then(|c| parse_hint(&c));
    let mut strong = None;
    let hint = match tagged {
        // The tag leaves the seed out on purpose; an intro may still carry it,
        // and a file passed on untouched keeps both.
        Some(mut hint) if hint.intro_ms > 0 => {
            hint.seed = read_intro(tools, path)
                .and_then(|header| header.seed)
                .map(|seed| seed.to_string());
            Some(hint)
        }
        Some(hint) => Some(hint),
        // No tag: the intro frame says, as a tile plan or as a high-strength upload.
        None => intro_frame(tools, path).and_then(|(w, h, luma)| {
            strong = intro::read_strong_frame(w, h, &luma).map(StrongHint::from);
            intro::read_frame(w, h, &luma).map(PlanHint::from)
        }),
    }
    // Someone else's file: geometry it cannot really have is no hint at all.
    .filter(|h| check_geometry(h.width, h.height, h.tile, h.margin).is_ok());

    Ok(VideoInfo {
        path: path.to_string(),
        stream_index,
        width,
        height,
        fps,
        fps_rational,
        duration,
        frames,
        codec: text(&video["codec_name"]).unwrap_or_default(),
        has_audio,
        audio_channels,
        audio_codecs,
        color: ColorTags {
            range: text(&video["color_range"]),
            space: text(&video["color_space"]),
            primaries: text(&video["color_primaries"]),
            transfer: text(&video["color_transfer"]),
        },
        hint,
        strong,
    })
}

/// The picture is stored a quarter turn off upright (portrait phone footage):
/// a display matrix in the side data, or the older `rotate` tag. ffmpeg
/// applies it while decoding, so the frames come out with width and height swapped.
fn quarter_turned(stream: &serde_json::Value) -> bool {
    let degrees = stream["side_data_list"]
        .as_array()
        .and_then(|list| list.iter().find_map(|data| data["rotation"].as_f64()))
        .or_else(|| stream["tags"]["rotate"].as_str()?.parse().ok())
        .unwrap_or(0.0);
    (degrees.round() as i64).rem_euclid(180) == 90
}

fn parse_rational(text: &str) -> Option<f64> {
    let (num, den) = text.split_once('/')?;
    let num: f64 = num.parse().ok()?;
    let den: f64 = den.parse().ok()?;
    (den != 0.0).then(|| num / den)
}

fn parse_hint(comment: &str) -> Option<PlanHint> {
    let rest = comment.strip_prefix(METADATA_PREFIX)?;
    let mut hint = PlanHint {
        width: 0,
        height: 0,
        tile: 0,
        margin: 0,
        invert: false,
        intro_ms: 0,
        audio_ms: 0,
        audio_mirror: false,
        seed: None,
    };
    let mut source = None;
    for pair in rest.split_whitespace() {
        let (key, value) = pair.split_once('=')?;
        if key == "source" {
            let (w, h) = value.split_once('x')?;
            source = Some((w.parse().ok()?, h.parse().ok()?));
            continue;
        }
        let value = value.parse().ok()?;
        match key {
            "width" => hint.width = value,
            "height" => hint.height = value,
            "tile" => hint.tile = value,
            "margin" => hint.margin = value,
            "intro" => hint.intro_ms = u32::try_from(value).ok()?,
            "audio" => hint.audio_ms = u32::try_from(value).ok()?,
            "invert" => hint.invert = flag(value)?,
            "mirror" => hint.audio_mirror = flag(value)?,
            _ => {}
        }
    }
    // `width`/`height` in the tag are the padded work size; prefer the source size.
    if let Some((width, height)) = source {
        hint.width = width;
        hint.height = height;
    }
    (hint.width > 0 && hint.height > 0 && hint.tile > 0).then_some(hint)
}

fn flag(value: usize) -> Option<bool> {
    match value {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

/// Decodes one frame from the middle of the intro window as greyscale and
/// looks for the header QR code in it. `None` when there is no readable code.
pub fn read_intro(tools: &Tools, path: &str) -> Option<IntroHeader> {
    let (width, height, luma) = intro_frame(tools, path)?;
    intro::read_frame(width, height, &luma)
}

/// The middle of the intro window as greyscale, at most 960 wide: (width, height, luma).
fn intro_frame(tools: &Tools, path: &str) -> Option<(usize, usize, Vec<u8>)> {
    let seconds = intro::INTRO_SECONDS / 2.0;
    let output = command(&tools.ffmpeg)
        .args(["-v", "error", "-ss", &format!("{seconds:.3}"), "-i", path])
        .args([
            "-frames:v",
            "1",
            "-vf",
            r"scale=min(iw\,960):-2",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
        ])
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    // The scale filter keeps the aspect ratio, so recover the size from the byte count.
    let probe_dims = command(&tools.ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .ok()?;
    let dims = String::from_utf8_lossy(&probe_dims.stdout);
    let (w, h) = dims.trim().split_once(',')?;
    let (src_w, src_h): (usize, usize) = (w.parse().ok()?, h.parse().ok()?);
    let width = src_w.min(960);
    let height = output.stdout.len() / width.max(1);
    if height == 0 || (src_h as f64 / src_w as f64 - height as f64 / width as f64).abs() > 0.05 {
        return None;
    }
    Some((width, height, output.stdout))
}

/// One frame of `path` at `seconds`, as PNG bytes scaled to at most 480px tall.
pub fn snapshot(tools: &Tools, path: &str, seconds: f64) -> Result<Vec<u8>, String> {
    let output = command(&tools.ffmpeg)
        .args(["-v", "error", "-ss", &format!("{seconds:.3}"), "-i", path])
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=-2:min(ih\\,480)",
            "-f",
            "image2pipe",
            "-c:v",
            "png",
            "-",
        ])
        .output()
        .map_err(|e| format!("无法启动 ffmpeg: {e}"))?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(format!(
            "截图失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(output.stdout)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Scramble,
    Restore,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobParams {
    pub input: String,
    pub output_dir: String,
    pub mode: Mode,
    /// Original (unscrambled) frame size; for restore this is the size to recover.
    pub width: usize,
    pub height: usize,
    pub tile: usize,
    pub margin: usize,
    /// Text seed, see `vatrix_core::seed_from_text`.
    pub seed: String,
    /// Omitted by older clients: preserve the pre-inversion pipeline.
    #[serde(default)]
    pub invert: bool,
    /// Scramble: prepend the one-second QR intro. Restore: the input starts
    /// with such an intro, which is skipped.
    #[serde(default = "default_true")]
    pub intro: bool,
    /// Scramble only: write the numeric seed into the intro QR code, so
    /// anyone with the viewer can restore without being told the seed.
    #[serde(default)]
    pub seed_in_intro: bool,
    /// Audio block length in milliseconds; 0 leaves the audio untouched.
    /// The same value scrambles and restores, see [`scramble_audio`].
    #[serde(default)]
    pub audio_ms: u32,
    /// Mirror the audio spectrum, see [`SpectrumMirror`]: alone (restorable in
    /// real time) when `audio_ms` is 0, after the reversal otherwise.
    /// Omitted by older clients, and absent from older files: no mirror.
    #[serde(default)]
    pub audio_mirror: bool,
    /// Encode with the machine's hardware encoder (see [`hardware_encoder`]);
    /// falls back to libx264 when none initialises.
    #[serde(default)]
    pub gpu: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Serialize)]
pub struct JobResult {
    pub output: String,
    pub frames: u64,
    pub intro_frames: u64,
    pub work: WorkSize,
    pub upload_width: usize,
    pub upload_height: usize,
    /// ffmpeg encoder name actually used, e.g. `libx264` or `h264_nvenc`.
    pub encoder: String,
    /// Audio block length applied, 0 when the audio was left alone (not
    /// requested, or the input has no audio track).
    pub audio_ms: u32,
    /// Whether the spectrum mirror ran as well.
    pub audio_mirror: bool,
    /// Inversion was asked for but left out, the source being HDR.
    pub invert_off_for_hdr: bool,
}

/// A scratch file that is removed when the job holding it ends, either way.
pub struct TempFile(PathBuf);

impl TempFile {
    pub(crate) fn new(extension: &str) -> Result<Self, String> {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let serial = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "vatrix-{}-{serial}.{extension}",
            std::process::id()
        ));
        Ok(Self(path))
    }

    /// `target` with `.part` appended, for a file written in place and only
    /// given its real name by [`Self::finish`].
    pub(crate) fn beside(target: &Path) -> Self {
        let mut name = target.as_os_str().to_owned();
        name.push(".part");
        Self(PathBuf::from(name))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    /// Moves the finished file over `target`, replacing an earlier result.
    pub(crate) fn finish(self, target: &Path) -> Result<(), String> {
        std::fs::rename(&self.0, target)
            .map_err(|e| format!("无法把输出改名为 {}: {e}", target.display()))
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Reverses time inside fixed audio blocks and writes the result to a
/// temporary lossless file for the encoder to mux.
///
/// The transform is its own inverse, so scramble and restore differ only in
/// where the intro second goes: scrambling prepends it after the reversal,
/// restoring trims it before, which leaves the block grid anchored to the
/// content in both directions. Decoding to 16-bit PCM is lossless here
/// because only whole frames ever move.
///
/// With `mirror`, the [`SpectrumMirror`] runs after the reversal when
/// scrambling and before it when restoring, anchored at the content's first
/// sample like the block grid. In that order a viewer that has to find the
/// grid first can mirror back with a guessed anchor: a wrong guess only
/// rotates the phase of the whole track and the reversal's jumps stay put.
/// Loud, rhythmic content through a low-bitrate codec still defeats that
/// search, so a mirrored intro second carries [`sync_chirp`] instead of pure
/// silence. The mirror step is not lossless: both ends drop the treble above
/// [`vatrix_core::MIRROR_TREBLE_CUT_HZ`], and it rounds back to 16 bits,
/// clipping anything it pushes past full scale.
///
/// `block_ms` 0 with `mirror` is mirror only, which a viewer undoes in real
/// time on the video's own sound. The scrambled track runs
/// [`MIRROR_STREAM_LATENCY`] samples early so the viewer's fixed latency puts
/// it back in sync; the track keeps its length (zeros at the end), and
/// restoring shifts it back.
pub fn scramble_audio(
    tools: &Tools,
    input: &str,
    mode: Mode,
    block_ms: u32,
    mirror: bool,
    channels: usize,
    intro_seconds: Option<f64>,
) -> Result<TempFile, String> {
    audio_pass(
        tools,
        input,
        mode,
        block_ms,
        mirror,
        channels,
        intro_seconds,
        &JobControl::default(),
    )
}

/// [`scramble_audio`] that a job's `control` can pause and cancel.
#[allow(clippy::too_many_arguments)]
pub(crate) fn audio_pass(
    tools: &Tools,
    input: &str,
    mode: Mode,
    block_ms: u32,
    mirror: bool,
    channels: usize,
    intro_seconds: Option<f64>,
    control: &JobControl,
) -> Result<TempFile, String> {
    let block = block_frames(block_ms, AUDIO_RATE);
    if block == 0 && (block_ms > 0 || !mirror) {
        return Err(format!("音频分块长度 {block_ms} ms 太短"));
    }
    if channels == 0 {
        return Err("音频流没有声道".into());
    }
    let mirror_only = block == 0;
    let lead = MIRROR_STREAM_LATENCY;
    let frame_bytes = channels * AUDIO_SAMPLE_BYTES;
    let target = TempFile::new("flac")?;
    let rate = AUDIO_RATE.to_string();
    let channels_text = channels.to_string();

    let mut decoder = command(&tools.ffmpeg);
    decoder.args(["-v", "error", "-nostats", "-i", input, "-vn"]);
    // Raw PCM carries no timestamps: a track starting after the file does
    // would lose that gap and play early against the picture, whose frame
    // pipe is filled from the file's start. Pad it (and any gap) with silence.
    let mut filters = vec!["aresample=async=1:first_pts=0".to_string()];
    if let (Some(seconds), Mode::Restore) = (intro_seconds, mode) {
        // A mirror-only track starts `lead` samples before the intro ends.
        let start = if mirror_only {
            seconds - lead as f64 / f64::from(AUDIO_RATE)
        } else {
            seconds
        };
        filters.push(format!("atrim=start={start},asetpts=PTS-STARTPTS"));
    }
    decoder
        .args(["-af", &filters.join(",")])
        .args(["-f", "s16le", "-ar", &rate, "-ac", &channels_text, "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut encoder = command(&tools.ffmpeg);
    encoder.args([
        "-v",
        "error",
        "-nostats",
        "-f",
        "s16le",
        "-ar",
        &rate,
        "-ac",
        &channels_text,
        "-i",
        "-",
    ]);
    // A mirrored track writes its own intro second (silence and the sync chirp) below.
    if let (Some(seconds), Mode::Scramble, false) = (intro_seconds, mode, mirror) {
        encoder.args([
            "-af",
            &format!("adelay={}:all=1", (seconds * 1000.0) as u32),
        ]);
    }
    encoder
        .args(["-c:a", "flac", "-y"])
        .arg(target.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut decoder = decoder
        .spawn()
        .map_err(|e| format!("无法启动音频解码 ffmpeg: {e}"))?;
    let mut encoder = encoder
        .spawn()
        .map_err(|e| format!("无法启动音频编码 ffmpeg: {e}"))?;
    let decoder_errors = drain_stderr(decoder.stderr.take());
    let encoder_errors = drain_stderr(encoder.stderr.take());
    let mut pcm_in = decoder.stdout.take().ok_or("音频解码器没有输出管道")?;
    let pcm_out = encoder.stdin.take().ok_or("音频编码器没有输入管道")?;
    let intro_frames = intro_seconds.map(|s| (s * f64::from(AUDIO_RATE)).round() as usize);
    let mut sink = PcmSink {
        out: pcm_out,
        // Mirror only without an intro: nothing to shift into, drop the lead.
        skip: if mirror_only && mode == Mode::Scramble && intro_frames.is_none() {
            lead * frame_bytes
        } else {
            0
        },
        // Mirror only, restoring: the zeros the scramble appended.
        holdback: if mirror_only && mode == Mode::Restore {
            lead * frame_bytes
        } else {
            0
        },
        held: Vec::new(),
    };

    // One block per read, so a whole block is always in hand; the short final
    // read is left unreversed by `reverse_blocks`.
    let block_bytes = block * frame_bytes;
    let mut buffer = vec![
        0u8;
        if mirror_only {
            4_800 * frame_bytes
        } else {
            block_bytes
        }
    ];
    let reverse = |pcm: &mut [u8]| -> Result<(), String> {
        if block > 0 {
            reverse_blocks(pcm, frame_bytes, block).map_err(|e| e.to_string())?;
        }
        Ok(())
    };
    let mut mirror = if mirror {
        let mirror = match mode {
            Mode::Scramble => SpectrumMirror::scrambling(channels),
            Mode::Restore => SpectrumMirror::restoring(channels),
        };
        Some(mirror.map_err(|e| e.to_string())?)
    } else {
        None
    };
    let (mut samples, mut mirrored) = (Vec::new(), Vec::new());
    // Restoring with the mirror: its output lags, so it queues here until
    // whole blocks can be reversed.
    let mut queued = Vec::new();
    let pump = (|| -> Result<(), String> {
        if let (Some(frames), Mode::Scramble, Some(_)) = (intro_frames, mode, &mirror) {
            if mirror_only {
                sink.write(&vec![0; frames.saturating_sub(lead) * frame_bytes])?;
            } else {
                sink.write(&sync_intro(frames, channels))?;
            }
        }
        if let (None, Mode::Restore, Some(mirror), true) =
            (intro_frames, mode, mirror.as_mut(), mirror_only)
        {
            // The content's first `lead` samples were dropped; realign with silence.
            mirrored.clear();
            mirror
                .process(&vec![0.0; lead * channels], &mut mirrored)
                .map_err(|e| e.to_string())?;
            sink.write(&f32_to_pcm(&mirrored).collect::<Vec<_>>())?;
        }
        loop {
            control.checkpoint()?;
            let filled =
                fill(&mut pcm_in, &mut buffer).map_err(|e| format!("读取音频失败: {e}"))?;
            if filled == 0 {
                break;
            }
            let whole = filled - filled % frame_bytes;
            let chunk = &mut buffer[..whole];
            let Some(mirror) = mirror.as_mut() else {
                reverse(chunk)?;
                sink.write(chunk)?;
                continue;
            };
            if mode == Mode::Scramble {
                reverse(chunk)?;
            }
            pcm_to_f32(chunk, &mut samples);
            mirrored.clear();
            mirror
                .process(&samples, &mut mirrored)
                .map_err(|e| e.to_string())?;
            queued.extend(f32_to_pcm(&mirrored));
            if mode == Mode::Restore && block > 0 {
                let whole = queued.len() - queued.len() % block_bytes;
                reverse(&mut queued[..whole])?;
                sink.write(&queued[..whole])?;
                queued.drain(..whole);
            } else {
                sink.write(&queued)?;
                queued.clear();
            }
        }
        if let Some(mirror) = mirror.take() {
            mirrored.clear();
            mirror.finish(&mut mirrored);
            queued.extend(f32_to_pcm(&mirrored));
            if mode == Mode::Restore {
                // Whole blocks reversed, a trailing partial block as is.
                reverse(&mut queued)?;
            }
            sink.write(&queued)?;
            if mirror_only && mode == Mode::Scramble {
                sink.write(&vec![0; lead * frame_bytes])?;
            }
        }
        Ok(())
    })();
    // Close both pipes before waiting, as the video pass does: after an error
    // the decoder may sit blocked on a full pipe until its reader is gone.
    drop(sink);
    drop(pcm_in);
    if control.is_cancelled() {
        kill(&mut [&mut decoder, &mut encoder]);
    }
    let decoder_status = wait(&mut decoder);
    let encoder_status = wait(&mut encoder);
    let decoder_errors = decoder_errors.join().unwrap_or_default();
    let encoder_errors = encoder_errors.join().unwrap_or_default();
    if control.is_cancelled() {
        return Err(CANCELLED.into());
    }
    if let Err(error) = pump {
        let details = [decoder_errors.trim(), encoder_errors.trim()]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(if details.is_empty() {
            error
        } else {
            format!("{error} ({details})")
        });
    }
    if !decoder_status {
        return Err(format!("音频解码失败: {}", decoder_errors.trim()));
    }
    if !encoder_status {
        return Err(format!("音频编码失败: {}", encoder_errors.trim()));
    }
    Ok(target)
}

/// Audio pass output: drops the first `skip` bytes and never writes the last
/// `holdback` bytes it is given.
struct PcmSink<W: Write> {
    out: W,
    skip: usize,
    holdback: usize,
    held: Vec<u8>,
}

impl<W: Write> PcmSink<W> {
    fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        let skipped = self.skip.min(bytes.len());
        self.skip -= skipped;
        let bytes = &bytes[skipped..];
        if self.holdback == 0 {
            return write_pcm(&mut self.out, bytes);
        }
        self.held.extend_from_slice(bytes);
        let ready = self.held.len().saturating_sub(self.holdback);
        write_pcm(&mut self.out, &self.held[..ready])?;
        self.held.drain(..ready);
        Ok(())
    }
}

/// The intro second of a mirrored-and-reversed track: silence with
/// [`sync_chirp`] ending [`SYNC_CHIRP_LEAD`] samples before the content, on every channel.
fn sync_intro(frames: usize, channels: usize) -> Vec<u8> {
    let mut intro = vec![0.0f32; frames * channels];
    let chirp = sync_chirp();
    let at = frames.saturating_sub(SYNC_CHIRP_LEAD);
    for (n, &value) in chirp.iter().enumerate().take(frames - at) {
        intro[(at + n) * channels..(at + n + 1) * channels].fill(value);
    }
    f32_to_pcm(&intro).collect()
}

fn write_pcm(out: &mut impl Write, bytes: &[u8]) -> Result<(), String> {
    out.write_all(bytes)
        .map_err(|e| format!("写入音频失败: {e}"))
}

fn pcm_to_f32(bytes: &[u8], samples: &mut Vec<f32>) {
    samples.clear();
    samples.extend(
        bytes
            .chunks_exact(AUDIO_SAMPLE_BYTES)
            .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0),
    );
}

fn f32_to_pcm(samples: &[f32]) -> impl Iterator<Item = u8> + '_ {
    samples
        .iter()
        .flat_map(|&s| ((s * 32768.0).round().clamp(-32768.0, 32767.0) as i16).to_le_bytes())
}

/// Pauses a running job between frames. While paused the job stops reading
/// the decoder, which then blocks on its full pipe, and the encoder waits for
/// input: both ffmpeg processes stay alive but idle, and resuming carries on
/// from the same frame.
#[derive(Debug, Default)]
pub struct JobControl {
    paused: Mutex<bool>,
    changed: Condvar,
    cancelled: AtomicBool,
    /// Nobody is looking at the live preview (another tab, a hidden window):
    /// a job may stop making it until someone is again.
    preview_hidden: AtomicBool,
}

/// The error a cancelled job ends with.
pub const CANCELLED: &str = "已取消";

impl JobControl {
    pub fn set_paused(&self, paused: bool) {
        *self.paused.lock().unwrap_or_else(|e| e.into_inner()) = paused;
        self.changed.notify_all();
    }

    pub fn is_paused(&self) -> bool {
        *self.paused.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stops the job at its next checkpoint, a paused one included.
    pub fn cancel(&self) {
        // Under the lock, so a job about to wait sees the flag or the wake-up.
        let _paused = self.paused.lock().unwrap_or_else(|e| e.into_inner());
        self.cancelled.store(true, Ordering::SeqCst);
        self.changed.notify_all();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn set_preview_hidden(&self, hidden: bool) {
        self.preview_hidden.store(hidden, Ordering::Relaxed);
    }

    pub fn is_preview_hidden(&self) -> bool {
        self.preview_hidden.load(Ordering::Relaxed)
    }

    /// Returns at once unless paused, then when resumed or cancelled.
    fn wait_while_paused(&self) {
        let paused = self.paused.lock().unwrap_or_else(|e| e.into_inner());
        drop(
            self.changed
                .wait_while(paused, |paused| *paused && !self.is_cancelled())
                .unwrap_or_else(|e| e.into_inner()),
        );
    }

    /// Waits out a pause, then fails if the job was cancelled.
    pub(crate) fn checkpoint(&self) -> Result<(), String> {
        self.wait_while_paused();
        if self.is_cancelled() {
            return Err(CANCELLED.into());
        }
        Ok(())
    }
}

/// The plan for a source size: it runs on the size padded to whole tiles.
fn seeded_plan(
    width: usize,
    height: usize,
    tile: usize,
    margin: usize,
    seed: &str,
) -> Result<(WorkSize, Yuv420Plan), String> {
    let work = fit(width, height, tile);
    let layout = Yuv420Layout::packed(work.width, work.height).map_err(|e| e.to_string())?;
    let tile_count = (work.width / tile.max(1)) * (work.height / tile.max(1));
    let permutation = seeded_permutation(tile_count, seed_from_text(seed));
    let plan =
        Yuv420Plan::new(layout, tile, tile, margin, &permutation).map_err(|e| e.to_string())?;
    Ok((work, plan))
}

/// Decoder filter that pads a source to its work size with replicated edge pixels.
fn pad_filter(work: WorkSize) -> String {
    if work.pad_right == 0 && work.pad_bottom == 0 {
        return "null".to_string();
    }
    format!(
        "pad={}:{}:0:0,fillborders=right={}:bottom={}:mode=smear",
        work.width, work.height, work.pad_right, work.pad_bottom
    )
}

/// Normalize BEFORE applying the limited-range complement. This also handles
/// platform transcodes that changed range; never interpret full-range bytes
/// as TV-range YUV. Keep the disabled path exactly as before.
fn with_inversion_range(filter: String, invert: bool) -> String {
    if !invert {
        return filter;
    }
    format!("{filter},scale=in_range=auto:out_range=tv,format=yuv420p")
}

/// What the scramble preview needs: one moment of a source and the plan to try on it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewParams {
    pub input: String,
    pub seconds: f64,
    pub width: usize,
    pub height: usize,
    pub tile: usize,
    pub margin: usize,
    pub seed: String,
    pub invert: bool,
}

/// One frame of a source and the same frame scrambled with `params`, as a
/// [`preview::pair`]: what tile, margin and seed do, before anything is encoded.
pub fn scramble_preview(tools: &Tools, params: &PreviewParams) -> Result<Vec<u8>, String> {
    check_geometry(params.width, params.height, params.tile, params.margin)?;
    let (work, plan) = seeded_plan(
        params.width,
        params.height,
        params.tile,
        params.margin,
        &params.seed,
    )?;
    let (original, scrambled) = (plan.original_layout(), plan.scrambled_layout());
    let filter = with_inversion_range(pad_filter(work), params.invert);
    let output = command(&tools.ffmpeg)
        .args(["-v", "error", "-ss", &format!("{:.3}", params.seconds)])
        .args(["-i", &params.input, "-frames:v", "1", "-vf", &filter])
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("无法启动 ffmpeg: {e}"))?;
    if !output.status.success() || output.stdout.len() != original.buffer_len() {
        return Err(format!(
            "预览截图失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let mut frame = vec![0u8; scrambled.buffer_len()];
    plan.scramble(
        original.split(&output.stdout).map_err(|e| e.to_string())?,
        scrambled.split_mut(&mut frame).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    if params.invert {
        invert_yuv420_limited(scrambled, &mut frame).map_err(|e| e.to_string())?;
    }
    preview::pair((original, &output.stdout), (scrambled, &frame))
}

/// Runs one scramble or restore job to completion, reporting progress as frames go through.
pub fn run_job(
    tools: &Tools,
    params: &JobParams,
    on_progress: impl FnMut(Progress),
) -> Result<JobResult, String> {
    run_job_with_preview(tools, params, &JobControl::default(), on_progress, |_| {})
}

/// [`run_job`] that `control` can pause, also handing `on_preview` a
/// [`preview::pair`] of the input and output frames about every [`PREVIEW_INTERVAL`].
pub fn run_job_with_preview(
    tools: &Tools,
    params: &JobParams,
    control: &JobControl,
    mut on_progress: impl FnMut(Progress),
    mut on_preview: impl FnMut(Vec<u8>),
) -> Result<JobResult, String> {
    check_geometry(params.width, params.height, params.tile, params.margin)?;
    let info = probe(tools, &params.input)?;
    let hdr = matches!(
        info.color.transfer.as_deref(),
        Some("smpte2084" | "arib-std-b67")
    );
    // Inversion is defined on SDR's limited range. Inversion is on by default,
    // so an HDR source is scrambled without it (the intro and tag say so)
    // rather than refused; a file to restore was never inverted that way.
    if params.invert && hdr && params.mode == Mode::Restore {
        return Err("反色模式仅支持 SDR；请先将 HDR 视频转换为 SDR。".into());
    }
    let invert_off_for_hdr = params.invert && hdr;
    let invert = params.invert && !hdr;
    let (work, plan) = seeded_plan(
        params.width,
        params.height,
        params.tile,
        params.margin,
        &params.seed,
    )?;
    let original = plan.original_layout();
    let scrambled = plan.scrambled_layout();
    let intro_frames = if params.intro {
        intro::frame_count(info.fps, intro::INTRO_SECONDS)
    } else {
        0
    };
    let audio_ms = if params.audio_ms > 0 && info.has_audio {
        params.audio_ms
    } else {
        0
    };
    let audio_mirror = info.has_audio && params.audio_mirror;
    let intro_frame = if params.intro && params.mode == Mode::Scramble {
        let header = IntroHeader {
            width: params.width,
            height: params.height,
            tile: params.tile,
            margin: params.margin,
            invert,
            audio_ms,
            audio_mirror,
            seed: params.seed_in_intro.then(|| seed_from_text(&params.seed)),
        };
        Some(intro::render_frame(&header, scrambled)?)
    } else {
        None
    };

    // Audio runs in its own pass and reaches the encoder as a temporary
    // lossless file, so the video pipe below stays exactly as it was.
    // Probing (and reading an intro) takes a moment; honour a cancel from then.
    control.checkpoint()?;
    let audio_temp = if audio_ms > 0 || audio_mirror {
        Some(audio_pass(
            tools,
            &params.input,
            params.mode,
            audio_ms,
            audio_mirror,
            info.audio_channels,
            (intro_frames > 0).then_some(intro::INTRO_SECONDS),
            control,
        )?)
    } else {
        None
    };

    let stem = Path::new(&params.input)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    // Decoder filter brings the input to the plan's input size: scramble pads
    // the source with replicated edge pixels, restore scales a possibly
    // platform-rescaled upload back to its exact size. The encoder filter
    // crops restored frames back to the source size.
    let (in_layout, out_layout, output_name, decode_filter, encode_filter) = match params.mode {
        Mode::Scramble => {
            if (info.width, info.height) != (params.width, params.height) {
                return Err(format!(
                    "视频是 {}×{}，参数里的原始尺寸是 {}×{}",
                    info.width, info.height, params.width, params.height
                ));
            }
            let name = format!(
                "{stem}.vatrix-t{}m{}{}.mp4",
                params.tile,
                params.margin,
                if invert { "-inv" } else { "" }
            );
            (
                original,
                scrambled,
                name,
                pad_filter(work),
                "null".to_string(),
            )
        }
        Mode::Restore => {
            let stem = stem.split(".vatrix-").next().unwrap_or(stem);
            let scale = format!(
                "scale={}:{}:flags=bicubic",
                scrambled.width(),
                scrambled.height()
            );
            let crop = format!("crop={}:{}:0:0", params.width, params.height);
            (
                scrambled,
                original,
                format!("{stem}.restored.mp4"),
                scale,
                crop,
            )
        }
    };
    let decode_filter = with_inversion_range(decode_filter, invert);
    // An empty output directory means "next to the input".
    let output_dir = if params.output_dir.trim().is_empty() {
        beside(&params.input)?
    } else {
        PathBuf::from(&params.output_dir)
    };
    if !output_dir.is_dir() {
        return Err(format!("输出目录不存在: {}", output_dir.display()));
    }
    // The name only carries tile and margin: a second run with another seed
    // would otherwise replace the first, perhaps already uploaded, result.
    let output_path = unused_path(output_dir.join(output_name));
    // Written under a temporary name and moved into place once complete: a
    // failed job leaves neither a truncated file that still plays (the encoder
    // closes it cleanly on EOF) nor an earlier result overwritten.
    let partial = TempFile::beside(&output_path);

    // Decoder: raw yuv420p frames at the plan's input size. Restore inputs may
    // have been rescaled by a platform, so they are scaled back to the upload size.
    let mut decoder = command(&tools.ffmpeg);
    decoder
        .args(["-v", "error", "-nostats", "-i", &params.input])
        .args(["-map", &format!("0:{}", info.stream_index)])
        .args(["-vf", &decode_filter])
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // The transformed track already carries the intro shift, so it is muxed
    // in place of the original input's audio.
    let audio_input = audio_temp.as_ref().map_or_else(
        || params.input.clone(),
        |temp| temp.path().to_string_lossy().into_owned(),
    );
    let hw = if params.gpu && out_layout.width().max(out_layout.height()) <= HW_MAX_SIDE {
        hardware_encoder(tools)
    } else {
        None
    };
    let codec = hw.map_or("libx264", HwEncoder::codec);
    let mut encoder = command(&tools.ffmpeg);
    encoder
        .args(["-v", "error", "-nostats"])
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p"])
        .args([
            "-s",
            &format!("{}x{}", out_layout.width(), out_layout.height()),
        ])
        .args(["-framerate", &info.fps_rational, "-i", "-"])
        .args(["-i", &audio_input, "-map", "0:v", "-map", "1:a?"])
        .args(audio_args(
            params,
            &info,
            intro_frames > 0,
            audio_temp.is_some(),
        ))
        .args(["-vf", &encode_filter])
        .args(video_codec_args(hw))
        .args(["-pix_fmt", "yuv420p"])
        .args(info.color.encoder_args())
        .args(["-movflags", "+faststart"]);
    if invert {
        encoder.args(["-color_range", "tv"]);
    }
    if params.mode == Mode::Scramble {
        encoder.args([
            "-metadata",
            &format!(
                "comment={METADATA_PREFIX} width={} height={} tile={} margin={} source={}x{} invert={} intro={} audio={} mirror={}",
                work.width,
                work.height,
                params.tile,
                params.margin,
                params.width,
                params.height,
                u8::from(invert),
                if intro_frames > 0 { (intro::INTRO_SECONDS * 1000.0) as u32 } else { 0 },
                audio_ms,
                u8::from(audio_mirror)
            ),
        ]);
    }
    encoder
        // `.part` names no format, so say it.
        .args(["-f", "mp4", "-y"])
        .arg(partial.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut decoder = decoder
        .spawn()
        .map_err(|e| format!("无法启动解码 ffmpeg: {e}"))?;
    let mut encoder = encoder
        .spawn()
        .map_err(|e| format!("无法启动编码 ffmpeg: {e}"))?;
    let decoder_errors = drain_stderr(decoder.stderr.take());
    let encoder_errors = drain_stderr(encoder.stderr.take());
    let mut frames_in = decoder.stdout.take().ok_or("解码器没有输出管道")?;
    let mut frames_out = encoder.stdin.take().ok_or("编码器没有输入管道")?;

    let mut input = vec![0u8; in_layout.buffer_len()];
    let mut output = vec![0u8; out_layout.buffer_len()];
    let total = info.frames.max(1);
    let mut done = 0u64;
    let mut skipped = 0u64;
    let mut last_preview: Option<Instant> = None;
    let pump = (|| -> Result<(), String> {
        if let Some(frame) = &intro_frame {
            for _ in 0..intro_frames {
                frames_out
                    .write_all(frame)
                    .map_err(|e| format!("写入编码器失败: {e}"))?;
            }
        }
        while {
            control.checkpoint()?;
            read_frame(&mut frames_in, &mut input).map_err(|e| format!("读取帧失败: {e}"))?
        } {
            // The intro carries no picture; drop it on restore.
            if params.mode == Mode::Restore && skipped < intro_frames {
                skipped += 1;
                continue;
            }
            let result = match params.mode {
                Mode::Scramble => plan.scramble(
                    original.split(&input).map_err(|e| e.to_string())?,
                    scrambled
                        .split_mut(&mut output)
                        .map_err(|e| e.to_string())?,
                ),
                Mode::Restore => plan.restore(
                    scrambled.split(&input).map_err(|e| e.to_string())?,
                    original.split_mut(&mut output).map_err(|e| e.to_string())?,
                ),
            };
            result.map_err(|e| e.to_string())?;
            // Inversion commutes with tile copying. On restore, doing it after
            // discarding margins avoids processing pixels that will be thrown away.
            if invert {
                invert_yuv420_limited(out_layout, &mut output).map_err(|e| e.to_string())?;
            }
            frames_out
                .write_all(&output)
                .map_err(|e| format!("写入编码器失败: {e}"))?;
            if last_preview.is_none_or(|at| at.elapsed() >= PREVIEW_INTERVAL) {
                last_preview = Some(Instant::now());
                on_preview(preview::pair((in_layout, &input), (out_layout, &output))?);
            }
            done += 1;
            if done.is_multiple_of(10) || done == total {
                on_progress(Progress {
                    done,
                    total: total.max(done),
                });
            }
        }
        Ok(())
    })();
    // Close both pipes before waiting: the encoder finishes its file on EOF, and
    // a decoder still running after an error exits once its reader is gone.
    drop(frames_out);
    drop(frames_in);
    // A cancelled encoder would otherwise finish (and faststart) the partial file.
    if control.is_cancelled() {
        kill(&mut [&mut decoder, &mut encoder]);
    }
    let decoder_status = wait(&mut decoder);
    let encoder_status = wait(&mut encoder);
    let decoder_errors = decoder_errors.join().unwrap_or_default();
    let encoder_errors = encoder_errors.join().unwrap_or_default();
    if control.is_cancelled() {
        return Err(CANCELLED.into());
    }

    if let Err(error) = pump {
        // A broken pipe usually means ffmpeg rejected its arguments; its own message is the useful one.
        let details = [decoder_errors.trim(), encoder_errors.trim()]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(if details.is_empty() {
            error
        } else {
            format!("{error} ({details})")
        });
    }
    if !decoder_status {
        return Err(format!("解码失败: {}", decoder_errors.trim()));
    }
    if !encoder_status {
        return Err(format!("编码失败: {}", encoder_errors.trim()));
    }
    partial.finish(&output_path)?;
    on_progress(Progress { done, total: done });
    Ok(JobResult {
        output: output_path.to_string_lossy().into_owned(),
        frames: done,
        intro_frames,
        work,
        upload_width: scrambled.width(),
        upload_height: scrambled.height(),
        encoder: codec.to_string(),
        audio_ms,
        audio_mirror,
        invert_off_for_hdr,
    })
}

/// Audio codecs an MP4 holds as they are.
const MP4_AUDIO_CODECS: [&str; 7] = ["aac", "mp3", "ac3", "eac3", "alac", "opus", "flac"];

/// Audio is copied untouched unless the intro shifts the timeline: then it is
/// delayed (scramble) or trimmed (restore) by the intro length and re-encoded.
fn audio_args(params: &JobParams, info: &VideoInfo, intro: bool, transformed: bool) -> Vec<String> {
    let owned = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    if transformed {
        // The separate pass already trimmed or delayed the track.
        return owned(&["-c:a", "aac", "-b:a", "192k"]);
    }
    if !intro {
        // WMV's wmav2 and ADPCM have no place in an MP4; raw PCM does, but few
        // players and sites take it there.
        let copyable = info
            .audio_codecs
            .iter()
            .all(|codec| MP4_AUDIO_CODECS.contains(&codec.as_str()));
        return owned(if copyable {
            &["-c:a", "copy"]
        } else {
            &["-c:a", "aac", "-b:a", "192k"]
        });
    }
    let ms = (intro::INTRO_SECONDS * 1000.0) as u32;
    let filter = match params.mode {
        Mode::Scramble => format!("adelay={ms}:all=1"),
        Mode::Restore => format!("atrim=start={},asetpts=PTS-STARTPTS", intro::INTRO_SECONDS),
    };
    owned(&["-af", &filter, "-c:a", "aac", "-b:a", "192k"])
}

pub(crate) fn drain_stderr(stderr: Option<ChildStderr>) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_string(&mut text);
        }
        text
    })
}

pub(crate) fn wait(child: &mut Child) -> bool {
    child.wait().map(|status| status.success()).unwrap_or(false)
}

/// The folder holding `input`. A bare file name (`video.mp4`, as typed on a
/// command line) has an empty parent, which is the current directory.
pub(crate) fn beside(input: &str) -> Result<PathBuf, String> {
    let parent = Path::new(input)
        .parent()
        .ok_or("无法确定输入文件所在目录")?;
    Ok(if parent.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        parent.to_path_buf()
    })
}

/// `path` if nothing is there yet, else the first free `name (2).ext`,
/// `name (3).ext`… the way Windows numbers copies.
pub(crate) fn unused_path(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    (2u32..)
        .map(|n| path.with_file_name(format!("{stem} ({n}){extension}")))
        .find(|candidate| !candidate.exists())
        .expect("some number is free")
}

/// Ends ffmpeg processes of a cancelled job; one already gone is fine.
pub(crate) fn kill(children: &mut [&mut Child]) {
    for child in children {
        let _ = child.kill();
    }
}

/// Reads until the buffer is full or the stream ends; returns the bytes read.
fn fill(reader: &mut impl Read, buffer: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buffer.len() {
        match reader.read(&mut buffer[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    Ok(filled)
}

/// Fills `frame` completely, or returns `Ok(false)` on a clean end of stream.
fn read_frame(reader: &mut impl Read, frame: &mut [u8]) -> std::io::Result<bool> {
    let mut filled = 0;
    while filled < frame.len() {
        let n = reader.read(&mut frame[filled..])?;
        if n == 0 {
            if filled == 0 {
                return Ok(false);
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                format!("truncated frame: {filled} of {} bytes", frame.len()),
            ));
        }
        filled += n;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{JobControl, JobParams, check_geometry, parse_hint};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    #[test]
    fn a_paused_job_waits_until_resumed() {
        let control = Arc::new(JobControl::default());
        control.wait_while_paused(); // not paused: returns at once
        control.set_paused(true);
        assert!(control.is_paused());
        let passed = Arc::new(AtomicBool::new(false));
        let worker = {
            let (control, passed) = (control.clone(), passed.clone());
            std::thread::spawn(move || {
                control.wait_while_paused();
                passed.store(true, Ordering::SeqCst);
            })
        };
        std::thread::sleep(Duration::from_millis(100));
        assert!(!passed.load(Ordering::SeqCst), "must not pass a pause");
        control.set_paused(false);
        worker.join().unwrap();
        assert!(passed.load(Ordering::SeqCst));
    }

    #[test]
    fn a_bare_file_name_is_beside_the_current_directory() {
        use std::path::PathBuf;
        assert_eq!(super::beside("smoke.mp4").unwrap(), PathBuf::from("."));
        assert_eq!(
            super::beside("clips/smoke.mp4").unwrap(),
            PathBuf::from("clips")
        );
        assert_eq!(
            super::beside("/tmp/smoke.mp4").unwrap(),
            PathBuf::from("/tmp")
        );
    }

    #[test]
    fn an_existing_output_gets_a_numbered_name_instead_of_being_replaced() {
        let dir = std::env::temp_dir().join(format!("vatrix-unused-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("clip.vatrix-t32m0.mp4");
        assert_eq!(super::unused_path(path.clone()), path);
        std::fs::write(&path, b"first").unwrap();
        let second = dir.join("clip.vatrix-t32m0 (2).mp4");
        assert_eq!(super::unused_path(path.clone()), second);
        std::fs::write(&second, b"second").unwrap();
        assert_eq!(
            super::unused_path(path),
            dir.join("clip.vatrix-t32m0 (3).mp4")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cancelling_wakes_a_paused_job_and_fails_its_checkpoint() {
        let control = Arc::new(JobControl::default());
        assert!(control.checkpoint().is_ok());
        control.set_paused(true);
        let worker = {
            let control = control.clone();
            std::thread::spawn(move || control.checkpoint())
        };
        std::thread::sleep(Duration::from_millis(100));
        assert!(!worker.is_finished(), "must hold while paused");
        control.cancel();
        assert_eq!(worker.join().unwrap(), Err(super::CANCELLED.to_string()));
    }

    #[test]
    fn geometry_too_large_to_allocate_is_rejected() {
        // Settings the sliders reach on common sources.
        assert!(check_geometry(1920, 1080, 16, 32).is_ok());
        assert!(check_geometry(3840, 2160, 32, 4).is_ok());
        assert!(check_geometry(3840, 2160, 16, 16).is_ok());
        assert!(check_geometry(1080, 1920, 256, 0).is_ok());
        // What a hostile header or tag can carry.
        assert!(check_geometry(9999, 9999, 2, 98).is_err());
        assert!(check_geometry(1920, 1080, 2, 98).is_err());
        assert!(check_geometry(1920, 1080, 16, usize::MAX).is_err());
        assert!(check_geometry(1920, 1080, usize::MAX, 0).is_err());
        assert!(check_geometry(1920, 1080, 0, 0).is_err());
        assert!(check_geometry(0, 1080, 16, 0).is_err());
    }

    #[test]
    fn inversion_hints_are_optional_and_strictly_boolean() {
        let legacy = "vatrix/1 width=80 height=48 tile=16 margin=4 source=78x46";
        let hint = parse_hint(legacy).unwrap();
        assert!(!hint.invert);
        assert_eq!((hint.width, hint.height), (78, 46));
        assert!(parse_hint(&format!("{legacy} invert=1")).unwrap().invert);
        assert!(!parse_hint(&format!("{legacy} invert=0")).unwrap().invert);
        assert!(parse_hint(&format!("{legacy} invert=2")).is_none());
    }

    #[test]
    fn files_without_a_mirror_tag_were_reversed_only() {
        let reversed = "vatrix/1 width=80 height=48 tile=16 margin=4 source=78x46 audio=50";
        let hint = parse_hint(reversed).unwrap();
        assert_eq!((hint.audio_ms, hint.audio_mirror), (50, false));
        assert!(
            parse_hint(&format!("{reversed} mirror=1"))
                .unwrap()
                .audio_mirror
        );
        assert!(parse_hint(&format!("{reversed} mirror=2")).is_none());
        let value = serde_json::json!({
            "input": "test.mp4", "outputDir": "", "mode": "restore",
            "width": 80, "height": 48, "tile": 16, "margin": 4, "seed": "42", "audioMs": 50
        });
        assert!(
            !serde_json::from_value::<JobParams>(value)
                .unwrap()
                .audio_mirror
        );
    }

    #[test]
    fn legacy_job_requests_default_inversion_to_off() {
        let mut value = serde_json::json!({
            "input": "test.mp4", "outputDir": "", "mode": "scramble",
            "width": 80, "height": 48, "tile": 16, "margin": 4, "seed": "42"
        });
        assert!(
            !serde_json::from_value::<JobParams>(value.clone())
                .unwrap()
                .invert
        );
        value["invert"] = true.into();
        assert!(
            serde_json::from_value::<JobParams>(value.clone())
                .unwrap()
                .invert
        );
        value["invert"] = "false".into();
        assert!(serde_json::from_value::<JobParams>(value).is_err());
    }
}
