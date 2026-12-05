//! `vatrix`: the desktop app's scramble and restore on the command line, for
//! servers, scripts and Linux. Same pipeline, same defaults, same output.

use std::io::{IsTerminal, Write};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Instant;

use clap::{Parser, Subcommand};
use vatrix_pipeline::ffmpeg::{
    self, CANCELLED, JobControl, JobParams, JobResult, Mode, Progress, Tools, hardware_encoder,
};
use vatrix_pipeline::settings::{SharePlan, defaults, nearest_stop, share_text, tile_stops};
use vatrix_pipeline::strong::{self, StrongParams};

#[derive(Parser)]
#[command(
    name = "vatrix",
    version,
    about = "Vatrix 命令行：把视频加密（默认高强度，或打乱方块）后上传，或把打乱的视频还原",
    after_help = "需要 ffmpeg 和 ffprobe：放在 vatrix 旁边、在 PATH 里，或用环境变量 VATRIX_FFMPEG_DIR 指定目录。\n\
                  按 Ctrl+C 取消，不会留下半截文件。"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// 查看视频信息；加密过的视频会列出读到的参数
    Probe {
        file: String,
        /// 以 JSON 输出
        #[arg(long)]
        json: bool,
    },
    /// 加密：默认高强度加密，输出「原名.vatrix-strong.mp4」；加 --tiles 改为打乱方块，
    /// 输出「原名.vatrix-t<tile>m<margin>-inv.mp4」（关了反色没有 -inv）
    Scramble(ScrambleArgs),
    /// 解密还原：参数从片头二维码或元数据读出，读不到时用 --width/--height/--tile 手动给
    Restore(RestoreArgs),
}

#[derive(clap::Args)]
struct ScrambleArgs {
    input: String,
    /// 输出目录，默认与视频相同
    #[arg(short, long)]
    output: Option<String>,
    /// 数字或任意文字。高强度加密不给时自动生成 38 位随机 seed；打乱方块不给时用默认 seed
    #[arg(long, conflicts_with = "random_seed")]
    seed: Option<String>,
    /// 用随机 seed（高强度加密本来就是；打乱方块用 12 位随机数字），结束时打印出来
    #[arg(long)]
    random_seed: bool,
    /// 不把 seed 写进片头二维码（观众要另外拿到 seed）
    #[arg(long)]
    no_seed_in_intro: bool,
    /// 高强度加密时藏起来的视频码率（kbps），默认 2500；载体最多装约 2800
    #[arg(long, conflicts_with = "tiles")]
    video_kbps: Option<u32>,
    /// 高强度加密时声音不放进加密数据，照旧做频谱翻转（音质好些，但听得出旋律）
    #[arg(long, conflicts_with = "tiles")]
    no_strong_audio: bool,
    /// 不做高强度加密，改为打乱方块：画质更接近原片，B 站和 YouTube 都能用，但不是真加密
    #[arg(long)]
    tiles: bool,
    /// 高强度加密（现在是默认，这个开关只为兼容旧脚本）
    #[arg(long, hide = true, conflicts_with = "tiles")]
    strong: bool,
    /// 打乱方块：方块边长，16–256 的偶数，最好能整除视频宽高；不给时取默认值最近的整除档
    #[arg(long, value_parser = parse_tile, requires = "tiles")]
    tile: Option<usize>,
    /// 打乱方块：方块护边（传 B 站建议 0）
    #[arg(long, requires = "tiles")]
    margin: Option<usize>,
    /// 打乱方块：不反色
    #[arg(long, requires = "tiles")]
    no_invert: bool,
    /// 打乱方块：不加 1 秒片头二维码（观众就得手动填参数）
    #[arg(long, requires = "tiles")]
    no_intro: bool,
    /// 打乱方块：不做音频频谱翻转
    #[arg(long, requires = "tiles")]
    no_audio: bool,
    /// 打乱方块：只用 CPU 编码（libx264），不用显卡
    #[arg(long, requires = "tiles")]
    cpu: bool,
}

