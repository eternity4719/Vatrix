// Typed wrappers around the Tauri commands in src-tauri/src/lib.rs.
import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface PlanParams {
  width: number;
  height: number;
  tile: number;
  margin: number;
}

/** Source padded up to a tile multiple (replicated edge pixels), cropped back on restore. */
export interface WorkSize {
  width: number;
  height: number;
  pad_right: number;
  pad_bottom: number;
}

export interface PlanPreview {
  work: WorkSize;
  columns: number;
  rows: number;
  tile_count: number;
  upload_width: number;
  upload_height: number;
}

/** Geometry a scrambled file carries in its metadata (never the seed). */
export interface PlanHint {
  width: number;
  height: number;
  tile: number;
  margin: number;
  invert: boolean;
  /** Length of the QR intro at the start of the file; 0 when there is none. */
  intro_ms: number;
  /** Numeric seed carried by the intro QR code, as a decimal string. */
  seed: string | null;
  /** Audio block length in ms, 0 = untouched. */
  audio_ms: number;
  /** The audio spectrum was mirrored too; false for files from before the mirror. */
  audio_mirror: boolean;
}

export interface VideoInfo {
  path: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  frames: number;
  codec: string;
  has_audio: boolean;
  audio_channels: number;
  hint: PlanHint | null;
  /** A high-strength upload (version-2 intro): what playing it needs besides, perhaps, the seed. */
  strong: StrongHint | null;
}

/** The version-2 intro of a high-strength upload (pipeline::ffmpeg::StrongHint). */
export interface StrongHint {
  /** Hex. */
  salt: string;
  /** avc1.PPCCLL */
  codec: string;
  fps: number;
  /** The sound is in the encrypted stream; the file's own track is silence. */
  audio: boolean;
  /** The file's own track is the mirrored sound. */
  audioMirror: boolean;
  seed: string | null;
  /** Seconds of QR intro before the carrier. */
  intro: number;
}

/** High-strength encryption of one file (pipeline::strong::StrongParams). */
export interface StrongJobParams {
  input: string;
  outputDir: string;
  seed: string;
  /** Put the seed into the intro QR (anyone with the script can watch); digits only, at most 40. */
  seedInIntro: boolean;
  videoKbps: number;
  /** The sound travels in the encrypted stream; otherwise the upload's track is spectrum-mirrored. */
  audioInStream: boolean;
}

export interface StrongJobResult {
  output: string;
  salt: string;
  codec: string;
  fps: number;
  /** The sound is in the encrypted stream. */
  audio: boolean;
  /** The upload's own track is the mirrored sound. */
  audio_mirror: boolean;
  frames: number;
  carriers: number;
  hidden_kbps: number;
}

/** Hidden picture rate the app asks for (pipeline::strong::DEFAULT_VIDEO_KBPS). */
export const STRONG_VIDEO_KBPS = 2500;

export type Mode = "scramble" | "restore";

export interface JobParams extends PlanParams {
  input: string;
  outputDir: string;
  mode: Mode;
  seed: string;
  invert: boolean;
  /** Scramble: prepend the one-second QR intro. Restore: skip the intro of the input. */
  intro: boolean;
  /** Scramble only: put the numeric seed into the intro QR code. */
  seedInIntro: boolean;
  /** Encode with the machine's hardware encoder if one works; otherwise libx264. */
  gpu: boolean;
  /** Reverse time inside audio blocks of this many ms (older files only); 0 = no reversal. Self-inverse. */
  audioMs: number;
  /** Mirror the 164 Hz–10 kHz spectrum so voices are unrecognisable. Self-inverse. */
  audioMirror: boolean;
}

export interface Progress {
  done: number;
  total: number;
}

export interface JobResult {
  output: string;
  frames: number;
  intro_frames: number;
  work: WorkSize;
  upload_width: number;
  upload_height: number;
  /** ffmpeg encoder name actually used, e.g. "libx264" or "h264_nvenc". */
  encoder: string;
  /** Audio block length applied; 0 when the audio was left alone. */
  audio_ms: number;
  /** Whether the spectrum mirror ran as well. */
  audio_mirror: boolean;
  /** Inversion was asked for but left out, the source being HDR. */
  invert_off_for_hdr: boolean;
}

/** "频谱翻转", "分块倒放 250 ms", both joined, or "未处理". */
export function describeAudio(result: Pick<JobResult, "audio_ms" | "audio_mirror">): string {
  const parts = [result.audio_mirror && "频谱翻转", result.audio_ms > 0 && `分块倒放 ${result.audio_ms} ms`].filter(Boolean);
  return parts.length ? parts.join(" + ") : "未处理";
}

/** The hardware encoder `gpu` jobs will use on this machine. */
export interface EncoderInfo {
  codec: string;
  label: string;
}

