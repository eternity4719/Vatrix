import { type CSSProperties, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { styled } from "@linaria/react";
import { MIRROR_STREAM_LATENCY, type Restorer, createFrameBlitter, createMirrorStream, createRestorer } from "@vatrix/viewer";
import { type AudioHandle, createRealtimeMirror } from "@vatrix/audio";
import { createStrongRestorer } from "@vatrix/strong";

import { type StrongHint, type VideoInfo, playbackUrl } from "../ipc";
import { Note } from "./ui";

/** What restoring needs; the same values a restore job would use. */
export interface PlayParams {
  width: number;
  height: number;
  tile: number;
  margin: number;
  seed: string;
  invert: boolean;
  audioMirror: boolean;
  /** Block reversal of a legacy file: cannot be undone in real time. */
  audioMs: number;
}

const Shell = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
  min-height: 0;
  outline: none;
`;

const Screen = styled.div`
  position: relative;
  flex: 1;
  min-height: 0;
  border: 1px solid var(--border);
  background: #000;
  overflow: hidden;
  animation: vx-fade 260ms var(--ease);

  video,
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  &[data-showing="raw"] canvas,
  &[data-showing="restored"] video {
    visibility: hidden;
  }

  .badge {
    position: absolute;
    top: 8px;
    left: 8px;
    padding: 2px 8px;
    border-left: 2px solid var(--violet);
    background: rgba(5, 8, 15, 0.82);
    color: var(--text-2);
    font-size: 12px;
    z-index: 1;
  }

  &[data-showing="restored"] .badge {
    border-left-color: var(--accent);
  }

  .centre {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 24px;
    color: var(--text-3);
    font-size: 13px;
    text-align: center;
  }

  &:fullscreen {
    border: 0;
  }
`;

const Controls = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;

  button {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background-color: var(--raised);
    background-image: var(--sheen);
    box-shadow: var(--highlight);
    color: var(--text);
    cursor: pointer;
    transition: background-color 200ms var(--ease), border-color 200ms var(--ease), color 200ms var(--ease);
  }

  button:hover:not(:disabled) {
    border-color: var(--border-hover);
    background-color: var(--raised-hover);
    color: var(--accent);
  }

  button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  button[data-on="true"] {
    border-color: rgba(56, 189, 248, 0.5);
    color: var(--accent);
  }

  svg {
    width: 14px;
    height: 14px;
    fill: currentColor;
  }

  .seek {
    appearance: none;
    flex: 1;
    min-width: 60px;
    height: 22px;
    margin: 0;
    background: transparent;
    cursor: pointer;
  }

  .seek::-webkit-slider-runnable-track {
    height: 4px;
    background:
      linear-gradient(90deg, #22d3ee, #3b82f6) 0 0 / var(--progress) 100% no-repeat,
      rgba(148, 163, 184, 0.16);
  }

  .seek::-webkit-slider-thumb {
    appearance: none;
    width: 4px;
    height: 16px;
    margin-top: -6px;
    border-radius: 1px;
    background: #fff;
    box-shadow: 0 0 0 1px rgba(8, 47, 73, 0.55), 0 0 8px rgba(56, 189, 248, 0.55);
    transition: scale 220ms var(--spring), box-shadow 220ms var(--ease);
  }

  .seek:hover::-webkit-slider-thumb {
    scale: 1 1.2;
    box-shadow: 0 0 0 1px rgba(8, 47, 73, 0.55), 0 0 14px rgba(56, 189, 248, 0.95);
  }

  .volume {
    appearance: none;
    width: 64px;
    height: 22px;
    margin: 0;
    background: transparent;
    cursor: pointer;
  }

  .volume::-webkit-slider-runnable-track {
    height: 3px;
    background:
      linear-gradient(90deg, var(--text-2), var(--text-2)) 0 0 / var(--level) 100% no-repeat,
      rgba(148, 163, 184, 0.16);
  }

  .volume::-webkit-slider-thumb {
    appearance: none;
    width: 10px;
    height: 10px;
    margin-top: -3.5px;
    background: var(--text);
  }

  .time {
    flex: none;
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

  .restore {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 0 10px;
    width: auto;
    font-size: 13px;
  }
`;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const Icon = {
  play: <path d="M3 1.5v11l9.5-5.5z" />,
  pause: <path d="M2.5 1.5h3.5v11H2.5zM8 1.5h3.5v11H8z" />,
  volume: <path d="M1 5h3l3.5-3v10L4 9H1zM9.5 4.5a3.5 3.5 0 0 1 0 5l-.8-.8a2.4 2.4 0 0 0 0-3.4zM11 3a5.6 5.6 0 0 1 0 8l-.8-.8a4.5 4.5 0 0 0 0-6.4z" />,
  muted: <path d="M1 5h3l3.5-3v10L4 9H1zM9 4.8l.8-.8 1.7 1.7L13.2 4l.8.8-1.7 1.7L14 8.2l-.8.8-1.7-1.7L9.8 9l-.8-.8 1.7-1.7z" />,
  fullscreen: <path d="M1 1h4.5v1.5h-3v3H1zM8.5 1H13v4.5h-1.5v-3h-3zM1 8.5h1.5v3h3V13H1zM11.5 8.5H13V13H8.5v-1.5h3z" />,
};

function Glyph({ icon }: { icon: keyof typeof Icon }) {
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      {Icon[icon]}
    </svg>
  );
}

