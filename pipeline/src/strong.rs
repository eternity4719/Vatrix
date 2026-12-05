//! High-strength mode: the source, compressed and encrypted, carried as a
//! 1080p picture of data blocks. The format is `viewer/strong.js` (which the
//! browser decodes with); this is its encoding half, and the tests pin both to
//! the same bytes.
//!
//! Carrier frame: 1920×1080 4:2:0, 8-pixel blocks, 240×135 of them. Row 0 is a
//! reference row (every level combination, for calibrating what the
//! platform's transcode did); rows 1–134 carry data, 4 bits a block: luma at
//! 4 levels (2 bits, Gray-coded) and each chroma plane at 2 levels.
//!
//! Per carrier frame: header + payload → AES-256-GCM (key from the seed text
//! via PBKDF2, nonce from the frame index) → Reed–Solomon (255,191), 63
//! codewords interleaved across the frame. The payloads are consecutive slices
//! of one stream of records in time order, one per hidden video frame and one
//! per 20 ms Opus packet: `[u32 length][u8 flags: 1 key, 2 audio][u32 index][data]`.

use std::borrow::Cow;
use std::sync::OnceLock;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use sha2::Sha256;

pub const WIDTH: usize = 1920;
pub const HEIGHT: usize = 1080;
pub const BLOCK: usize = 8;
pub const COLUMNS: usize = WIDTH / BLOCK;
pub const ROWS: usize = HEIGHT / BLOCK;
pub const DATA_BLOCKS: usize = COLUMNS * (ROWS - 1);
pub const CODED_CAPACITY: usize = DATA_BLOCKS / 2;
pub const RS_N: usize = 255;
/// 64 parity bytes: Bilibili's logged-in 1080p tier settles at 6–8 % byte
/// errors a frame (2026-12-04), past what 32 parity bytes could fix.
pub const RS_K: usize = 191;
const NSYM: usize = RS_N - RS_K;
pub const CODEWORDS: usize = CODED_CAPACITY / RS_N;
pub const CIPHER_BYTES: usize = CODEWORDS * RS_K;
const TAG: usize = 16;
pub const PLAIN_BYTES: usize = CIPHER_BYTES - TAG;
const HEADER: usize = 8;
pub const PAYLOAD_BYTES: usize = PLAIN_BYTES - HEADER;
pub const NO_RECORD: u32 = u32::MAX;
const RECORD_HEADER: usize = 9;
const PBKDF2_ITERATIONS: u32 = 200_000;
/// Audio packets: 20 ms of 48 kHz Opus each.
pub const AUDIO_PACKET_MS: u32 = 20;
pub const SALT_BYTES: usize = 16;

const LUMA: [u8; 4] = [16, 89, 162, 235];
const CHROMA: [u8; 2] = [48, 208];
/// Gray code: neighbouring luma levels differ in one bit.
const LEVEL_OF_BITS: [usize; 4] = [0, 1, 3, 2];
const BITS_OF_LEVEL: [u8; 4] = [0, 1, 3, 2];

// ------------------------------------------------------------- GF(256), RS

struct Field {
    exp: [u8; 512],
    log: [u8; 256],
    generator: Vec<u8>,
}

fn field() -> &'static Field {
    static FIELD: OnceLock<Field> = OnceLock::new();
    FIELD.get_or_init(|| {
        let mut exp = [0u8; 512];
        let mut log = [0u8; 256];
        let mut x: u16 = 1;
        for (i, slot) in exp.iter_mut().take(255).enumerate() {
            *slot = x as u8;
            log[x as usize] = i as u8;
            x <<= 1;
            if x & 0x100 != 0 {
                x ^= 0x11d;
            }
        }
        // exp[i] = exp[i - 255] above 254, so a product never needs a modulo.
        let (head, tail) = exp.split_at_mut(255);
        tail[..255].copy_from_slice(head);
        tail[255..].copy_from_slice(&head[..2]);
        let mul = |a: u8, b: u8| -> u8 {
            if a == 0 || b == 0 {
                0
            } else {
                exp[log[a as usize] as usize + log[b as usize] as usize]
            }
        };
        // Roots α^0..α^(NSYM-1), highest degree first.
        let mut generator = vec![1u8];
        for &root in &exp[..NSYM] {
            let mut next = vec![0u8; generator.len() + 1];
            for (j, &g) in generator.iter().enumerate() {
                next[j] ^= g;
                next[j + 1] ^= mul(g, root);
            }
            generator = next;
        }
        Field { exp, log, generator }
    })
}