/** Rejects with the core crate's error message when the parameters are invalid. */
export function planPreview(params: PlanParams): Promise<PlanPreview> {
  return invoke<PlanPreview>("plan_preview", { ...params });
}

/** A file passed on the command line or via VATRIX_OPEN, if any. */
export function initialFile(): Promise<string | null> {
  return invoke<string | null>("initial_file");
}

/** Detected once per process by test-encoding a frame; null means jobs use libx264. */
export function hardwareEncoder(): Promise<EncoderInfo | null> {
  return invoke<EncoderInfo | null>("hardware_encoder");
}

export function probeVideo(path: string): Promise<VideoInfo> {
  return invoke<VideoInfo>("probe_video", { path });
}

/** The frame a running job last read and the frame it wrote for it, downscaled. */
export interface FramePair {
  input: ImageData;
  output: ImageData;
}

/** Wire format from pipeline/src/preview.rs: four u16 sizes, then two RGBA blocks. */
function parseFramePair(buffer: ArrayBuffer): FramePair {
  const view = new DataView(buffer);
  const [inWidth, inHeight, outWidth, outHeight] = [0, 2, 4, 6].map((at) => view.getUint16(at, true));
  const inBytes = inWidth * inHeight * 4;
  return {
    input: new ImageData(new Uint8ClampedArray(buffer, 8, inBytes), inWidth, inHeight),
    output: new ImageData(new Uint8ClampedArray(buffer, 8 + inBytes, outWidth * outHeight * 4), outWidth, outHeight),
  };
}

/**
 * Runs one scramble/restore job; `onProgress` fires from the worker thread as
 * frames go by, and `onPreview` about ten times a second with the current pair.
 */
export function runJob(
  params: JobParams,
  onProgress: (progress: Progress) => void,
  onPreview: (pair: FramePair) => void = () => {},
): Promise<JobResult> {
  const progress = new Channel<Progress>();
  progress.onmessage = onProgress;
  const preview = new Channel<ArrayBuffer>();
  preview.onmessage = (buffer) => onPreview(parseFramePair(buffer));
  return invoke<JobResult>("run_job", { params, onProgress: progress, onPreview: preview });
}

/**
 * Runs one high-strength encryption; pausing and cancelling work as for `runJob`.
 * `onPreview` gets the source picture and the carrier frame being written.
 */
export function runStrongJob(
  params: StrongJobParams,
  onProgress: (progress: Progress) => void,
  onPreview: (pair: FramePair) => void = () => {},
): Promise<StrongJobResult> {
  const progress = new Channel<Progress>();
  progress.onmessage = onProgress;
  const preview = new Channel<ArrayBuffer>();
  preview.onmessage = (buffer) => onPreview(parseFramePair(buffer));
  return invoke<StrongJobResult>("run_strong_job", { params, onProgress: progress, onPreview: preview });
}

/** The frame at `seconds` as a high-strength upload carries it, and the carrier frame it becomes. */
export async function strongPreview(input: string, seconds: number): Promise<FramePair> {
  return parseFramePair(await invoke<ArrayBuffer>("strong_preview", { input, seconds }));
}

/** Pauses or resumes the running job between frames; false when none is running. */
export function setJobPaused(paused: boolean): Promise<boolean> {
  return invoke<boolean>("set_job_paused", { paused });
}

/** Tells the running job whether its live preview is on screen; false when none is running. */
export function setJobPreview(visible: boolean): Promise<boolean> {
  return invoke<boolean>("set_job_preview", { visible });
}

/** Stops the running job; its `runJob` then rejects and no output is left. False when none is running. */
export function cancelJob(): Promise<boolean> {
  return invoke<boolean>("cancel_job");
}

/**
 * A URL the webview can stream `path` from, Range requests and all. Only
 * files passed through here are readable over the asset protocol, and its
 * responses carry CORS headers, so a crossOrigin video stays usable by
 * WebGL and Web Audio.
 */
export async function playbackUrl(path: string): Promise<string> {
  await invoke("allow_playback", { path });
  return convertFileSrc(path);
}

/** A blob URL for one frame of `path`; revoke it when done. */
/** One moment of a source and the plan to try on it, see `scramblePreview`. */
export interface PreviewParams {
  input: string;
  seconds: number;
  width: number;
  height: number;
  tile: number;
  margin: number;
  seed: string;
  invert: boolean;
}

/** The frame at `seconds` and the same frame scrambled with the plan, before any job runs. */
export async function scramblePreview(params: PreviewParams): Promise<FramePair> {
  return parseFramePair(await invoke<ArrayBuffer>("scramble_preview", { params }));
}

export async function snapshotUrl(path: string, seconds: number): Promise<string> {
  const bytes = await invoke<ArrayBuffer>("snapshot", { path, seconds });
  return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
}