#[derive(clap::Args)]
struct RestoreArgs {
    input: String,
    /// 输出目录，默认与视频相同
    #[arg(short, long)]
    output: Option<String>,
    /// 片头里没有 seed 时要给（不给就用默认 seed）；给了会覆盖片头里的
    #[arg(long)]
    seed: Option<String>,
    /// 手动参数：加密前的原始宽度（视频里读不到参数时用）
    #[arg(long, requires_all = ["height", "tile"])]
    width: Option<usize>,
    /// 手动参数：加密前的原始高度
    #[arg(long, requires_all = ["width", "tile"])]
    height: Option<usize>,
    /// 手动参数：方块边长
    #[arg(long, requires_all = ["width", "height"])]
    tile: Option<usize>,
    // The switches below only describe a file given by hand: with the file's
    // own parameters they would be silently ignored, so they require --width.
    /// 手动参数：方块护边
    #[arg(long, default_value_t = 0, requires = "width")]
    margin: usize,
    /// 手动参数：视频开头有 1 秒 Vatrix 片头
    #[arg(long, requires = "width")]
    intro: bool,
    /// 手动参数：加密时做了反色
    #[arg(long, requires = "width")]
    invert: bool,
    /// 手动参数：加密时做了音频频谱翻转
    #[arg(long, requires = "width")]
    audio: bool,
    /// 只用 CPU 编码（libx264），不用显卡
    #[arg(long)]
    cpu: bool,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let outcome = Tools::locate().and_then(|tools| match cli.command {
        Command::Probe { file, json } => probe(&tools, &file, json),
        Command::Scramble(args) => scramble(&tools, args),
        Command::Restore(args) => restore(&tools, args),
    });
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) if error == CANCELLED => {
            eprintln!("\n已取消，没有生成文件。");
            ExitCode::from(130)
        }
        Err(error) => {
            eprintln!("\n错误：{error}");
            ExitCode::FAILURE
        }
    }
}

fn probe(tools: &Tools, file: &str, json: bool) -> Result<(), String> {
    let info = ffmpeg::probe(tools, file)?;
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&info).map_err(|e| e.to_string())?
        );
        return Ok(());
    }
    println!("{}", info.path);
    println!(
        "  {}×{} · {:.2} fps · {:.1} 秒 · {} · {}",
        info.width,
        info.height,
        info.fps,
        info.duration,
        info.codec,
        if info.has_audio {
            format!("音轨 {} 声道", info.audio_channels)
        } else {
            "无音轨".into()
        }
    );
    if let Some(strong) = &info.strong {
        println!(
            "  高强度加密视频：声音{}，seed {}；用桌面程序播放，或上传 B 站后用浏览器插件看",
            if strong.audio { "在加密流里" } else if strong.audio_mirror { "频谱翻转" } else { "无" },
            strong.seed.as_deref().unwrap_or("片头里没有")
        );
        return Ok(());
    }
    let Some(hint) = &info.hint else {
        println!("  没有读到 Vatrix 参数（普通视频，或片头和元数据都没了）");
        return Ok(());
    };
    println!(
        "  加密视频：原始 {}×{}，tile {}，margin {}，反色 {}，片头 {}，音频翻转 {}，seed {}",
        hint.width,
        hint.height,
        hint.tile,
        hint.margin,
        yes(hint.invert),
        yes(hint.intro_ms > 0),
        yes(hint.audio_mirror),
        hint.seed.as_deref().unwrap_or("片头里没有")
    );
    Ok(())
}

fn scramble(tools: &Tools, args: ScrambleArgs) -> Result<(), String> {
    let info = ffmpeg::probe(tools, &args.input)?;
    if info.hint.is_some() || info.strong.is_some() {
        return Err("这个视频已经加密过了；要还原请用 vatrix restore".into());
    }
    if !args.tiles {
        return scramble_strong(tools, args);
    }
    let defaults = defaults();
    let (width, height) = (info.width, info.height);
    let divides = |tile: usize| width % tile == 0 && height % tile == 0;
    let stops = tile_stops(width, height);
    let tile = args
        .tile
        .unwrap_or_else(|| nearest_stop(&stops, defaults.tile));
    if !divides(tile) {
        // tile_stops falls back to plain multiples of 16 when hardly any tile divides the frame.
        let advice = if stops.iter().all(|&t| divides(t)) {
            format!("能整除的有 {stops:?}")
        } else {
            "这个尺寸没有合适的整除档，哪个 tile 都要补边".to_string()
        };
        eprintln!(
            "提示：tile {tile} 不能整除 {width}×{height}，要补边，平台可能再缩放一次；{advice}"
        );
    }
    let seed = match (args.seed, args.random_seed) {
        (Some(seed), _) => seed,
        (None, true) => random_seed(),
        (None, false) => defaults.seed.clone(),
    };
    let intro = !args.no_intro;
    let params = JobParams {
        input: args.input,
        output_dir: args.output.unwrap_or_default(),
        mode: Mode::Scramble,
        width: info.width,
        height: info.height,
        tile,
        margin: args.margin.unwrap_or(defaults.margin),
        seed,
        invert: !args.no_invert,
        intro,
        seed_in_intro: intro && !args.no_seed_in_intro,
        gpu: !args.cpu,
        audio_ms: 0,
        audio_mirror: !args.no_audio,
    };
    eprintln!(
        "加密 {}×{}：tile {}，margin {}，seed {}{}",
        params.width,
        params.height,
        params.tile,
        params.margin,
        params.seed,
        if params.seed_in_intro {
            "（写进片头）"
        } else {
            ""
        }
    );
    let result = run(tools, &params, "加密")?;
    let (share, _) = share_text(&SharePlan {
        width: params.width,
        height: params.height,
        tile: params.tile,
        margin: params.margin,
        seed: &params.seed,
        invert: params.invert && !result.invert_off_for_hdr,
        audio_mirror: result.audio_mirror,
    });
    eprintln!("\n观看参数（贴进简介或发给观众）：\n{share}");
    println!("{}", result.output);
    Ok(())
}

