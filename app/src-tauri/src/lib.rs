//! Tauri shell around `vatrix_pipeline` and `vatrix_core`. Commands are the
//! only surface the frontend sees; keep them thin and let the pipeline crate
//! (shared with the command line) and the core crate do the work.

use vatrix_pipeline::ffmpeg;
use vatrix_pipeline::strong::{self, StrongParams, StrongResult};

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody, Response};
use tauri::{AppHandle, Manager, State};
use vatrix_core::{Yuv420Layout, Yuv420Plan, seeded_permutation};

use ffmpeg::{JobControl, JobParams, JobResult, Progress, Tools, VideoInfo, WorkSize};

/// The running job's pause switch, if a job is running.
#[derive(Default)]
struct ActiveJob(Mutex<Option<Arc<JobControl>>>);

impl ActiveJob {
    /// Takes the one job slot for a new job's control, or fails while another
    /// runs: a second would leave the first unpausable and could write the
    /// same output file. The slot frees when the returned guard drops.
    fn claim(&self) -> Result<(Arc<JobControl>, JobSlot<'_>), String> {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            return Err("已有任务在运行，请等它结束".into());
        }
        let control = Arc::new(JobControl::default());
        *slot = Some(control.clone());
        Ok((control, JobSlot(self)))
    }
}

struct JobSlot<'a>(&'a ActiveJob);

impl Drop for JobSlot<'_> {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// The hardware encoder jobs use with "GPU" on, so the UI can name it up front.
#[derive(Debug, Serialize)]
struct EncoderInfo {
    codec: &'static str,
    label: &'static str,
}

