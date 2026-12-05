import { type CSSProperties, useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { styled } from "@linaria/react";

import { type FramePair, type Mode, type PreviewParams, type VideoInfo, scramblePreview, snapshotUrl, strongPreview } from "../ipc";
import { type PlayParams, Player } from "./Player";
import type { Tab } from "./TitleBar";
import { Badge, Button, Card, Note } from "./ui";

const VIDEO_EXTENSIONS = ["mp4", "mkv", "mov", "webm", "m4v", "flv", "avi", "wmv", "ts", "m2ts", "mts", "mpg", "mpeg", "3gp"];

/** The empty state: the whole column is a drop target on a slowly drifting tile grid. */
const Drop = styled.div`
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 100%;
  min-height: 320px;
  padding: 32px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-l);
  background:
    radial-gradient(circle at 50% 45%, rgba(56, 189, 248, 0.1), transparent 60%),
    radial-gradient(circle at 90% 105%, rgba(139, 92, 246, 0.1), transparent 50%),
    var(--surface-panel);
  box-shadow: var(--highlight), var(--shadow-panel);
  overflow: hidden;
  text-align: center;
  animation: vx-rise 420ms var(--ease) both;
  transition: border-color 200ms var(--ease), box-shadow 200ms var(--ease), transform 200ms var(--ease);

  /*
   * The grid, one cell larger than the box on the top and left, slides one
   * cell toward the bottom right and starts over. A transform runs on the
   * compositor at sub-pixel positions; background-position would step a
   * whole pixel at a time, which at this speed looks like a few frames a second.
   */
  &::before {
    content: "";
    position: absolute;
    inset: -28px 0 0 -28px;
    background-image:
      linear-gradient(rgba(56, 189, 248, 0.06) 1px, transparent 1px),
      linear-gradient(90deg, rgba(56, 189, 248, 0.06) 1px, transparent 1px);
    background-size: 28px 28px;
    pointer-events: none;
    will-change: transform;
    animation: vx-grid-drift 6s linear infinite;
  }

  /* The content sits above the grid. */
  & > * {
    position: relative;
  }

  &:hover {
    border-color: var(--border-hover);
  }

  &[data-active="true"] {
    border-color: var(--accent);
    box-shadow: inset 0 0 80px rgba(56, 189, 248, 0.14), var(--shadow-panel);
    transform: scale(0.99);
  }

  img {
    width: 64px;
    height: 64px;
    margin-bottom: 6px;
    filter: drop-shadow(0 8px 24px rgba(34, 211, 238, 0.3));
    animation: vx-float 3.2s ease-in-out infinite;
  }

  h3 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }

  p {
    margin: 0 0 10px;
    color: var(--text-3);
    font-size: 13px;
  }
`;

const Loaded = styled(Card)`
  position: relative;
  height: 100%;
  min-height: 320px;
`;

const FileHeader = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;

  .names {
    flex: 1;
    min-width: 0;
  }

  .name,
  .path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .name {
    font-size: 15px;
    font-weight: 600;
  }

  .path {
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text-3);
  }
`;

const Badges = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
`;

/** The picture area: one frame, or an input/output pair stacked or side by side. */
const Stage = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
  min-height: 0;

  &[data-layout="row"] {
    flex-direction: row;
  }
`;

const Slot = styled.figure`
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  margin: 0;
  border: 1px solid var(--border);
  background: var(--well);
  box-shadow: var(--well-shadow);
  animation: vx-fade 260ms var(--ease);

  img,
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  figcaption {
    position: absolute;
    top: 8px;
    left: 8px;
    padding: 2px 8px;
    border-left: 2px solid var(--accent);
    background: rgba(5, 8, 15, 0.82);
    color: var(--text-2);
    font-size: 12px;
    z-index: 1;
  }

  /* The second picture is the result: the second colour. */
  & + & figcaption {
    border-left-color: var(--violet);
  }

  .placeholder {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-3);
    font-size: 13px;
  }

  &[data-live="true"] figcaption::after {
    content: "LIVE";
    margin-left: 8px;
    color: var(--accent);
    font-size: 10px;
    letter-spacing: 0.1em;
    animation: vx-blink 1.4s ease-in-out infinite;
  }
