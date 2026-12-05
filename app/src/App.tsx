import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { styled } from "@linaria/react";

import { type Action, ActionBar, type JobState } from "./components/ActionBar";
import { PixelField } from "./components/PixelField";
import { MARGIN_RANGE, PlanPanel, type PlanSettings, randomStrongSeed, snapToRange, tileStops } from "./components/PlanPanel";
import { nearestStop } from "./components/ui";
import { type JobView, SourcePanel } from "./components/SourcePanel";
import { type Tab, TitleBar } from "./components/TitleBar";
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
  setJobPreview,
} from "./ipc";
import defaultSettings from "./default-settings.json";
import { shareText } from "@vatrix/settings";
import { strongLine, strongMeta } from "@vatrix/strong";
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
    const loaded = stored ? { ...DEFAULT_SETTINGS, ...JSON.parse(stored), audioMs: 0 } : freshDefaults();
    // Saved while tiles were the default: switch once. A seed the user chose stays;
    // the shipped one (never changed) becomes a long random one, as for a new install.
    // Marked done when these settings are saved (the effect below): this may run twice.
    const settings =
      stored && !localStorage.getItem(STRONG_DEFAULT_KEY)
        ? { ...loaded, strong: true, seed: loaded.seed === DEFAULT_SETTINGS.seed ? randomStrongSeed() : loaded.seed }
        : loaded;
    // Values saved before the sliders may sit between their stops.
    // The tile is fitted to each video instead, see `plan`.
    return { ...settings, margin: snapToRange(settings.margin, MARGIN_RANGE) };
  } catch {
    return freshDefaults();
  }
}

const IDLE_JOB: JobState = { running: false, paused: false, mode: null, progress: null, result: null, error: null, cancelled: false };

/** One tab's video: the file, what probing it found (or why it failed), and a word about how it got here. */
interface Workspace {
  file: string | null;
  info: VideoInfo | null;
  error: string | null;
  notice: string | null;
}

const EMPTY: Workspace = { file: null, info: null, error: null, notice: null };
const MODE_OF: Record<Tab, Mode> = { encrypt: "scramble", decrypt: "restore" };
const NO_JOB: JobView = { running: false, mode: null, output: null, live: null };

/** A file's own values for decrypting it: everything its tag or intro carries. */
function decryptSettings(info: VideoInfo, ownSeed: string): Partial<PlanSettings> {
  if (info.strong) {
    // Only the seed matters for playing it; like a tile file's, it stays the file's own.
    return { width: info.width, height: info.height, seed: info.strong.seed ?? ownSeed };
  }
  const hint = info.hint;
  if (!hint) return { width: info.width, height: info.height };
  return {
    width: hint.width,
    height: hint.height,
    tile: hint.tile,
    margin: hint.margin,
    invert: hint.invert ?? false,
    intro: hint.intro_ms > 0,
    audio: hint.audio_mirror,
    audioMs: hint.audio_ms,
    // Not in the intro: most likely the user's own upload, so start from their seed.
    seed: hint.seed ?? ownSeed,
  };
}

/** What to say while a tab's video is missing, unreadable or still being read; null once it is in. */
function loadingHint(workspace: Workspace, empty: string): string | null {
  if (!workspace.file) return empty;
  if (workspace.error) return "这个文件读不了，换一个视频试试";
  if (!workspace.info) return "正在读取视频…";
  return null;
}

/** The encrypt tab's one button, and what to do next. */
function encryptStep(workspace: Workspace, strong: boolean): { action: Action; hint: string } {
  const action: Action = { label: "开始加密", tone: "primary", disabled: !workspace.info };
  const waiting = loadingHint(workspace, "先在左边选择要加密的视频");
  if (waiting) return { action, hint: waiting };
  if (strong) return { action, hint: "高强度加密：画面和声音一起加密，上传 B 站。确认设置后点「开始加密」" };
  return { action, hint: "打乱方块：B 站和 YouTube 都能用。确认设置后点「开始加密」" };
}

/** How the file to decrypt is described by hand, if it is: as high strength, and whether a usable line is pasted. */
interface ByHand {
  manual: boolean;
  strong: boolean;
  pasted: boolean;
}