#[tauri::command]
async fn hardware_encoder() -> Result<Option<EncoderInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let tools = Tools::locate()?;
        Ok(ffmpeg::hardware_encoder(&tools).map(|encoder| EncoderInfo {
            codec: encoder.codec(),
            label: encoder.label(),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Geometry the UI shows before scrambling: padding, grid and upload size.
#[derive(Debug, Serialize)]
struct PlanPreview {
    work: WorkSize,
    columns: usize,
    rows: usize,
    tile_count: usize,
    upload_width: usize,
    upload_height: usize,
}

/// Validates a tile/margin choice against a source size the same way the
/// scrambler will, so the UI can reject bad settings before touching ffmpeg.
#[tauri::command]
fn plan_preview(
    width: usize,
    height: usize,
    tile: usize,
    margin: usize,
) -> Result<PlanPreview, String> {
    ffmpeg::check_geometry(width, height, tile, margin)?;
    let work = ffmpeg::fit(width, height, tile);
    let layout = Yuv420Layout::packed(work.width, work.height).map_err(|e| e.to_string())?;
    let columns = work.width / tile.max(1);
    let rows = work.height / tile.max(1);
    let permutation = seeded_permutation(columns * rows, 0);
    let plan =
        Yuv420Plan::new(layout, tile, tile, margin, &permutation).map_err(|e| e.to_string())?;
    let scrambled = plan.scrambled_layout();
    Ok(PlanPreview {
        work,
        columns,
        rows,
        tile_count: columns * rows,
        upload_width: scrambled.width(),
        upload_height: scrambled.height(),
    })
}

#[tauri::command]
async fn probe_video(path: String) -> Result<VideoInfo, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::probe(&Tools::locate()?, &path))
        .await
        .map_err(|e| e.to_string())?
}

/// One frame as PNG bytes; the frontend turns it into a blob URL.
#[tauri::command]
async fn snapshot(path: String, seconds: f64) -> Result<Response, String> {
    let png = tauri::async_runtime::spawn_blocking(move || {
        ffmpeg::snapshot(&Tools::locate()?, &path, seconds)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(png))
}

/// One frame and the same frame scrambled with the given plan, see
/// [`ffmpeg::scramble_preview`]; raw bytes in the job preview's format.
#[tauri::command]
async fn scramble_preview(params: ffmpeg::PreviewParams) -> Result<Response, String> {
    let pair = tauri::async_runtime::spawn_blocking(move || {
        ffmpeg::scramble_preview(&Tools::locate()?, &params)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(pair))
}

/// A video handed to the app at launch: the first CLI argument (so "open
/// with" and dropping a file onto the executable work) or `VATRIX_OPEN`.
#[tauri::command]
fn initial_file() -> Option<String> {
    std::env::args()
        .nth(1)
        .filter(|arg| !arg.starts_with('-'))
        .or_else(|| std::env::var("VATRIX_OPEN").ok())
        .filter(|path| std::path::Path::new(path).is_file())
}

/// Scrambles or restores one file. Progress arrives on `on_progress` while
/// the job runs on a blocking thread; the result is the output path.
#[tauri::command]
async fn run_job(
    active: State<'_, ActiveJob>,
    params: JobParams,
    on_progress: Channel<Progress>,
    on_preview: Channel<InvokeResponseBody>,
) -> Result<JobResult, String> {
    let (control, _slot) = active.claim()?;
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg::run_job_with_preview(
            &Tools::locate()?,
            &params,
            &control,
            |progress| {
                let _ = on_progress.send(progress);
            },
            // Raw bytes: about a megabyte ten times a second, too much for JSON.
            |pictures| {
                let _ = on_preview.send(InvokeResponseBody::Raw(pictures));
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// High-strength encryption of one file; like `run_job`, the live previews
/// pair the source picture with the carrier frame being written.
#[tauri::command]
async fn run_strong_job(
    active: State<'_, ActiveJob>,
    params: StrongParams,
    on_progress: Channel<Progress>,
    on_preview: Channel<InvokeResponseBody>,
) -> Result<StrongResult, String> {
    let (control, _slot) = active.claim()?;
    tauri::async_runtime::spawn_blocking(move || {
        strong::encode_with_preview(
            &Tools::locate()?,
            &params,
            &control,
            &mut |progress| {
                let _ = on_progress.send(progress);
            },
            &mut |pictures| {
                let _ = on_preview.send(InvokeResponseBody::Raw(pictures));
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One frame of a source as a high-strength upload would carry it, and the
/// carrier frame it becomes; raw bytes in the job preview's format.
#[tauri::command]
async fn strong_preview(input: String, seconds: f64) -> Result<Response, String> {
    let pair = tauri::async_runtime::spawn_blocking(move || strong::preview(&Tools::locate()?, &input, seconds))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(pair))
}

/// Pauses or resumes the running job between frames. False when no job runs.
#[tauri::command]
fn set_job_paused(active: State<'_, ActiveJob>, paused: bool) -> bool {
    match active.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        Some(control) => {
            control.set_paused(paused);
            true
        }
        None => false,
    }
}

/// Whether anyone is looking at the running job's live preview: a high-strength
/// job stops decoding the source for it while nobody is. False when no job runs.
#[tauri::command]
fn set_job_preview(active: State<'_, ActiveJob>, visible: bool) -> bool {
    match active.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        Some(control) => {
            control.set_preview_hidden(!visible);
            true
        }
        None => false,
    }
}

/// Stops the running job; `run_job` then fails with [`ffmpeg::CANCELLED`]
/// and leaves no output. False when no job runs.
#[tauri::command]
fn cancel_job(active: State<'_, ActiveJob>) -> bool {
    match active.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        Some(control) => {
            control.cancel();
            true
        }
        None => false,
    }
}

/// Lets the webview stream this one file over the asset protocol, so the
/// player can show it. Nothing else on disk becomes readable.
#[tauri::command]
fn allow_playback(app: AppHandle, path: String) -> Result<(), String> {
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ActiveJob::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            plan_preview,
            initial_file,
            probe_video,
            snapshot,
            run_job,
            run_strong_job,
            set_job_paused,
            set_job_preview,
            cancel_job,
            scramble_preview,
            strong_preview,
            allow_playback,
            hardware_encoder
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