fn restore(tools: &Tools, args: RestoreArgs) -> Result<(), String> {
    let info = ffmpeg::probe(tools, &args.input)?;
    if info.strong.is_some() {
        return Err("这是高强度加密的视频，命令行还原不了；用桌面程序播放，或上传 B 站后用浏览器插件看".into());
    }
    let mut params = JobParams {
        input: args.input,
        output_dir: args.output.unwrap_or_default(),
        mode: Mode::Restore,
        width: 0,
        height: 0,
        tile: 0,
        margin: args.margin,
        seed: String::new(),
        invert: args.invert,
        intro: args.intro,
        seed_in_intro: false,
        gpu: !args.cpu,
        audio_ms: 0,
        audio_mirror: args.audio,
    };
    match (&info.hint, args.width, args.height, args.tile) {
        (hint, Some(width), Some(height), Some(tile)) => {
            if hint.is_some() {
                eprintln!(
                    "提示：视频里读得到参数，按你手动给的还原；反色、片头、音频只看 --invert --intro --audio"
                );
            }
            (params.width, params.height, params.tile) = (width, height, tile);
            params.seed = args.seed.unwrap_or_else(|| defaults().seed.clone());
        }
        (Some(hint), ..) => {
            (params.width, params.height, params.tile, params.margin) =
                (hint.width, hint.height, hint.tile, hint.margin);
            (params.invert, params.intro) = (hint.invert, hint.intro_ms > 0);
            (params.audio_ms, params.audio_mirror) = (hint.audio_ms, hint.audio_mirror);
            params.seed = match (args.seed, &hint.seed) {
                (Some(seed), _) => seed,
                (None, Some(seed)) => seed.clone(),
                (None, None) => {
                    eprintln!(
                        "提示：片头里没有 seed，用的是默认 seed；不是你加密的视频，请加 --seed"
                    );
                    defaults().seed.clone()
                }
            };
        }
        (None, ..) => {
            return Err("视频里读不到 Vatrix 参数；请用 --width --height --tile（以及 --margin --intro --invert --audio --seed）手动给".into());
        }
    }
    eprintln!(
        "还原成 {}×{}：tile {}，margin {}，seed {}",
        params.width, params.height, params.tile, params.margin, params.seed
    );
    let result = run(tools, &params, "解密")?;
    println!("{}", result.output);
    Ok(())
}

/// Runs the job with a progress line on a terminal; Ctrl+C cancels it cleanly.
/// High-strength encryption: the whole source, encrypted, painted as data blocks.
fn scramble_strong(tools: &Tools, args: ScrambleArgs) -> Result<(), String> {
    // The default seed is public; an encryption under it protects nothing.
    let seed = match args.seed {
        Some(seed) => seed,
        None => strong::random_seed()?,
    };
    if seed.chars().count() < 16 && !args.random_seed {
        eprintln!("提示：seed 很短，别人能一个个试出来；不给 --seed 时会自动生成 38 位随机 seed");
    }
    let control = cancellable()?;
    let started = Instant::now();
    let live = std::io::stderr().is_terminal();
    let params = StrongParams {
        input: args.input,
        output_dir: args.output.unwrap_or_default(),
        seed: seed.clone(),
        seed_in_intro: !args.no_seed_in_intro,
        video_kbps: args.video_kbps.unwrap_or(strong::DEFAULT_VIDEO_KBPS),
        audio_in_stream: !args.no_strong_audio,
    };
    let result = strong::encode(tools, &params, &control, &mut progress_line("高强度加密", started))?;
    let sound = match (result.audio, result.audio_mirror) {
        (true, _) => "，声音一起加密",
        (_, true) => "，声音照旧频谱翻转",
        _ => "，原视频没有声音",
    };
    eprintln!(
        "{}高强度加密完成：{} 帧，隐藏视频约 {} kbps{sound}，用时 {}",
        if live { CLEAR_LINE } else { "" },
        result.frames,
        result.hidden_kbps,
        clock(started.elapsed().as_secs_f64())
    );
    if params.seed_in_intro {
        eprintln!("参数和 seed 都在片头二维码里：装了插件的人打开就能看。seed：{seed}");
    } else {
        eprintln!("参数在片头二维码里，seed 没写进去，只发给要看的人：{seed}");
    }
    // The line userscript/src/strong.js `strongMeta` reads (`strongLine` writes the same):
    // in the description, it stands in for an intro that was cut or cannot be read.
    let sound = match (result.audio, result.audio_mirror) {
        (true, _) => " audio=opus",
        (_, true) => " audio=mirror",
        _ => "",
    };
    let public_seed = if params.seed_in_intro { format!(" seed={seed}") } else { String::new() };
    eprintln!(
        "观看参数（贴进简介，片头读不到时插件和桌面程序认这一行）：\nVatrix高强度 salt={} codec={} fps={}{sound}{public_seed}",
        result.salt, result.codec, result.fps
    );
    println!("{}", result.output);
    Ok(())
}