`;

/**
 * The scrubber: a hairline track, the played part in the accent band, and a
 * slim playhead instead of a knob. The playhead is 4 px wide, so the fill and
 * the playhead never visibly part.
 */
const Timeline = styled.div`
  display: flex;
  align-items: center;
  gap: 14px;

  input {
    appearance: none;
    flex: 1;
    height: 22px;
    margin: 0;
    background: transparent;
    cursor: pointer;
  }

  input::-webkit-slider-runnable-track {
    height: 4px;
    background:
      linear-gradient(90deg, #22d3ee, #3b82f6) 0 0 / var(--progress) 100% no-repeat,
      rgba(148, 163, 184, 0.16);
    transition: background-color 200ms var(--ease);
  }

  input:hover::-webkit-slider-runnable-track {
    background-color: rgba(148, 163, 184, 0.26);
  }

  input::-webkit-slider-thumb {
    appearance: none;
    width: 4px;
    height: 16px;
    margin-top: -6px;
    border-radius: 1px;
    background: #fff;
    box-shadow: 0 0 0 1px rgba(8, 47, 73, 0.55), 0 0 8px rgba(56, 189, 248, 0.55);
    transition: transform 220ms var(--spring), box-shadow 220ms var(--ease);
  }

  input:hover::-webkit-slider-thumb {
    transform: scaleY(1.2);
    box-shadow: 0 0 0 1px rgba(8, 47, 73, 0.55), 0 0 14px rgba(56, 189, 248, 0.95);
  }

  input:active::-webkit-slider-thumb {
    transform: scale(1.5, 1.3);
  }

  input:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .time {
    min-width: 84px;
    color: var(--text-3);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .time b {
    color: var(--text-2);
    font-weight: 500;
  }
`;

const Overlay = styled.div`
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  border: 1px dashed var(--accent);
  background: rgba(5, 8, 15, 0.86);
  color: var(--accent);
  font-size: 16px;
  font-weight: 600;
  z-index: 2;
  animation: vx-fade 160ms var(--ease);
`;

export interface JobView {
  running: boolean;
  mode: Mode | null;
  /** The file the last successful job wrote. */
  output: string | null;
  /** The newest frame pair from the running (or just finished) job. */
  live: FramePair | null;
}

interface Props {
  /** Encrypting shows the source and its encrypted preview; decrypting plays the file restored. */
  tab: Tab;
  /** Said once above the file, e.g. why it moved here from the other tab. */
  notice: string | null;
  file: string | null;
  info: VideoInfo | null;
  error: string | null;
  job: JobView;
  /** Seconds the output's timeline runs ahead of (+) or behind (−) the input's: the intro. */
  outputOffset: number;
  /** What the player restores with: the current settings. */
  playParams: PlayParams;
  onFile: (path: string) => void;
  /** Bumped to switch to the player, e.g. for a file just loaded to be watched restored. */
  playRequest: number;
  /** For a file still to scramble: the plan to preview on the current frame. Null otherwise. */
  previewPlan: Omit<PreviewParams, "input" | "seconds"> | null;
  /** For a file still to encrypt with high strength: preview its carrier frame instead. */
  previewStrong: boolean;
}

/** The frame preview: the stage and its timeline. */
const Pane = styled.div`
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1;
  min-height: 0;

  &[hidden] {
    display: none;
  }
`;

/** Frames at a chosen second, or the file playing. */
const ViewSwitch = styled.div`
  display: flex;
  flex: none;
  padding: 2px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--well);
  box-shadow: var(--well-shadow);

  button {
    height: 26px;
    padding: 0 12px;
    border: 0;
    border-radius: var(--radius-s);
    background-color: transparent;
    color: var(--text-3);
    font-size: 13px;
    cursor: pointer;
    transition: background-color 200ms var(--ease), color 200ms var(--ease), box-shadow 200ms var(--ease);
  }

  button:hover:not(:disabled) {
    color: var(--text);
  }

  button[aria-pressed="true"] {
    background-color: var(--raised-hover);
    box-shadow: var(--highlight);
    color: #fff;
  }

  button:disabled {
    opacity: 0.4;
    cursor: default;
  }
`;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * What `load` gives for the newest `request` (`key` names it). Requests never
 * pile up while a slider or the timeline is dragged: one runs at a time and
 * only the newest wish is fetched next. The last result stays while requests
 * change within one `source` file, never into another; `discard` releases a
 * result once dropped or replaced. A failure keeps the last result.
 */
function useNewest<Q extends { source: string }, R>(
  request: Q | null,
  key: string,
  load: (request: Q) => Promise<R>,
  discard: (result: R) => void = () => {},
): { result: R | null; error: string | null } {
  const [state, setState] = useState<{ result: R | null; error: string | null }>({ result: null, error: null });
  const wanted = useRef<Q | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const source = request?.source ?? null;
  const current = useRef(source);
  useEffect(() => {
    current.current = source;
    setState({ result: null, error: null });
  }, [source]);

  useEffect(() => {
    wanted.current = request;
    if (!request || busy.current) return;
    busy.current = true;
    (async () => {
      while (wanted.current && alive.current) {
        const next = wanted.current;
        wanted.current = null;
        // Asked before the file changed: a result about the previous file.
        const stale = () => !alive.current || next.source !== current.current;
        try {
          const fresh = await load(next);
          if (stale()) discard(fresh);
          else setState({ result: fresh, error: null });
        } catch (reason) {
          if (!stale()) setState((last) => ({ result: last.result, error: String(reason) }));
        }
      }
      busy.current = false;
    })();
    // `key` stands for the request's contents.
  }, [key]);

  const result = state.result;
  useEffect(() => () => {
    if (result !== null) discard(result);
  }, [result]);

  return state;
}

/** A frame of `path` at `seconds`, as a blob URL; past the end or gone, the last picture stays. */
function useSnapshot(path: string | null, seconds: number): string | null {
  return useNewest(
    path ? { source: path, seconds } : null,
    `${path}@${seconds}`,
    (request) => snapshotUrl(request.source, request.seconds),
    (url) => URL.revokeObjectURL(url),
  ).result;
}

/** The frame at the preview time and the same frame scrambled with `plan`, before any job runs. */
function useScramblePreview(params: PreviewParams | null): { result: FramePair | null; error: string | null } {
  return useNewest(
    params ? { ...params, source: params.input } : null,
    params ? JSON.stringify(params) : "",
    ({ source: _, ...request }) => scramblePreview(request),
  );
}

/** The frame at the preview time and the carrier frame a high-strength upload makes of it. */
function useStrongPreview(request: { input: string; seconds: number } | null): { result: FramePair | null; error: string | null } {
  return useNewest(
    request ? { ...request, source: request.input } : null,
    request ? `${request.input}@${request.seconds}` : "",
    ({ input, seconds }) => strongPreview(input, seconds),
  );
}

/** Stack the pair when that shows the frames larger, else put them side by side. */
function useLayout(aspect: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"column" | "row">("column");
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const stacked = Math.min(width, (height / 2) * aspect);
      const sideBySide = Math.min(width / 2, height * aspect);
      setLayout(stacked >= sideBySide ? "column" : "row");
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [aspect]);
  return { ref, layout };
}

function LiveCanvas({ image }: { image: ImageData }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    if (canvas.width !== image.width) canvas.width = image.width;
    if (canvas.height !== image.height) canvas.height = image.height;
    canvas.getContext("2d")?.putImageData(image, 0, 0);
  }, [image]);
  return <canvas ref={ref} />;
}

/** The drop target's words for each tab. */
const DROP_TEXT: Record<Tab, { title: string; detail: string }> = {
  encrypt: { title: "把要加密的视频拖到这里", detail: "支持 mp4、mkv、mov、flv 等常见格式" },
  decrypt: { title: "把加密过的视频拖到这里", detail: "读到片头二维码就自动识别参数，可以直接播放" },
};

/** The video being worked on: a drop target while empty, then its details and live or scrubbable frames. */
export function SourcePanel({ tab, notice, file, info, error, job, outputOffset, playParams, onFile, playRequest, previewPlan, previewStrong }: Props) {
  const [dragging, setDragging] = useState(false);
  const [seconds, setSeconds] = useState(0);
  // Decrypting is mostly watching: a file opens playing.
  const [view, setView] = useState<"frames" | "play">("play");
  useEffect(() => setView("play"), [file, playRequest]);
  // Only the decrypt tab plays; a running job shows its live frames instead.
  const playing = tab === "decrypt" && view === "play" && !job.running && Boolean(info);
  const duration = info?.duration ?? 0;

  // A new file opens at its middle, like the old single snapshot did.
  useEffect(() => setSeconds(duration / 2), [file, duration]);

  const inputUrl = useSnapshot(file && info ? file : null, seconds);
  const outputUrl = useSnapshot(!job.running ? job.output : null, Math.max(0, seconds + outputOffset));
  // Before the first job: the frame scrambled as the panel stands, so tile and margin can be judged by eye.
  const previewing = Boolean((previewPlan || previewStrong) && info) && !job.running && !job.output;
  const tilePreview = useScramblePreview(previewing && file && previewPlan ? { input: file, seconds, ...previewPlan } : null);
  const carrierPreview = useStrongPreview(previewing && file && previewStrong ? { input: file, seconds } : null);
  const preview = previewStrong ? carrierPreview : tilePreview;
  const { ref: stageRef, layout } = useLayout(info ? info.width / info.height : 16 / 9);

  // Read by the drop listener, which is registered once: a file dropped
  // mid-job would reset the view while the job keeps running unseen.
  const running = useRef(job.running);
  running.current = job.running;
  // Files left out of the last drop, which loads only its first.
  const [skipped, setSkipped] = useState(0);
  // A drop while this tab's job runs: said, not silently ignored; forgotten when the job ends.
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!job.running) setRefused(false);
  }, [job.running]);

  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent((event) => {
      switch (event.payload.type) {
        case "enter":
        case "over":
          setDragging(true);
          break;
        case "leave":
          setDragging(false);
          break;
        case "drop": {
          setDragging(false);
          const [first, ...rest] = event.payload.paths;
          if (!first) break;
          if (running.current) {
            setRefused(true);
            break;
          }
          onFile(first);
          setSkipped(rest.length);
          break;
        }
      }
    });
    return () => {
      unlisten.then((stop) => stop());
    };
  }, [onFile]);

  async function pick() {
    const chosen = await open({
      multiple: false,
      // ffmpeg reads far more than the common list; anything else is still a pick away.
      filters: [
        { name: "视频", extensions: VIDEO_EXTENSIONS },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (typeof chosen !== "string") return;
    onFile(chosen);
    setSkipped(0);
  }

  if (!file) {
    return (
      <Drop data-active={dragging}>
        <img src="/icon.png" alt="" aria-hidden="true" />
        <h3>{dragging ? "松开即可载入" : DROP_TEXT[tab].title}</h3>
        <p>{DROP_TEXT[tab].detail}</p>
        <Button variant="primary" onClick={pick}>
          选择视频…
        </Button>
      </Drop>
    );
  }

  const name = file.split(/[\\/]/).pop() ?? file;
  const labels = tab === "decrypt" ? ["加密画面", "还原后"] : ["原画面", "加密后"];
  const paired = job.running || Boolean(job.output) || previewing;
  const placeholder = error ? "无法读取这个文件" : "正在读取…";

  return (
    <Loaded>
      {dragging && <Overlay>{job.running ? "任务进行中，等它结束再换视频" : "松开以更换视频"}</Overlay>}
      <FileHeader>
        <div className="names">
          <div className="name" title={name}>
            {name}
          </div>
          <div className="path" title={file}>
            {file}
          </div>
        </div>
        {tab === "decrypt" && (
          <ViewSwitch role="group" aria-label="显示方式">
            <button type="button" aria-pressed={playing} onClick={() => setView("play")} disabled={job.running || !info}>
              播放
            </button>
            <button type="button" aria-pressed={!playing} onClick={() => setView("frames")} disabled={job.running}>
              逐帧对比
            </button>
          </ViewSwitch>
        )}
        <Button variant="ghost" size="small" onClick={pick} disabled={job.running}>
          更换视频
        </Button>
      </FileHeader>

      {info && (
        <Badges>
          {info.hint && <Badge data-tone="accent">{info.hint.intro_ms > 0 ? "加密文件 · 已读取片头二维码" : "加密文件"}</Badge>}
          {info.strong && <Badge data-tone="violet">高强度加密</Badge>}
          <Badge>
            {info.width} × {info.height}
          </Badge>
          <Badge>{info.fps.toFixed(info.fps % 1 ? 2 : 0)} fps</Badge>
          <Badge>{clock(info.duration)}</Badge>
          <Badge>{info.codec.toUpperCase()}</Badge>
          <Badge>{info.has_audio ? `音轨 ${info.audio_channels} 声道` : "无音轨"}</Badge>
        </Badges>
      )}
      {notice && <Note>{notice}</Note>}
      {refused && <Note>这个视频还在处理，拖进来的没有载入；等任务结束再换。</Note>}
      {error && <Note data-tone="error">{error}</Note>}
      {skipped > 0 && <Note data-tone="muted">一次只处理一个视频，已载入第一个，另外 {skipped} 个没有载入。</Note>}

      {playing && file && info && (
        <Player key={file} path={file} info={info} params={playParams} restoreByDefault={Boolean(info.hint || info.strong)} />
      )}
      {/* Hidden, not unmounted, while playing: the stage's ResizeObserver stays attached. */}
      <Pane hidden={playing}>
      <Stage ref={stageRef} data-layout={paired ? layout : "column"}>
        {job.running ? (
          <>
            <Slot data-live="true">
              <figcaption>{labels[0]}</figcaption>
              {job.live ? <LiveCanvas image={job.live.input} /> : <span className="placeholder">准备中…</span>}
            </Slot>
            <Slot data-live="true">
              <figcaption>{labels[1]}</figcaption>
              {job.live ? <LiveCanvas image={job.live.output} /> : <span className="placeholder">准备中…</span>}
            </Slot>
          </>
        ) : (
          <>
            <Slot>
              <figcaption>{labels[0]}</figcaption>
              {inputUrl ? <img src={inputUrl} alt={labels[0]} /> : <span className="placeholder">{placeholder}</span>}
            </Slot>
            {previewing && (
              <Slot>
                <figcaption>加密后（预览）</figcaption>
                {preview.result ? (
                  <LiveCanvas image={preview.result.output} />
                ) : (
                  <span className="placeholder" title={preview.error ?? undefined}>
                    {preview.error ? "预览生成失败" : "正在生成…"}
                  </span>
                )}
              </Slot>
            )}
            {paired && !previewing && (
              <Slot>
                <figcaption>{labels[1]}</figcaption>
                {outputUrl ? <img src={outputUrl} alt={labels[1]} /> : <span className="placeholder">正在读取…</span>}
              </Slot>
            )}
          </>
        )}
      </Stage>

      {info && (
        <Timeline>
          <input
            type="range"
            aria-label="预览时间"
            min={0}
            max={duration}
            step={0.04}
            value={seconds}
            disabled={job.running}
            style={{ "--progress": `${duration ? (seconds / duration) * 100 : 0}%` } as CSSProperties}
            onChange={(e) => setSeconds(Number(e.currentTarget.value))}
          />
          <span className="time">
            <b>{clock(seconds)}</b> / {clock(duration)}
          </span>
        </Timeline>
      )}
      </Pane>
    </Loaded>
  );
}
