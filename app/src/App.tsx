import { useCallback, useEffect, useRef, useState } from "react";
import { styled } from "@linaria/react";

import { ActionBar, type JobState } from "./components/ActionBar";
import { PixelField } from "./components/PixelField";
import { MARGIN_RANGE, PlanPanel, type PlanSettings, randomStrongSeed, snapToRange, tileStops } from "./components/PlanPanel";
import { nearestStop } from "./components/ui";
import { SourcePanel } from "./components/SourcePanel";
import { TitleBar } from "./components/TitleBar";
import {
  type FramePair,
  type Mode,
  STRONG_VIDEO_KBPS,
  type VideoInfo,
  cancelJob,
  initialFile,
  probeVideo,
  runJob,
  runStrongJob,
  setJobPaused,
} from "./ipc";
import defaultSettings from "./default-settings.json";
import { shareText } from "@vatrix/settings";
import { ProgressBarStatus, UserAttentionType, getCurrentWindow } from "@tauri-apps/api/window";
import { ask } from "@tauri-apps/plugin-dialog";

/** Above the pixel field. */
const Frame = styled.div`
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
`;

/** The video on the left, its settings in a column of their own on the right. */
const Main = styled.main`
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 16px;
  flex: 1;
  min-height: 0;
  padding: 16px;
`;

const SourceColumn = styled.div`
  min-height: 0;
`;

const SettingsColumn = styled.div`
  min-height: 0;
  margin-right: -8px;
  padding-right: 8px;
  overflow-y: auto;
`;

/** Seconds of the QR intro the desktop prepends (intro::INTRO_SECONDS). */
const INTRO_SECONDS = 1;
// v3: tile defaulted to 32 then; values saved under an older key would have hidden that.
// Since then (default 40) a saved tile is fitted to each video, so the key stays.
const SETTINGS_KEY = "vatrix.settings.v3";
/** Set once settings saved before high strength became the default have been switched to it. */
const STRONG_DEFAULT_KEY = "vatrix.strong-default.v1";
const DEFAULT_SETTINGS: PlanSettings & { outputDir: string } = defaultSettings;

/**
 * The shipped defaults, with a seed of their own: high strength is on by
 * default and wants a long random seed, not the short shipped number.
 */
function freshDefaults(): typeof DEFAULT_SETTINGS {
  return { ...DEFAULT_SETTINGS, seed: randomStrongSeed() };
}

function loadSettings(): typeof DEFAULT_SETTINGS {
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    // audioMs describes the loaded file, never a preference.
    let settings = stored ? { ...DEFAULT_SETTINGS, ...JSON.parse(stored), audioMs: 0 } : freshDefaults();
    if (stored && !localStorage.getItem(STRONG_DEFAULT_KEY)) {
      // Saved while tiles were the default: switch once. A seed the user chose stays;
      // the shipped one (never changed) becomes a long random one, as for a new install.
      // Marked done when these settings are saved (the effect below): this may run twice.
      settings = { ...settings, strong: true, seed: settings.seed === DEFAULT_SETTINGS.seed ? randomStrongSeed() : settings.seed };
    }
    // Values saved before the sliders may sit between their stops.
    // The tile is fitted to each video instead, see `plan`.
    return { ...settings, margin: snapToRange(settings.margin, MARGIN_RANGE) };
  } catch {
    return freshDefaults();
  }
}

const IDLE_JOB: JobState = { running: false, paused: false, mode: null, progress: null, result: null, error: null, cancelled: false };