/// A job control that Ctrl+C cancels.
fn cancellable() -> Result<Arc<JobControl>, String> {
    let control = Arc::new(JobControl::default());
    let handle = control.clone();
    ctrlc::set_handler(move || handle.cancel()).map_err(|e| e.to_string())?;
    Ok(control)
}

/// The progress line on a terminal (nothing when stderr is not one):
/// frames done, speed, time left; `total` 0 means not countable yet.
fn progress_line(verb: &str, started: Instant) -> impl FnMut(Progress) + '_ {
    let live = std::io::stderr().is_terminal();
    let mut shown = Instant::now();
    move |Progress { done, total: of }| {
        if !live || (shown.elapsed().as_millis() < 200 && done < of) {
            return;
        }
        shown = Instant::now();
        // Clear the whole line first: widths of Chinese text and numbers vary.
        if of == 0 {
            eprint!("{CLEAR_LINE}{verb}：准备中…");
        } else {
            let fps = done as f64 / started.elapsed().as_secs_f64().max(0.001);
            let left = of.saturating_sub(done) as f64 / fps.max(0.001);
            eprint!("{CLEAR_LINE}{verb}中 {done}/{of} 帧 · {:.0} 帧/秒 · 剩余 {}", fps, clock(left));
        }
        let _ = std::io::stderr().flush();
    }
}

fn run(tools: &Tools, params: &JobParams, verb: &str) -> Result<JobResult, String> {
    let control = cancellable()?;
    if params.gpu && hardware_encoder(tools).is_none() {
        eprintln!("没有可用的显卡编码器，用 CPU（libx264）");
    }
    let live = std::io::stderr().is_terminal();
    let started = Instant::now();
    let result = ffmpeg::run_job_with_preview(tools, params, &control, progress_line(verb, started), |_| {})?;
    eprintln!(
        "{}{verb}完成：{} 帧，用时 {}，编码器 {}{}",
        if live { CLEAR_LINE } else { "" },
        result.frames,
        clock(started.elapsed().as_secs_f64()),
        result.encoder,
        if result.invert_off_for_hdr {
            "；HDR 视频不支持反色，已自动关闭"
        } else {
            ""
        }
    );
    Ok(result)
}

/// Back to the start of the line and erase it, for the progress line on a terminal.
const CLEAR_LINE: &str = "\r\x1b[2K";

/// `--tile` for scrambling: an even tile in the app's slider range, so the
/// desktop app can restore the upload by hand if its parameters get lost.
fn parse_tile(text: &str) -> Result<usize, String> {
    let tile: usize = text.parse().map_err(|_| format!("{text} 不是整数"))?;
    if (16..=256).contains(&tile) && tile % 2 == 0 {
        return Ok(tile);
    }
    Err("tile 要是 16–256 之间的偶数".into())
}

/// 0:42, 12:05, 1:02:05.
fn clock(seconds: f64) -> String {
    let whole = seconds.ceil() as u64;
    let (h, m, s) = (whole / 3600, whole / 60 % 60, whole % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

fn yes(flag: bool) -> &'static str {
    if flag { "有" } else { "无" }
}

/// Twelve random digits, the first never 0, like the app's 随机 button. The
/// randomness is std's hash keys, which come from the OS: no extra crate.
fn random_seed() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::BuildHasher;
    (0..12usize)
        .map(|i| {
            let byte = RandomState::new().hash_one(i) as u8;
            char::from(b'0' + if i == 0 { 1 + byte % 9 } else { byte % 10 })
        })
        .collect()
}