/// Systematic RS(255, RS_K): data first, then the parity.
pub fn rs_encode(data: &[u8]) -> [u8; RS_N] {
    assert_eq!(data.len(), RS_K);
    let f = field();
    let mut out = [0u8; RS_N];
    out[..RS_K].copy_from_slice(data);
    for i in 0..RS_K {
        let coef = out[i];
        if coef == 0 {
            continue;
        }
        let l = f.log[coef as usize] as usize;
        for (j, &g) in f.generator.iter().enumerate().skip(1) {
            if g != 0 {
                out[i + j] ^= f.exp[l + f.log[g as usize] as usize];
            }
        }
    }
    out[..RS_K].copy_from_slice(data);
    out
}

// ------------------------------------------------------------ frame layout

/// Byte j of the coded frame belongs to codeword j % CODEWORDS, at position j / CODEWORDS.
pub fn interleave(words: &[[u8; RS_N]]) -> Vec<u8> {
    let mut out = vec![0u8; CODED_CAPACITY];
    for (j, byte) in out.iter_mut().enumerate().take(CODEWORDS * RS_N) {
        *byte = words[j % CODEWORDS][j / CODEWORDS];
    }
    out
}

fn reference_nibble(column: usize) -> u8 {
    (BITS_OF_LEVEL[column % 4] << 2) | ((((column >> 2) & 1) as u8) << 1) | (((column >> 3) & 1) as u8)
}

/// Paints coded bytes (CODED_CAPACITY of them) into a 1920×1080 I420 frame.
pub fn paint_carrier(coded: &[u8], frame: &mut [u8]) {
    assert_eq!(coded.len(), CODED_CAPACITY);
    assert_eq!(frame.len(), WIDTH * HEIGHT * 3 / 2);
    let (y, chroma) = frame.split_at_mut(WIDTH * HEIGHT);
    let (u, v) = chroma.split_at_mut(WIDTH * HEIGHT / 4);
    let cw = WIDTH / 2;
    let half = BLOCK / 2;
    for row in 0..ROWS {
        for column in 0..COLUMNS {
            let nibble = if row == 0 {
                reference_nibble(column)
            } else {
                let d = (row - 1) * COLUMNS + column;
                let byte = coded[d >> 1];
                if d & 1 == 1 { byte & 15 } else { byte >> 4 }
            };
            let luma = LUMA[LEVEL_OF_BITS[(nibble >> 2) as usize]];
            let cu = CHROMA[((nibble >> 1) & 1) as usize];
            let cv = CHROMA[(nibble & 1) as usize];
            for dy in 0..BLOCK {
                let at = (row * BLOCK + dy) * WIDTH + column * BLOCK;
                y[at..at + BLOCK].fill(luma);
            }
            for dy in 0..half {
                let at = (row * half + dy) * cw + column * half;
                u[at..at + half].fill(cu);
                v[at..at + half].fill(cv);
            }
        }
    }
}

// ------------------------------------------------------------------ crypto

/// AES-256-GCM key from the seed text itself (UTF-8, as typed) and the
/// video's salt: PBKDF2-HMAC-SHA-256, 200 000 rounds.
pub fn derive_key(seed: &str, salt: &[u8; SALT_BYTES]) -> Aes256Gcm {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(seed.as_bytes(), salt, PBKDF2_ITERATIONS, &mut key);
    Aes256Gcm::new(&key.into())
}

fn nonce(index: u32) -> [u8; 12] {
    let mut iv = [0u8; 12];
    iv[..4].copy_from_slice(b"VTX2");
    iv[8..].copy_from_slice(&index.to_le_bytes());
    iv
}

/// Header + payload → encrypted, RS-coded, interleaved bytes ready to paint.
pub fn seal_carrier(key: &Aes256Gcm, index: u32, first_record: u32, payload: &[u8]) -> Vec<u8> {
    assert_eq!(payload.len(), PAYLOAD_BYTES);
    let mut plain = Vec::with_capacity(PLAIN_BYTES);
    plain.extend_from_slice(&index.to_le_bytes());
    plain.extend_from_slice(&first_record.to_le_bytes());
    plain.extend_from_slice(payload);
    let cipher = key
        .encrypt(Nonce::from_slice(&nonce(index)), plain.as_slice())
        .expect("AES-GCM encryption of an in-memory buffer cannot fail");
    let words: Vec<[u8; RS_N]> = cipher.chunks_exact(RS_K).map(rs_encode).collect();
    interleave(&words)
}

// ---------------------------------------------------------- record stream

/// One record: a hidden video frame (H.264 access unit, Annex B) or an Opus packet.
pub struct Unit<'a> {
    pub index: u32,
    pub key: bool,
    pub audio: bool,
    /// Borrowed from the encoder's output where it can be: a long video's
    /// stream is gigabytes, and copying every access unit doubled the peak.
    pub data: Cow<'a, [u8]>,
}