/** The decrypt tab's one button (exporting, for tile videos only), and what to do next. */
function decryptStep(workspace: Workspace, byHand: ByHand): { action: Action; hint: string } {
  const info = workspace.info;
  const strongVideo = Boolean(info?.strong) || (byHand.manual && byHand.strong);
  const exportable = Boolean(info?.hint) || (byHand.manual && !byHand.strong);
  const action: Action = {
    label: "导出还原",
    tone: "violet",
    disabled: !info || !exportable,
    title: strongVideo ? "高强度加密的视频只能播放，不能导出" : undefined,
  };
  const waiting = loadingHint(workspace, "先在左边载入加密过的视频");
  if (waiting) return { action, hint: waiting };
  if (byHand.manual && byHand.strong && !byHand.pasted) {
    return { action, hint: "把发布者给的参数行（Vatrix高强度 salt=…）贴到右边，再填 seed" };
  }
  if (strongVideo) return { action, hint: "高强度加密的视频：在左边直接播放，画面和声音实时解密" };
  if (exportable) return { action, hint: "可以在左边直接播放，或点「导出还原」存成普通视频" };
  return { action, hint: "这个视频读不到 Vatrix 参数；打乱方块的视频可以在右边打开「手动解密」" };
}

function App() {
  const [tab, setTab] = useState<Tab>("encrypt");
  // Each tab has its own video: the one to encrypt, and the one to decrypt.
  const [workspaces, setWorkspaces] = useState<Record<Tab, Workspace>>({ encrypt: EMPTY, decrypt: EMPTY });
  /** The user's own choices, saved between runs. */
  const [settings, setSettings] = useState(loadSettings);
  /**
   * What the file to decrypt decides: its size, and for an encrypted file every
   * value its tag or intro carries. Kept apart so decrypting someone else's
   * file never leaves their seed or switches in the saved settings.
   */
  const [fileSettings, setFileSettings] = useState<Partial<PlanSettings> | null>(null);
  // A file to decrypt with no tag or readable intro, which the user describes by hand:
  // a tile upload (its geometry), or a high-strength one (the parameters line its uploader gave).
  const [manual, setManual] = useState(false);
  const [manualStrong, setManualStrong] = useState(false);
  const [manualLine, setManualLine] = useState("");

  const encrypting = workspaces.encrypt;
  const decrypting = workspaces.decrypt;
  const source = { ...settings, ...(encrypting.info ? { width: encrypting.info.width, height: encrypting.info.height } : {}) };
  // A video to encrypt gets the saved tile moved to the nearest one dividing its size;
  // the saved value stays, so a differently sized video gets its own nearest.
  const encryptPlan: PlanSettings = { ...source, tile: nearestStop(tileStops(source.width, source.height), source.tile) };
  // Decrypting follows the file; it never encrypts with high strength.
  const decryptPlan: PlanSettings = { ...settings, ...fileSettings, strong: false };
  const plan = tab === "encrypt" ? encryptPlan : decryptPlan;
  const here = workspaces[tab];
  // Decrypting high strength by hand: the pasted line stands in for the intro the file lacks.
  const pasted = manual && manualStrong ? strongMeta(manualLine) : null;
  const introByHand = Boolean(decryptPlan.intro);
  const decryptInfo = useMemo(() => {
    const info = decrypting.info;
    if (!info || !manual || !manualStrong) return info;
    const meta = strongMeta(manualLine);
    if (!meta) return info;
    const { salt, codec, fps, audio, audioMirror, seed } = meta;
    return { ...info, strong: { salt, codec, fps, audio, audioMirror, seed, intro: introByHand ? INTRO_SECONDS : 0 } };
  }, [decrypting.info, manual, manualStrong, manualLine, introByHand]);

  // Read when a file loads, to prefill the seed of a file that does not carry one.
  const ownSeed = useRef(settings.seed);
  ownSeed.current = settings.seed;
  const [job, setJob] = useState<JobState>(IDLE_JOB);
  // The tab whose video the job is about: its outcome shows there.
  const [jobTab, setJobTab] = useState<Tab | null>(null);
  const cancelling = useRef(false);
  // Read by the close handler, which is registered once.
  const running = useRef(false);
  running.current = job.running;
  // Settles once the running job has stopped and cleaned up after itself.
  const jobSettled = useRef<Promise<void>>(Promise.resolve());
  // Read by the file loader, a stable callback.
  const current = useRef({ tab, workspaces, job, jobTab });
  current.current = { tab, workspaces, job, jobTab };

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

  // The live preview is on screen only on the job's own tab of a visible window; the
  // job is told, so a high-strength one stops decoding the source for nobody.
  const [pageVisible, setPageVisible] = useState(!document.hidden);
  useEffect(() => {
    const sync = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  const previewShown = jobTab === tab && pageVisible;
  useEffect(() => {
    if (job.running) setJobPreview(previewShown).catch(() => {});
  }, [job.running, previewShown]);

  // The plan the last job ran with; settings may change while it runs or after.
  const [jobPlan, setJobPlan] = useState<PlanSettings | null>(null);
  const [live, setLive] = useState<FramePair | null>(null);
  // How far the output's timeline is shifted by the intro, fixed when the job starts.
  const [outputOffset, setOutputOffset] = useState(0);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    localStorage.setItem(STRONG_DEFAULT_KEY, "1");
  }, [settings]);

  // Probing an encrypted file reads its intro and takes longer than a plain one:
  // only the newest file's answer may land, counted per tab, so loading a video
  // into one tab never discards the answer the other is waiting for.
  const latestProbe = useRef<Record<Tab, number>>({ encrypt: 0, decrypt: 0 });

  const setWorkspace = (target: Tab, workspace: Workspace) => setWorkspaces((all) => ({ ...all, [target]: workspace }));

  /**
   * Loads a video into the current tab, or `into` a given one. An encrypted
   * video belongs to the decrypt tab whichever tab it was dropped on; a plain
   * one dropped on the decrypt tab stays there (it may be one to decrypt by hand).
   */
  const onFile = useCallback(async (path: string, into?: Tab) => {
    const now = current.current;
    const from = into ?? now.tab;
    if (now.job.running && now.jobTab === from) return; // its video is being worked on
    const probe = ++latestProbe.current[from];
    const before = now.workspaces[from];
    setWorkspace(from, { file: path, info: null, error: null, notice: null });
    try {
      const probed = await probeVideo(path);
      if (probe !== latestProbe.current[from]) return;
      const target: Tab = probed.hint || probed.strong ? "decrypt" : from;
      const latest = current.current;
      if (latest.job.running && latest.jobTab === target) {
        setWorkspace(from, { ...before, notice: "这是加密过的视频，但「解密」页正在导出，等它结束再载入。" });
        return;
      }
      if (target !== from) {
        setWorkspace(from, before);
        setTab(target);
        // Newer than whatever that tab may still be reading: that answer must not land over this one.
        latestProbe.current[target]++;
      }
      setWorkspace(target, {
        file: path,
        info: probed,
        error: null,
        notice: target !== from ? "这个视频已经加密过了，已转到「解密」页。" : null,
      });
      if (target === "decrypt") {
        setFileSettings(decryptSettings(probed, ownSeed.current));
        setManual(false);
        setManualStrong(false);
        setManualLine("");
      }
      // The last job's outcome was about the video this tab had.
      if (!latest.job.running && latest.jobTab === target) {
        setJob(IDLE_JOB);
        setJobTab(null);
        setLive(null);
      }
    } catch (reason) {
      if (probe === latestProbe.current[from]) setWorkspace(from, { file: path, info: null, error: String(reason), notice: null });
    }
  }, []);

  useEffect(() => {
    initialFile().then((path) => {
      if (path) onFile(path);
    });
  }, [onFile]);

  async function run() {
    const { file, info } = here;
    if (!file || !info) return;
    const mode = MODE_OF[tab];
    setJob({ ...IDLE_JOB, running: true, mode });
    setJobTab(tab);
    setJobPlan(plan);
    cancelling.current = false;
    setLive(null);
    // A file restored by hand has no tag to say so; its intro switch does.
    const inputIntro = info.hint ? info.hint.intro_ms / 1000 : manual && plan.intro ? INTRO_SECONDS : 0;
    setOutputOffset(mode === "scramble" ? (plan.intro || plan.strong ? INTRO_SECONDS : 0) : -inputIntro);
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

  // What a viewer needs for the file just encrypted, as it was actually made.
  const result = job.result;
  const share =
    job.mode !== "scramble" || !result || !jobPlan
      ? null
      : "salt" in result
        ? // High strength: the intro carries everything but, perhaps, the seed; the line
          // (for the description) carries the same, for when the intro is cut or unreadable.
          // A private seed stays out: the whole text may well be pasted into a description.
          `${strongLine({ ...result, audioMirror: result.audio_mirror, seed: jobPlan.seedInIntro ? jobPlan.seed : null })}\n` +
          `装好 Vatrix 浏览器插件后在 B 站登录观看${jobPlan.seedInIntro ? "，打开就能看" : "，seed 另外发给要看的人"}；片头读不到时插件和桌面程序都认上面这一行`
        : shareText({
            ...jobPlan,
            invert: jobPlan.invert && !result.invert_off_for_hdr,
            audioMirror: result.audio_mirror,
          }).text;

  // Bumped to open the player, after loading a file to watch it restored.
  const [playRequest, setPlayRequest] = useState(0);

  /** Opens the file just encrypted in the decrypt tab and plays it: what viewers with the script will see. */
  function previewOutput(path: string) {
    setTab("decrypt");
    onFile(path, "decrypt");
    setPlayRequest((n) => n + 1);
  }

  /**
   * Decrypting a file that carries no parameters: everything becomes the file's
   * own, typed in by hand, so none of it lands in the saved settings. The size
   * starts at the file's, which is the upload size and usually needs correcting.
   */
  function setManualRestore(on: boolean) {
    const info = decrypting.info;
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

  /** The pasted parameters line; a seed in it fills the seed field (the file's own, like any by hand). */
  function changeManualLine(text: string) {
    setManualLine(text);
    const seed = strongMeta(text)?.seed;
    if (seed) setFileSettings((current) => ({ ...current, seed }));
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

  /**
   * An edit in the panel goes to whoever owns the value: when decrypting, the
   * file's own values stay the file's; everything else is the saved settings.
   * Only the changed values come in, so a tile fitted to this video never
   * overwrites the saved one unless the user moves the slider.
   */
  function changePlan(patch: Partial<PlanSettings>) {
    const fileKeys = new Set(tab === "decrypt" ? Object.keys(fileSettings ?? {}) : []);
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

  // `info` is the file as probed; the player gets the decrypt tab's as decrypting
  // takes it (a pasted line as its intro).
  const info = here.info;
  const shownInfo = tab === "decrypt" ? decryptInfo : info;
  const encryptedFile = Boolean(info?.hint || info?.strong);
  const { action, hint } =
    tab === "encrypt" ? encryptStep(here, plan.strong) : decryptStep(here, { manual, strong: manualStrong, pasted: Boolean(pasted) });

  return (
    <>
      <PixelField />
      <Frame>
        <TitleBar tab={tab} onTab={setTab} />
        <Main>
          <SourceColumn>
            <SourcePanel
              key={tab}
              tab={tab}
              notice={here.notice}
              file={here.file}
              info={shownInfo}
              error={here.error}
              job={jobTab === tab ? { running: job.running, mode: job.mode, output: job.result?.output ?? null, live } : NO_JOB}
              outputOffset={outputOffset}
              playParams={{
                width: decryptPlan.width,
                height: decryptPlan.height,
                tile: decryptPlan.tile,
                margin: decryptPlan.margin,
                seed: decryptPlan.seed,
                invert: decryptPlan.invert,
                audioMirror: decryptPlan.audio,
                audioMs: decryptPlan.audioMs,
              }}
              onFile={onFile}
              playRequest={playRequest}
              previewPlan={
                // A high-strength upload has no tiles to preview; it shows its carrier instead.
                tab === "encrypt" && info && !plan.strong
                  ? { width: plan.width, height: plan.height, tile: plan.tile, margin: plan.margin, seed: plan.seed, invert: plan.invert }
                  : null
              }
              previewStrong={Boolean(tab === "encrypt" && info && plan.strong)}
            />
          </SourceColumn>
          <SettingsColumn>
            <PlanPanel
              key={tab}
              purpose={tab}
              settings={plan}
              hasFile={Boolean(info)}
              locked={tab === "decrypt" && Boolean(info?.hint)}
              strongFile={tab === "decrypt" && Boolean(info?.strong)}
              seedFromFile={tab === "decrypt" && info?.hint ? Boolean(info.hint.seed) : tab === "decrypt" && info?.strong ? Boolean(info.strong.seed) : null}
              onReset={resetSettings}
              duration={info?.duration ?? null}
              manual={tab === "decrypt" && info && !encryptedFile ? manual : null}
              onManual={setManualRestore}
              manualStrong={manualStrong}
              onManualStrong={setManualStrong}
              manualLine={manualLine}
              onManualLine={changeManualLine}
              lineValid={Boolean(pasted)}
              onChange={changePlan}
            />
          </SettingsColumn>
        </Main>
        <ActionBar
          outputDir={settings.outputDir}
          onOutputDir={(outputDir) => setSettings((current) => ({ ...current, outputDir }))}
          action={action}
          hint={hint}
          job={job}
          here={jobTab === tab}
          share={share}
          onPreview={previewOutput}
          onRun={run}
          onPause={pause}
          onCancel={cancel}
        />
      </Frame>
    </>
  );
}

export default App;