/** `value` once it has stayed the same for `ms`; the first value at once. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** The carrier frame of a high-strength upload (viewer/strong.js). */
const STRONG_SIZE = { width: 1920, height: 1080 };

const createStrongWorker = () => new Worker(new URL("../../../viewer/strong-worker.js", import.meta.url), { type: "module" });

/**
 * Plays a video in the app, restored in real time with the same WebGL
 * restorer and audio mirror the browser script uses. The file streams over
 * the asset protocol; the first `introSeconds` (the QR code) show as they are.
 * A high-strength upload is decoded and decrypted by the script's worker,
 * reading the file by range, and shown (and heard) in step with the video.
 */
export function Player({
  path,
  info,
  params,
  restoreByDefault,
}: {
  path: string;
  info: VideoInfo;
  params: PlayParams;
  restoreByDefault: boolean;
}) {
  const screen = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const restorer = useRef<Restorer | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [restore, setRestore] = useState(restoreByDefault);
  // The restorer lives in a ref; this is what tells render it exists.
  const [restorerReady, setRestorerReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(info.duration);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [inIntro, setInIntro] = useState(false);
  // Kept apart: rebuilding the restorer must not clear why the video itself
  // will not play, and a restore error means nothing once restoring is off.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const error = loadError ?? (restore ? restoreError : null);
  const [audioNote, setAudioNote] = useState<string | null>(null);
  // The high-strength decoder's running status (rate, buffer, damaged frames), or why it stopped.
  const [strongNote, setStrongNote] = useState<{ text: string; bad: boolean } | null>(null);
  const strong = info.strong;
  const introSeconds = strong ? strong.intro : (info.hint?.intro_ms ?? 0) / 1000;
  const { width, height, tile, margin, seed, invert } = params;
  // A high-strength upload's own track is silence or mirrored, as its intro says.
  const audioMirror = strong ? strong.audioMirror : params.audioMirror;
  const audioMs = strong ? 0 : params.audioMs;

  useEffect(() => {
    let alive = true;
    setUrl(null);
    setLoadError(null);
    playbackUrl(path)
      .then((next) => alive && setUrl(next))
      .catch((reason) => alive && setLoadError(String(reason)));
    return () => {
      alive = false;
    };
  }, [path]);

  // The restorer follows the plan; drawing happens per frame below.
  const isStrong = Boolean(strong);
  useEffect(() => {
    const element = canvas.current;
    if (!restore || !element || isStrong) return;
    try {
      const gl = element.getContext("webgl2", { alpha: false, antialias: false, premultipliedAlpha: false });
      if (!gl) throw new Error("WebGL2 不可用");
      element.width = width;
      element.height = height;
      restorer.current = createRestorer(gl, { width, height, tile, margin, seed, invert });
      setRestorerReady(true);
      setRestoreError(null);
    } catch (reason) {
      setRestoreError(`无法还原：${reason instanceof Error ? reason.message : reason}`);
    }
    return () => {
      restorer.current?.destroy();
      restorer.current = null;
      setRestorerReady(false);
    };
  }, [restore, isStrong, width, height, tile, margin, seed, invert]);

  // What the high-strength decoder runs with, once it stops changing: typing a seed or
  // editing a pasted parameters line restarts the decoder (key derivation, a reread of
  // the file) once, not at every key.
  const strongSpec = useSettled(strong ? JSON.stringify({ strong, seed }) : null, 600);

  // High strength: the decoder reads the same file the video element plays, and follows its clock.
  useEffect(() => {
    const element = canvas.current;
    const playing = video.current;
    if (!restore || !strongSpec || !element || !playing || !url) return;
    const { strong, seed }: { strong: StrongHint; seed: string } = JSON.parse(strongSpec);
    setStrongNote(null);
    try {
      if (!("VideoDecoder" in window)) throw new Error("这个系统的 WebView 不支持 WebCodecs");
      const gl = element.getContext("webgl2", { alpha: false, antialias: false, premultipliedAlpha: false });
      if (!gl) throw new Error("WebGL2 不可用");
      element.width = STRONG_SIZE.width;
      element.height = STRONG_SIZE.height;
      restorer.current = createStrongRestorer(gl, {
        video: playing,
        meta: { ...STRONG_SIZE, ...strong },
        seed,
        locate: async () => ({ label: "本地文件", source: { kind: "mp4", url } }),
        createWorker: createStrongWorker,
        createFrameBlitter,
        report: (text, bad = false) => setStrongNote({ text, bad }),
      });
      setRestorerReady(true);
      setRestoreError(null);
    } catch (reason) {
      setRestoreError(`无法播放高强度加密：${reason instanceof Error ? reason.message : reason}`);
    }
    // Paused, no frame callbacks come: a seek's frame is decrypted later than the seek, show it when it is.
    const idle = setInterval(() => {
      if (!playing.paused || playing.currentTime < strong.intro || !restorer.current) return;
      try {
        restorer.current.draw(playing);
      } catch {
        // The frame loop reports drawing errors.
      }
    }, 150);
    return () => {
      clearInterval(idle);
      restorer.current?.destroy();
      restorer.current = null;
      setRestorerReady(false);
      setStrongNote(null);
    };
  }, [restore, strongSpec, url]);

  // Every decoded frame: restore it (past the intro), and keep the controls in step.
  useEffect(() => {
    const element = video.current;
    if (!element || !url) return;
    let handle = 0;
    let stopped = false;
    const draw = () => {
      const intro = element.currentTime < introSeconds;
      setInIntro(intro);
      setTime(element.currentTime);
      if (!restore || intro || !restorer.current || element.readyState < 2) return;
      try {
        restorer.current.draw(element);
      } catch (reason) {
        setRestoreError(`还原失败：${reason instanceof Error ? reason.message : reason}`);
      }
    };
    const frame = () => {
      if (stopped) return;
      draw();
      handle = element.requestVideoFrameCallback(frame);
    };
    handle = element.requestVideoFrameCallback(frame);
    const events = ["seeked", "loadeddata", "timeupdate"] as const;
    for (const name of events) element.addEventListener(name, draw);
    draw();
    return () => {
      stopped = true;
      element.cancelVideoFrameCallback(handle);
      for (const name of events) element.removeEventListener(name, draw);
    };
  }, [url, restore, introSeconds, width, height, tile, margin, seed, invert]);

  // Sound: the spectrum mirror runs on the video's own audio while restoring.
  useEffect(() => {
    const element = video.current;
    if (!element || !url || !info.has_audio) return;
    if (audioMs > 0) {
      setAudioNote(restore ? "旧格式音频（分块倒放）无法实时还原，请用「导出还原」。" : null);
      return;
    }
    if (!audioMirror || !restore) {
      setAudioNote(null);
      return;
    }
    let handle: AudioHandle | null = null;
    try {
      handle = createRealtimeMirror({
        video: element,
        report: (state, text) => setAudioNote(state === "ready" ? null : text),
        createMirrorStream,
        size: MIRROR_STREAM_LATENCY,
      });
    } catch (reason) {
      setAudioNote(`实时音频还原不可用：${reason instanceof Error ? reason.message : reason}`);
    }
    return () => handle?.destroy();
  }, [url, restore, audioMirror, audioMs, info.has_audio]);

  const togglePlay = () => {
    const element = video.current;
    if (!element) return;
    if (element.paused) element.play().catch((reason) => setLoadError(`无法播放：${reason}`));
    else element.pause();
  };
  const seekBy = (seconds: number) => {
    const element = video.current;
    if (element) element.currentTime = Math.min(Math.max(0, element.currentTime + seconds), element.duration || 0);
  };
  const onKey = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement).tagName === "INPUT" && event.key !== " ") return;
    if (event.key === " ") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "ArrowLeft") {
      seekBy(-5);
    } else if (event.key === "ArrowRight") {
      seekBy(5);
    }
  };

  const showing = restore && !inIntro && restorerReady ? "restored" : "raw";
  const label = !restore ? "原始画面" : inIntro ? "片头二维码" : strong ? "高强度解密" : "实时还原";

  return (
    <Shell tabIndex={0} onKeyDown={onKey}>
      <Screen ref={screen} data-showing={showing}>
        {url && (
          <video
            ref={video}
            src={url}
            crossOrigin="anonymous"
            preload="auto"
            playsInline
            onClick={togglePlay}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && setDuration(e.currentTarget.duration)}
            onVolumeChange={(e) => {
              setVolume(e.currentTarget.volume);
              setMuted(e.currentTarget.muted);
            }}
            onError={(e) => {
              const code = e.currentTarget.error?.code;
              setLoadError(
                code === 4
                  ? `WebView 无法直接播放这个视频（${info.codec.toUpperCase()}）。可以先用「导出还原」导出再看。`
                  : `视频加载失败（错误 ${code ?? "?"}）`,
              );
            }}
          />
        )}
        <canvas ref={canvas} onClick={togglePlay} />
        <span className="badge">{label}</span>
        {(error || !url) && <div className="centre">{error ?? "正在打开…"}</div>}
      </Screen>
      <Controls>
        <button type="button" aria-label={playing ? "暂停" : "播放"} onClick={togglePlay} disabled={!url}>
          <Glyph icon={playing ? "pause" : "play"} />
        </button>
        <input
          className="seek"
          type="range"
          aria-label="播放进度"
          min={0}
          max={duration || 0}
          step={0.04}
          value={Math.min(time, duration || 0)}
          disabled={!url}
          style={{ "--progress": `${duration ? (time / duration) * 100 : 0}%` } as CSSProperties}
          onChange={(e) => {
            if (video.current) video.current.currentTime = Number(e.currentTarget.value);
          }}
        />
        <span className="time">
          <b>{clock(time)}</b> / {clock(duration)}
        </span>
        <button
          type="button"
          aria-label={muted ? "取消静音" : "静音"}
          onClick={() => video.current && (video.current.muted = !video.current.muted)}
          disabled={!url}
        >
          <Glyph icon={muted || volume === 0 ? "muted" : "volume"} />
        </button>
        <input
          className="volume"
          type="range"
          aria-label="音量"
          min={0}
          max={1}
          step={0.05}
          value={muted ? 0 : volume}
          style={{ "--level": `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
          onChange={(e) => {
            if (!video.current) return;
            video.current.volume = Number(e.currentTarget.value);
            video.current.muted = Number(e.currentTarget.value) === 0;
          }}
        />
        <button type="button" className="restore" data-on={restore} onClick={() => setRestore((on) => !on)} title="切换还原画面与原始画面">
          {restore ? "还原：开" : "还原：关"}
        </button>
        <button type="button" aria-label="全屏" onClick={() => screen.current?.requestFullscreen().catch(() => {})}>
          <Glyph icon="fullscreen" />
        </button>
      </Controls>
      {restore && strongNote && <Note data-tone={strongNote.bad ? "error" : "muted"}>{strongNote.text}</Note>}
      {audioNote && <Note data-tone="muted">{audioNote}</Note>}
    </Shell>
  );
}