impl Unit<'_> {
    /// When the record is due in the hidden stream, in seconds.
    fn time(&self, fps: u32) -> f64 {
        if self.audio {
            f64::from(self.index) * f64::from(AUDIO_PACKET_MS) / 1000.0
        } else {
            f64::from(self.index) / f64::from(fps)
        }
    }
}

/// Flag of a filler record: room nothing is due for yet, skipped by readers.
const FILLER: u8 = 4;

/// [`pack_records`] with the records kept in step with the carrier: none
/// starts in a carrier frame earlier than its own time (a filler record takes
/// the room up to there), so a player seeking to any time finds the data for
/// it at that time's carrier or later. Late is fine (a keyframe burst): the
/// player reads ahead. `units` in time order.
pub fn pack_paced(units: &[Unit<'_>], fps: u32) -> (Vec<u8>, Vec<usize>) {
    let mut stream = Vec::with_capacity(units.iter().map(|u| RECORD_HEADER + u.data.len()).sum());
    let mut starts = Vec::with_capacity(units.len());
    for unit in units {
        let earliest = (unit.time(fps) * f64::from(fps)).floor() as usize * PAYLOAD_BYTES;
        if stream.len() < earliest {
            let mut gap = earliest - stream.len();
            if gap < RECORD_HEADER {
                gap += PAYLOAD_BYTES; // a filler needs room for its own header
            }
            starts.push(stream.len());
            push_record(&mut stream, FILLER, 0, &vec![0u8; gap - RECORD_HEADER]);
        }
        starts.push(stream.len());
        push_record(&mut stream, u8::from(unit.key) | (u8::from(unit.audio) << 1), unit.index, &unit.data);
    }
    (stream, starts)
}

fn push_record(stream: &mut Vec<u8>, flags: u8, index: u32, data: &[u8]) {
    stream.extend_from_slice(&(data.len() as u32).to_le_bytes());
    stream.push(flags);
    stream.extend_from_slice(&index.to_le_bytes());
    stream.extend_from_slice(data);
}

/// Records → one byte stream, plus where each record starts in it.
pub fn pack_records(units: &[Unit<'_>]) -> (Vec<u8>, Vec<usize>) {
    let mut stream = Vec::with_capacity(units.iter().map(|u| RECORD_HEADER + u.data.len()).sum());
    let mut starts = Vec::with_capacity(units.len());
    for unit in units {
        starts.push(stream.len());
        push_record(&mut stream, u8::from(unit.key) | (u8::from(unit.audio) << 1), unit.index, &unit.data);
    }
    (stream, starts)
}

/// For carrier `i`: its slice of the stream (zero-padded) and the offset of
/// the first record starting in it, NO_RECORD when none does.
pub fn carrier_slice(stream: &[u8], starts: &[usize], i: usize) -> (Vec<u8>, u32) {
    let from = i * PAYLOAD_BYTES;
    let mut payload = vec![0u8; PAYLOAD_BYTES];
    if from < stream.len() {
        let end = (from + PAYLOAD_BYTES).min(stream.len());
        payload[..end - from].copy_from_slice(&stream[from..end]);
    }
    let first = starts.partition_point(|&s| s < from);
    let first_record = match starts.get(first) {
        Some(&s) if s < from + PAYLOAD_BYTES => (s - from) as u32,
        _ => NO_RECORD,
    };
    (payload, first_record)
}

// ------------------------------------------------------------ the job

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Stdio};
use std::time::Instant;

use vatrix_core::{StrongHeader, Yuv420Layout};

use crate::ffmpeg::{
    JobControl, Mode, PREVIEW_INTERVAL, Progress, TempFile, Tools, audio_pass, beside, command, drain_stderr, kill, probe,
    unused_path, wait,
};
use crate::{intro, preview};

/// Size of the source pictures in the live preview (the carrier's aspect).
const PREVIEW_SIZE: (usize, usize) = (480, 270);
/// Source pictures a second for the live preview: about one per preview message,
/// so the second decode does not hold up the carrier loop.
const PREVIEW_FPS: usize = 10;

/// The source as the hidden video has it: letterboxed into `width`×`height`;
/// with `paced`, resampled to [`FPS`] from the source's time 0.
fn hidden_filter(width: usize, height: usize, paced: bool) -> String {
    let fit = format!(
        "scale={width}:{height}:force_original_aspect_ratio=decrease:flags=lanczos,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2"
    );
    if paced { format!("{fit},fps={FPS}:start_time=0,format=yuv420p") } else { format!("{fit},format=yuv420p") }
}

/// One frame of `input` as the hidden video will have it, and a carrier frame
/// sealed from that very picture with a throwaway key, as a [`preview::pair`]:
/// what a high-strength upload looks like, before anything is encoded.
pub fn preview(tools: &Tools, input: &str, seconds: f64) -> Result<Vec<u8>, String> {
    let layout = Yuv420Layout::packed(WIDTH, HEIGHT).map_err(|e| e.to_string())?;
    let output = command(tools.ffmpeg())
        .args(["-v", "error", "-ss", &format!("{seconds:.3}"), "-i", input, "-frames:v", "1"])
        .args(["-vf", &hidden_filter(WIDTH, HEIGHT, false), "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("无法启动 ffmpeg: {e}"))?;
    if !output.status.success() || output.stdout.len() != layout.buffer_len() {
        return Err(format!("预览截图失败: {}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| format!("取不到系统随机数: {e}"))?;
    let key = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let mut carrier = vec![0u8; layout.buffer_len()];
    paint_carrier(&seal_carrier(&key, 0, 0, &output.stdout[..PAYLOAD_BYTES]), &mut carrier);
    preview::pair((layout, &output.stdout), (layout, &carrier))
}

/// Kills a helper process when dropped, however the job ends.
struct Helper(Child);

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Carrier and hidden video both run at 30 fps: the player maps the
/// playhead to frame indices with this one rate.
pub const FPS: u32 = 30;
/// Hidden picture rate by default: the carrier carries ~2.88 Mbps, sound and
/// the records' headers take a little of it.
pub const DEFAULT_VIDEO_KBPS: u32 = 2500;
/// What the hidden picture may ask for: the carrier holds ~2880 kbps, the
/// sound (64k), record headers and the pacing need the rest.
pub const VIDEO_KBPS: std::ops::RangeInclusive<u32> = 300..=2700;
const AUDIO_KBPS: u32 = 64;

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrongParams {
    pub input: String,
    /// Empty: next to the input.
    pub output_dir: String,
    pub seed: String,
    /// Write the seed into the intro QR: anyone with the script can watch.
    /// Only a seed of at most 40 digits fits.
    pub seed_in_intro: bool,
    pub video_kbps: u32,
    /// The sound travels in the encrypted stream (the upload's track is
    /// silence); otherwise the track is spectrum-mirrored as in the normal mode.
    pub audio_in_stream: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct StrongResult {
    pub output: String,
    /// Hex; with the codec and the rate, what a player needs besides the seed.
    pub salt: String,
    pub codec: String,
    pub fps: u32,
    /// The sound is in the encrypted stream.
    pub audio: bool,
    /// The upload's own track is the mirrored sound.
    pub audio_mirror: bool,
    pub frames: usize,
    pub carriers: usize,
    /// The hidden stream's real rate, sound included.
    pub hidden_kbps: u32,
}

/// Whether `seed` can travel in the intro QR.
pub fn seed_fits_intro(seed: &str) -> bool {
    (1..=40).contains(&seed.len()) && seed.bytes().all(|b| b.is_ascii_digit())
}

/// A random seed for high-strength videos: 38 decimal digits (~126 bits),
/// the first never 0. Digits, so it fits the intro QR's numeric mode.
pub fn random_seed() -> Result<String, String> {
    let mut digits = String::with_capacity(38);
    let mut pool = [0u8; 64];
    while digits.len() < 38 {
        getrandom::fill(&mut pool).map_err(|e| format!("取不到系统随机数: {e}"))?;
        for &byte in &pool {
            // 250 = 25 × 10: bytes below it give unbiased digits; the rest are skipped.
            let digit = byte % 10;
            if digits.len() < 38 && byte < 250 && !(digits.is_empty() && digit == 0) {
                digits.push(char::from(b'0' + digit));
            }
        }
    }
    Ok(digits)
}

/// Runs ffmpeg to completion, killing it if the job is cancelled meanwhile.
fn run_ffmpeg(tools: &Tools, args: &[&str], control: &JobControl, what: &str) -> Result<(), String> {
    let mut child = command(tools.ffmpeg())
        .args(["-v", "error", "-nostats", "-y"])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 ffmpeg（{what}）: {e}"))?;
    let errors = drain_stderr(child.stderr.take());
    loop {
        if let Err(error) = control.checkpoint() {
            kill(&mut [&mut child]);
            let _ = child.wait();
            return Err(error);
        }
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            let log = errors.join().unwrap_or_default();
            return if status.success() { Ok(()) } else { Err(format!("{what}失败: {}", log.trim())) };
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// Access units of an Annex B H.264 stream written with an AUD before each,
/// plus the codec string from its SPS.
fn split_access_units(h264: &[u8]) -> Result<(Vec<Unit<'_>>, String), String> {
    let mut nals = Vec::new(); // (start incl. start code, nal type)
    let mut i = 0;
    while i + 3 < h264.len() {
        if h264[i] == 0 && h264[i + 1] == 0 && h264[i + 2] == 1 {
            let begin = if i > 0 && h264[i - 1] == 0 { i - 1 } else { i };
            nals.push((begin, h264[i + 3] & 31, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }
    let codec = nals
        .iter()
        .find(|n| n.1 == 7)
        .map(|n| format!("avc1.{:02x}{:02x}{:02x}", h264[n.2 + 1], h264[n.2 + 2], h264[n.2 + 3]))
        .ok_or("隐藏视频里没有 SPS")?;
    let mut units = Vec::new();
    for (n, &(begin, kind, _)) in nals.iter().enumerate() {
        if kind != 9 {
            continue;
        }
        let end = nals[n + 1..].iter().position(|x| x.1 == 9).map_or(nals.len(), |p| n + 1 + p);
        let stop = nals.get(end).map_or(h264.len(), |x| x.0);
        let key = nals[n..end].iter().any(|x| x.1 == 5);
        units.push(Unit { index: units.len() as u32, key, audio: false, data: Cow::Borrowed(&h264[begin..stop]) });
    }
    if !units.first().is_some_and(|u| u.key) {
        return Err("隐藏视频没有从关键帧开始".into());
    }
    Ok((units, codec))
}

/// `avc1.PPCCLL` → its three bytes.
fn codec_bytes(codec: &str) -> Result<[u8; 3], String> {
    let hex = codec.strip_prefix("avc1.").filter(|h| h.len() == 6).ok_or_else(|| format!("看不懂的编码 {codec}"))?;
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| format!("看不懂的编码 {codec}"));
    Ok([byte(0)?, byte(2)?, byte(4)?])
}

/// Opus packets of an Ogg file, headers (the first two packets) left out.
fn opus_packets(ogg: &[u8]) -> Result<Vec<Unit<'static>>, String> {
    let mut packets = Vec::new();
    let mut partial = Vec::new();
    let mut at = 0;
    while at + 27 <= ogg.len() {
        if &ogg[at..at + 4] != b"OggS" {
            return Err("声音的 Ogg 文件损坏".into());
        }
        let segments = ogg[at + 26] as usize;
        let mut body = at + 27 + segments;
        for s in 0..segments {
            let lace = ogg[at + 27 + s] as usize;
            partial.extend_from_slice(&ogg[body..body + lace]);
            body += lace;
            if lace < 255 {
                packets.push(std::mem::take(&mut partial));
            }
        }
        at = body;
    }
    Ok(packets
        .into_iter()
        .skip(2)
        .enumerate()
        .map(|(index, data)| Unit { index: index as u32, key: true, audio: true, data: Cow::Owned(data) })
        .collect())
}

/// Encodes a high-strength upload: the one-second QR intro (a
/// [`StrongHeader`]), then the source (letterboxed into 1080p, 30 fps, H.264
/// at `video_kbps`) as one encrypted stream painted into carrier frames,
/// encoded like any upload (x264 crf 16). The sound either joins the stream
/// (Opus 64k; the upload's track is then silence) or becomes the upload's
/// track spectrum-mirrored, as in the normal mode. Writes
/// `<name>.vatrix-strong.mp4`.
pub fn encode(
    tools: &Tools,
    params: &StrongParams,
    control: &JobControl,
    progress: &mut dyn FnMut(Progress),
) -> Result<StrongResult, String> {
    run(tools, params, control, progress, None)
}

/// [`encode`], also handing `on_preview` a [`preview::pair`] of the source
/// picture and the carrier frame being written, about every [`PREVIEW_INTERVAL`].
/// The source pictures come from a second, small decode of the input.
pub fn encode_with_preview(
    tools: &Tools,
    params: &StrongParams,
    control: &JobControl,
    progress: &mut dyn FnMut(Progress),
    on_preview: &mut dyn FnMut(Vec<u8>),
) -> Result<StrongResult, String> {
    run(tools, params, control, progress, Some(on_preview))
}

fn run(
    tools: &Tools,
    params: &StrongParams,
    control: &JobControl,
    progress: &mut dyn FnMut(Progress),
    mut on_preview: Option<&mut dyn FnMut(Vec<u8>)>,
) -> Result<StrongResult, String> {
    if params.seed.is_empty() {
        return Err("高强度加密需要 seed".into());
    }
    if params.seed_in_intro && !seed_fits_intro(&params.seed) {
        return Err("只有 40 位以内的纯数字 seed 能写进片头；换成随机 seed，或者不写进片头".into());
    }
    if !VIDEO_KBPS.contains(&params.video_kbps) {
        return Err(format!(
            "隐藏视频码率要在 {}–{} kbps 之间：载体一共只装约 2880 kbps，还要留给声音和纠错",
            VIDEO_KBPS.start(),
            VIDEO_KBPS.end()
        ));
    }
    let info = probe(tools, &params.input)?;
    let rate = params.video_kbps;
    progress(Progress { done: 0, total: 0 });

    let hidden = TempFile::new("h264")?;
    let hidden_path = hidden.path().to_string_lossy().into_owned();
    // fps with start_time=0 and the sound's first_pts=0 below: both start at
    // the source's time 0, so a stream that starts late or has gaps stays in
    // sync, as in the normal mode.
    let filter = hidden_filter(WIDTH, HEIGHT, true);
    let (b, maxrate, keyint) = (format!("{rate}k"), format!("{}k", rate * 11 / 10), FPS.to_string());
    run_ffmpeg(tools, &[
        "-i", &params.input, "-an", "-vf", &filter,
        "-c:v", "libx264", "-preset", "medium", "-b:v", &b, "-maxrate", &maxrate, "-bufsize", &b,
        "-bf", "0", "-g", &keyint, "-keyint_min", &keyint, "-sc_threshold", "0", "-x264-params", "aud=1",
        "-f", "h264", &hidden_path,
    ], control, "压缩隐藏视频")?;
    let h264 = std::fs::read(hidden.path()).map_err(|e| e.to_string())?;
    let (mut units, codec) = split_access_units(&h264)?;
    let frames = units.len();

    let audio = info.has_audio && params.audio_in_stream;
    let audio_mirror = info.has_audio && !params.audio_in_stream;
    if audio {
        let ogg = TempFile::new("ogg")?;
        let ogg_path = ogg.path().to_string_lossy().into_owned();
        let (kbps, packet) = (format!("{AUDIO_KBPS}k"), AUDIO_PACKET_MS.to_string());
        run_ffmpeg(tools, &[
            "-i", &params.input, "-vn", "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-b:a", &kbps,
            "-frame_duration", &packet, "-application", "audio", "-f", "ogg", &ogg_path,
        ], control, "压缩声音")?;
        units.extend(opus_packets(&std::fs::read(ogg.path()).map_err(|e| e.to_string())?)?);
        // Time order, sound first at equal times so it is never behind the picture.
        units.sort_by(|a, b| a.time(FPS).total_cmp(&b.time(FPS)).then(b.audio.cmp(&a.audio)));
    }
    // Real data only; the pacing filler in the stream is not part of the video's rate.
    let data_bytes: usize = units.iter().map(|u| RECORD_HEADER + u.data.len()).sum();
    let (stream, starts) = pack_paced(&units, FPS);
    drop(units);
    drop(h264);
    let carriers = stream.len().div_ceil(PAYLOAD_BYTES).max(frames);

    let mut salt = [0u8; SALT_BYTES];
    getrandom::fill(&mut salt).map_err(|e| format!("取不到系统随机数: {e}"))?;
    let key = derive_key(&params.seed, &salt);
    let codec_bytes = codec_bytes(&codec)?;
    let header = StrongHeader {
        audio_in_stream: audio,
        audio_mirror,
        fps: FPS as u8,
        codec: codec_bytes,
        salt,
        seed: params.seed_in_intro.then(|| params.seed.clone()),
    };
    let layout = Yuv420Layout::packed(WIDTH, HEIGHT).map_err(|e| e.to_string())?;
    let intro_frame = intro::render_digits(&header.encode().map_err(|e| e.to_string())?, layout)?;
    let intro_frames = intro::frame_count(f64::from(FPS), intro::INTRO_SECONDS) as usize;

    // The mirrored track is built for an upload whose content starts after the intro second, like the normal mode's.
    let mirrored = if audio_mirror {
        control.checkpoint()?;
        Some(audio_pass(tools, &params.input, Mode::Scramble, 0, true, info.audio_channels, Some(intro::INTRO_SECONDS), control)?)
    } else {
        None
    };
    let audio_input = mirrored.as_ref().map(|f| f.path().to_string_lossy().into_owned());

    let dir = if params.output_dir.is_empty() { beside(&params.input)? } else { Path::new(&params.output_dir).to_path_buf() };
    let stem = Path::new(&params.input).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "video".into());
    let target = unused_path(dir.join(format!("{stem}.vatrix-strong.mp4")));
    let part = TempFile::beside(&target);
    let size = format!("{WIDTH}x{HEIGHT}");
    let mut encoder = command(tools.ffmpeg());
    encoder.args(["-v", "error", "-nostats", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", &size, "-r", &FPS.to_string(), "-i", "-"]);
    match &audio_input {
        // Shorter than the carrier when the stream ran late: the picture decides the length.
        Some(path) => encoder.args(["-i", path.as_str(), "-map", "0:v", "-map", "1:a"]),
        // Silence, endless: cut at the end of the picture. Without the script there is nothing to hear.
        None => encoder.args(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v", "-map", "1:a", "-shortest"]),
    };
    let mut encoder = encoder
        .args(["-c:v", "libx264", "-preset", "medium", "-crf", "16", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4"])
        .arg(part.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 ffmpeg（编码载体）: {e}"))?;
    let errors = drain_stderr(encoder.stderr.take());
    let mut stdin = encoder.stdin.take().ok_or("载体编码器没有输入管道")?;
    let total = (intro_frames + carriers) as u64;
    for _ in 0..intro_frames {
        if stdin.write_all(&intro_frame).is_err() {
            break;
        }
    }
    // The source once more, small and ten pictures a second, for the live preview; only when
    // someone shows it. Only a picture to look at: if it fails, the preview keeps its last one.
    let small = Yuv420Layout::packed(PREVIEW_SIZE.0, PREVIEW_SIZE.1).map_err(|e| e.to_string())?;
    let (pw, ph) = PREVIEW_SIZE;
    let preview_filter = format!(
        "fps={PREVIEW_FPS}:start_time=0,scale={pw}:{ph}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad={pw}:{ph}:(ow-iw)/2:(oh-ih)/2,format=yuv420p"
    );
    let mut source = on_preview
        .is_some()
        .then(|| {
            command(tools.ffmpeg())
                .args(["-v", "error", "-nostats", "-i", &params.input, "-an", "-vf", &preview_filter])
                .args(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .ok()
        })
        .flatten()
        .map(Helper);
    // Read on a thread a few pictures ahead, so the carrier loop never waits for the decode.
    let (pictures, ready) = std::sync::mpsc::sync_channel::<Vec<u8>>(8);
    if let Some(mut out) = source.as_mut().and_then(|helper| helper.0.stdout.take()) {
        let size = small.buffer_len();
        std::thread::spawn(move || {
            loop {
                let mut next = vec![0u8; size];
                if out.read_exact(&mut next).is_err() || pictures.send(next).is_err() {
                    break;
                }
            }
        });
    }
    let step = FPS as usize / PREVIEW_FPS;
    let mut taken = 0;
    let mut picture = vec![128u8; small.buffer_len()];
    let mut last_preview: Option<Instant> = None;
    let mut frame = vec![0u8; WIDTH * HEIGHT * 3 / 2];
    for i in 0..carriers {
        if let Err(error) = control.checkpoint() {
            drop(stdin);
            kill(&mut [&mut encoder]);
            let _ = encoder.wait();
            return Err(error);
        }
        let (payload, first_record) = carrier_slice(&stream, &starts, i);
        paint_carrier(&seal_carrier(&key, i as u32, first_record, &payload), &mut frame);
        if stdin.write_all(&frame).is_err() {
            break; // the encoder died; its log says why
        }
        // Nobody looking: take no pictures, so the reading thread blocks on its full
        // channel and the small decode on its full pipe, idle until someone looks again.
        let looking = on_preview.is_some() && !control.is_preview_hidden();
        // Carrier i holds the data due at hidden frame i (or a little later); the small decode
        // gives one picture every `step` frames. Not decoded that far yet: keep the last one.
        while looking && i < frames && taken <= i / step {
            let Ok(next) = ready.try_recv() else { break };
            picture = next;
            taken += 1;
        }
        if looking
            && let Some(send) = on_preview.as_mut()
            && last_preview.is_none_or(|at| at.elapsed() >= PREVIEW_INTERVAL)
        {
            last_preview = Some(Instant::now());
            // Only a picture to look at: one that cannot be made is skipped, the job goes on.
            if let Ok(pair) = preview::pair((small, &picture), (layout, &frame)) {
                send(pair);
            }
        }
        progress(Progress { done: (intro_frames + i + 1) as u64, total });
    }
    // The reading thread ends once its channel or the killed decoder's pipe closes.
    drop(ready);
    drop(source);
    drop(stdin);
    if !wait(&mut encoder) {
        return Err(format!("编码载体失败: {}", errors.join().unwrap_or_default().trim()));
    }
    part.finish(&target)?;
    Ok(StrongResult {
        output: target.to_string_lossy().into_owned(),
        salt: salt.iter().map(|b| format!("{b:02x}")).collect(),
        codec,
        fps: FPS,
        audio,
        audio_mirror,
        frames,
        carriers,
        hidden_kbps: (data_bytes as f64 * 8.0 / (frames as f64 / f64::from(FPS)) / 1000.0).round() as u32,
    })
}

#[cfg(test)]
mod tests {
    use sha2::Digest;

    use super::*;

    fn hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    // Reference values computed with viewer/strong.js (2026-12-04); the browser
    // decodes what this module encodes, so any drift between them must fail here.
    #[test]
    fn matches_the_browser_format_byte_for_byte() {
        let data: Vec<u8> = (0..RS_K as u32).map(|i| i as u8).collect();
        assert_eq!(hex(&rs_encode(&data)), "28a63541dcec4e03805a3a66c05fc5bc8efa595a4f339290ccedb7067a60be10");

        let salt: [u8; SALT_BYTES] = std::array::from_fn(|i| (i * 7 + 3) as u8);
        let key = derive_key("飞剑渡劫 test-123", &salt);
        let payload: Vec<u8> = (0..PAYLOAD_BYTES).map(|i| ((i * 31 + 7) & 255) as u8).collect();
        let coded = seal_carrier(&key, 42, 777, &payload);
        assert_eq!(hex(&coded), "6b0511b5140cbe7e614d4d20fdc0c32dcb30f3eee52d5a206783249f32201ccd");

        let mut frame = vec![0u8; WIDTH * HEIGHT * 3 / 2];
        paint_carrier(&coded, &mut frame);
        assert_eq!(hex(&frame), "b2305ae013504f8f2fb0ab0818f89ba4f2269b29ee14302a34770a43a80cf7b1");

        let units = [
            Unit { index: 0, key: true, audio: false, data: vec![0, 0, 0, 1, 9, 16, 1, 2, 3].into() },
            Unit { index: 0, key: true, audio: true, data: vec![5, 6, 7].into() },
        ];
        assert_eq!(hex(&pack_records(&units).0), "fd3019ddb40d4b74f74684a96ca18a9bf1d06c5e66cb9ef7908063de8183ac27");
    }

    #[test]
    fn carrier_slices_cover_the_stream_and_point_at_record_starts() {
        let units: Vec<Unit> = (0..30)
            .map(|index| Unit { index, key: index % 10 == 0, audio: false, data: vec![index as u8; 3000 + index as usize * 211].into() })
            .collect();
        let (stream, starts) = pack_records(&units);
        let count = stream.len().div_ceil(PAYLOAD_BYTES);
        let mut joined = Vec::new();
        for i in 0..count {
            let (payload, first) = carrier_slice(&stream, &starts, i);
            if first != NO_RECORD {
                assert!(starts.contains(&(i * PAYLOAD_BYTES + first as usize)));
            }
            joined.extend_from_slice(&payload);
        }
        assert_eq!(&joined[..stream.len()], &stream[..]);
        assert_eq!(carrier_slice(&stream, &starts, count + 3).1, NO_RECORD);
    }

    /// Small frames and sound packets, far below the carrier's rate: pacing
    /// must hold every record back to its own carrier, never earlier.
    #[test]
    fn paced_records_never_start_before_their_carrier() {
        let mut units: Vec<Unit> = (0..90)
            .map(|index| Unit { index, key: index % 30 == 0, audio: false, data: vec![1u8; 2000].into() })
            .chain((0..150).map(|index| Unit { index, key: true, audio: true, data: vec![2u8; 160].into() }))
            .collect();
        units.sort_by(|a, b| a.time(FPS).total_cmp(&b.time(FPS)).then(b.audio.cmp(&a.audio)));
        let (stream, starts) = pack_paced(&units, FPS);
        let mut real = 0;
        for &start in &starts {
            let flags = stream[start + 4];
            let index = u32::from_le_bytes(stream[start + 5..start + 9].try_into().unwrap());
            if flags & FILLER != 0 {
                continue;
            }
            let unit = Unit { index, key: false, audio: flags & 2 != 0, data: Cow::Borrowed(&[]) };
            let due = (unit.time(FPS) * f64::from(FPS)).floor() as usize;
            assert!(start / PAYLOAD_BYTES >= due, "record due at carrier {due} starts in carrier {}", start / PAYLOAD_BYTES);
            real += 1;
        }
        assert_eq!(real, units.len());
        // Fillers keep the stream contiguous: walking lengths from 0 visits every start.
        let mut at = 0;
        for &start in &starts {
            assert_eq!(at, start);
            at += RECORD_HEADER + u32::from_le_bytes(stream[at..at + 4].try_into().unwrap()) as usize;
        }
        assert_eq!(at, stream.len());
    }
}