function App() {
  const [file, setFile] = useState<string | null>(null);
  const [info, setInfo] = useState<VideoInfo | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  /** The user's own choices, saved between runs. */
  const [settings, setSettings] = useState(loadSettings);
  /**
   * What the loaded file decides: its size, and for a scrambled file every
   * value its tag or intro carries. Kept apart so restoring someone else's
   * file never leaves their seed or switches in the saved settings.
   */
  const [fileSettings, setFileSettings] = useState<Partial<PlanSettings> | null>(null);
  // A file with no tag or readable intro, which the user says is scrambled and describes by hand.
  const [manual, setManual] = useState(false);
  const merged: PlanSettings = { ...settings, ...fileSettings };
  // A video to scramble gets the saved tile moved to the nearest one dividing its size;
  // the saved value stays, so a differently sized video gets its own nearest.
  const plan: PlanSettings =
    info?.hint || manual ? merged : { ...merged, tile: nearestStop(tileStops(merged.width, merged.height), merged.tile) };
  // Read when a file loads, to prefill the seed of a file that does not carry one.
  const ownSeed = useRef(settings.seed);
  ownSeed.current = settings.seed;
  const [job, setJob] = useState<JobState>(IDLE_JOB);
  const cancelling = useRef(false);
  // Read by the close handler, which is registered once.
  const running = useRef(false);
  running.current = job.running;
  // Settles once the running job has stopped and cleaned up after itself.
  const jobSettled = useRef<Promise<void>>(Promise.resolve());

  // Closing mid-job would kill ffmpeg without cleaning up (a .part next to the
  // video, scratch audio in TEMP): ask, then cancel and wait before closing.
  useEffect(() => {
    const window = getCurrentWindow();
    const unlisten = window.onCloseRequested(async (event) => {
      if (!running.current) return;
      event.preventDefault();
      const leave = await ask("任务还在进行。关闭会取消它，已经处理的部分不会保留。", {
        title: "关闭 Vatrix？",
        kind: "warning",
        okLabel: "取消任务并关闭",
        cancelLabel: "继续任务",
      });
      if (!leave) return;
      cancelling.current = true;
      await cancelJob();
      await jobSettled.current;
      await window.destroy();
    });
    return () => {
      unlisten.then((stop) => stop());
    };
  }, []);

  // The taskbar button shows the job's progress, so a minimised window still tells.
  // Only whole-percent changes go out: progress arrives every ten frames.
  const percent = job.progress?.total ? Math.floor((job.progress.done / job.progress.total) * 100) : null;
  useEffect(() => {
    const status = !job.running
      ? ProgressBarStatus.None
      : job.paused
        ? ProgressBarStatus.Paused
        : percent === null
          ? ProgressBarStatus.Indeterminate
          : ProgressBarStatus.Normal;
    getCurrentWindow()
      .setProgressBar({ status, progress: percent ?? 0 })
      .catch(() => {});
  }, [job.running, job.paused, percent]);

  // The plan the last job ran with; settings may change while it runs or after.
  const [jobPlan, setJobPlan] = useState<PlanSettings | null>(null);
  const [live, setLive] = useState<FramePair | null>(null);
  // How far the output's timeline is shifted by the intro, fixed when the job starts.
  const [outputOffset, setOutputOffset] = useState(0);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    localStorage.setItem(STRONG_DEFAULT_KEY, "1");
  }, [settings]);

  // Probing a scrambled file reads its intro and takes longer than a plain one:
  // only the newest file's answer may land.
  const latestProbe = useRef(0);

  const onFile = useCallback(async (path: string) => {
    const probe = ++latestProbe.current;
    setFile(path);
    setInfo(null);
    setFileSettings(null);
    setManual(false);
    setProbeError(null);
    setJob(IDLE_JOB);
    setLive(null);
    try {
      const probed = await probeVideo(path);
      if (probe !== latestProbe.current) return;
      setInfo(probed);
      // A scrambled file knows its own geometry; anything else is treated as an original.
      const hint = probed.hint;
      setFileSettings(
        probed.strong
          ? // Only the seed matters for playing it; like a tile file's, it stays the file's own.
            { width: probed.width, height: probed.height, seed: probed.strong.seed ?? ownSeed.current }
          : hint
          ? {
              width: hint.width,
              height: hint.height,
              tile: hint.tile,
              margin: hint.margin,
              invert: hint.invert ?? false,
              intro: hint.intro_ms > 0,
              audio: hint.audio_mirror,
              audioMs: hint.audio_ms,
              // Not in the intro: most likely the user's own upload, so start from their seed.
              seed: hint.seed ?? ownSeed.current,
            }
          : { width: probed.width, height: probed.height },
      );
    } catch (reason) {
      if (probe === latestProbe.current) setProbeError(String(reason));
    }
  }, []);

  useEffect(() => {
    initialFile().then((path) => {
      if (path) onFile(path);
    });
  }, [onFile]);

  async function run(mode: Mode) {
    if (!file) return;
    setJob({ ...IDLE_JOB, running: true, mode });
    setJobPlan(plan);
    cancelling.current = false;
    setLive(null);
    // A file restored by hand has no tag to say so; its intro switch does.
    const inputIntro = info?.hint ? info.hint.intro_ms / 1000 : manual && plan.intro ? INTRO_SECONDS : 0;
    setOutputOffset(mode === "scramble" ? (plan.intro ? INTRO_SECONDS : 0) : -inputIntro);
    const onProgress = (progress: JobState["progress"]) => setJob((current) => ({ ...current, progress }));
    try {
      const pending = mode === "scramble" && plan.strong
        ? runStrongJob(
          {
            input: file,
            outputDir: settings.outputDir,
            seed: plan.seed,
            seedInIntro: plan.seedInIntro,
            videoKbps: STRONG_VIDEO_KBPS,
            audioInStream: plan.strongAudio,
          },
          onProgress,
          setLive,
        )
        : runJob(
        {
          input: file,
          outputDir: settings.outputDir,
          mode,
          width: plan.width,
          height: plan.height,
          tile: plan.tile,
          margin: plan.margin,
          seed: plan.seed,
          invert: plan.invert,
          intro: plan.intro,
          seedInIntro: plan.intro && plan.seedInIntro,
          gpu: plan.gpu,
          // New files are mirrored only; an older file's reversal is undone on restore.
          audioMs: mode === "restore" ? plan.audioMs : 0,
          audioMirror: plan.audio,
        },
        onProgress,
        setLive,
      );
      jobSettled.current = pending.then(
        () => {},
        () => {},
      );
      const result = await pending;
      setJob((current) => ({ ...current, running: false, paused: false, result }));
    } catch (reason) {
      // A job the user stopped ends in an error too; it is not a failure.
      const cancelled = cancelling.current;
      setJob((current) => ({ ...current, running: false, paused: false, cancelled, error: cancelled ? null : String(reason) }));
    }
    // A long job is usually waited out in another window: flash the taskbar button when it ends.
    if (!cancelling.current && !document.hasFocus()) {
      getCurrentWindow()
        .requestUserAttention(UserAttentionType.Informational)
        .catch(() => {});
    }
  }

  async function cancel() {
    cancelling.current = true;
    if (!(await cancelJob())) cancelling.current = false;
  }

  // What a viewer needs for the file just scrambled, as it was actually made.
  const result = job.result;
  const share =
    job.mode !== "scramble" || !result || !jobPlan
      ? null
      : "salt" in result
        ? // High strength: the intro carries everything but, perhaps, the seed.
          `Vatrix 高强度加密视频：装好浏览器插件后在 B 站登录观看${jobPlan.seedInIntro ? "，打开就能看" : `，seed：${jobPlan.seed}`}`
        : shareText({
            ...jobPlan,
            invert: jobPlan.invert && !result.invert_off_for_hdr,
            audioMirror: result.audio_mirror,
          }).text;

  // Bumped to open the player, after loading a file to watch it restored.
  const [playRequest, setPlayRequest] = useState(0);

  /** Loads the file just scrambled and plays it restored: what viewers with the script will see. */
  function previewOutput(path: string) {
    onFile(path);
    setPlayRequest((n) => n + 1);
  }

  /**
   * Restoring a file that carries no parameters: everything becomes the file's
   * own, typed in by hand, so none of it lands in the saved settings. The size
   * starts at the file's, which is the upload size and usually needs correcting.
   */
  function setManualRestore(on: boolean) {
    if (!info) return;
    setManual(on);
    const size = { width: info.width, height: info.height };
    setFileSettings(
      on
        ? {
            ...size,
            tile: settings.tile,
            margin: settings.margin,
            invert: settings.invert,
            // A readable intro would have been found; most likely there is none.
            intro: false,
            audio: settings.audio,
            audioMs: 0,
            seed: settings.seed,
          }
        : size,
    );
  }

  /** Back to the shipped settings, keeping the output folder. Asks first: the seed goes too. */
  async function resetSettings() {
    const reset = await ask(
      `除了输出目录，所有参数都换回默认值，seed 会换成新的随机数。\n\n现在的 seed 是：${settings.seed}\n用它加密过、片头里又没写 seed 的视频要用它才能解密，没记下的话先复制保存。`,
      {
        title: "恢复默认设置？",
        kind: "warning",
        okLabel: "恢复默认",
        cancelLabel: "取消",
      },
    );
    if (reset) setSettings((current) => ({ ...freshDefaults(), outputDir: current.outputDir }));
  }

  /** An edit in the panel goes to whoever owns the value: the file or the saved settings. */
  // Only the changed values come in, so a tile fitted to this video never
  // overwrites the saved one unless the user moves the slider.
  function changePlan(patch: Partial<PlanSettings>) {
    const fileKeys = new Set(Object.keys(fileSettings ?? {}));
    const own: Partial<PlanSettings> = {};
    const theFile: Partial<PlanSettings> = {};
    for (const [key, value] of Object.entries(patch)) Object.assign(fileKeys.has(key) ? theFile : own, { [key]: value });
    setSettings((current) => ({ ...current, ...own }));
    if (Object.keys(theFile).length > 0) setFileSettings((current) => ({ ...current, ...theFile }));
  }

  async function pause(paused: boolean) {
    // Only reflect what the backend did: a job that just finished has nothing to pause.
    if (await setJobPaused(paused)) setJob((current) => (current.running ? { ...current, paused } : current));
  }

  return (
    <>
      <PixelField />
      <Frame>
        <TitleBar />
        <Main>
          <SourceColumn>
            <SourcePanel
              file={file}
              info={info}
              error={probeError}
              job={{ running: job.running, mode: job.mode, output: job.result?.output ?? null, live }}
              outputOffset={outputOffset}
              playParams={{
                width: plan.width,
                height: plan.height,
                tile: plan.tile,
                margin: plan.margin,
                seed: plan.seed,
                invert: plan.invert,
                audioMirror: plan.audio,
                audioMs: plan.audioMs,
              }}
              onFile={onFile}
              playRequest={playRequest}
              previewPlan={
                // A high-strength upload has no tiles to preview; it shows its carrier instead.
                info && !info.hint && !info.strong && !manual && !plan.strong
                  ? { width: plan.width, height: plan.height, tile: plan.tile, margin: plan.margin, seed: plan.seed, invert: plan.invert }
                  : null
              }
              previewStrong={Boolean(info && !info.hint && !info.strong && !manual && plan.strong)}
            />
          </SourceColumn>
          <SettingsColumn>
            <PlanPanel
              settings={plan}
              hasFile={Boolean(info)}
              locked={Boolean(info?.hint)}
              strongFile={Boolean(info?.strong)}
              seedFromFile={info?.hint ? Boolean(info.hint.seed) : info?.strong ? Boolean(info.strong.seed) : null}
              onReset={resetSettings}
              duration={info?.duration ?? null}
              manual={info && !info.hint && !info.strong ? manual : null}
              onManual={setManualRestore}
              onChange={changePlan}
            />
          </SettingsColumn>
        </Main>
        <ActionBar
          outputDir={settings.outputDir}
          onOutputDir={(outputDir) => setSettings((current) => ({ ...current, outputDir }))}
          canRun={Boolean(file && info && !info.strong)}
          blocked={info?.strong ? "高强度加密的视频不能导出还原，点上方「还原播放」直接看" : null}
          scrambled={Boolean(info?.hint) || manual}
          share={share}
          onPreview={previewOutput}
          job={job}
          onRun={run}
          onPause={pause}
          onCancel={cancel}
        />
      </Frame>
    </>
  );
}

export default App;
