import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { styled } from "@linaria/react";

import { type JobResult, type Mode, type Progress, type StrongJobResult, describeAudio } from "../ipc";
import { Button, ProgressBar } from "./ui";

export interface JobState {
  running: boolean;
  /** Held between frames; the ffmpeg processes idle until resumed. */
  paused: boolean;
  mode: Mode | null;
  progress: Progress | null;
  /** A tile job's result, or a high-strength one's (which has a `salt`). */
  result: JobResult | StrongJobResult | null;
  error: string | null;
  /** Stopped by the user: no output, and nothing went wrong. */
  cancelled: boolean;
}

const Bar = styled.footer`
  position: relative;
  display: flex;
  align-items: center;
  gap: 20px;
  flex: none;
  min-height: 68px;
  padding: 12px 16px;
  background: var(--bg-chrome);
  backdrop-filter: blur(10px);

  /* A lit seam along the top edge. */
  &::before {
    content: "";
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 1px;
    background: var(--border);
  }

  &::after {
    content: "";
    position: absolute;
    top: 0;
    left: 10%;
    right: 10%;
    height: 1px;
    background: var(--accent-line);
  }
`;

/** One line: the label, the folder in a box that grows with it up to a limit, and its buttons. */
const Output = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 1 auto;
  min-width: 0;
  padding-right: 20px;
  border-right: 1px solid var(--border);

  .label {
    flex: none;
    font-size: 14px;
    color: var(--text-2);
  }

  .path {
    flex: 0 1 auto;
    min-width: 160px;
    max-width: 260px;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-s);
    background: var(--well);
    box-shadow: var(--well-shadow);
    color: var(--text);
    font-size: 13px;
    line-height: 28px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .path[data-default="true"] {
    color: var(--text-3);
  }
`;

const Status = styled.div`
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 6px;
  flex: 1;
  min-width: 0;

  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    font-size: 13px;
    color: var(--text-2);
  }

  .text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  button {
    flex: none;
  }

  .percent {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }

  .done {
    flex: none;
    white-space: nowrap;
    color: var(--success);
  }

  .error {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    color: var(--danger);
    font-size: 12px;
    user-select: text;
  }

  .hint {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    color: var(--text-3);
  }
`;

const Actions = styled.div`
  display: flex;
  gap: 10px;
  flex: none;
`;

interface Props {
  outputDir: string;
  onOutputDir: (dir: string) => void;
  canRun: boolean;
  /** Why the loaded file cannot be processed here at all, shown in place of the usual hint. */
  blocked: string | null;
  /** The loaded file carries Vatrix parameters, so it can only be restored. */
  scrambled: boolean;
  job: JobState;
  /** After a scramble: the parameters line viewers need, see `shareText`. */
  share: string | null;
  onRun: (mode: Mode) => void;
  onPause: (paused: boolean) => void;
  onCancel: () => void;
  /** Loads a scrambled output and plays it restored. */
  onPreview: (path: string) => void;
}

/** Seconds of recent progress the speed is measured over. */
const RATE_WINDOW_MS = 5000;

/**
 * Frames per second over the last few seconds and the time left at that pace;
 * null until there is enough to measure. A pause starts the measurement over.
 */
function useRate(job: JobState): { fps: number; remaining: number } | null {
  const samples = useRef<{ at: number; done: number }[]>([]);
  const progress = job.progress;
  const measuring = job.running && !job.paused;
  useEffect(() => {
    if (!measuring) samples.current = [];
  }, [measuring]);
  useEffect(() => {
    if (!measuring || !progress) return;
    const now = performance.now();
    const kept = samples.current.filter((sample) => now - sample.at <= RATE_WINDOW_MS);
    kept.push({ at: now, done: progress.done });
    samples.current = kept;
  }, [measuring, progress]);
  const kept = samples.current;
  if (!progress || kept.length < 2) return null;
  const first = kept[0];
  const last = kept[kept.length - 1];
  const seconds = (last.at - first.at) / 1000;
  if (seconds < 1 || last.done <= first.done) return null;
  const fps = (last.done - first.done) / seconds;
  return { fps, remaining: Math.max(0, progress.total - progress.done) / fps };
}

/** 0:42, 12:05, 1:02:05. */
function formatDuration(seconds: number): string {
  const whole = Math.ceil(seconds);
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Where results go, how the current job is doing, and the two things the app does. */
export function ActionBar({ outputDir, onOutputDir, canRun, blocked, scrambled, job, share, onRun, onPause, onCancel, onPreview }: Props) {
  const rate = useRate(job);
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => setCopied("idle"), [share]);

  async function copyShare() {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share);
      setCopied("done");
    } catch {
      setCopied("failed");
    }
  }

  async function pickDir() {
    const chosen = await open({ directory: true, multiple: false, defaultPath: outputDir || undefined });
    if (typeof chosen === "string") onOutputDir(chosen);
  }

  const busy = job.running;
  const verb = job.mode === "restore" ? "解密" : "加密";
  const done = job.progress?.done ?? 0;
  const total = job.progress?.total ?? 0;
  const ratio = total ? done / total : 0;

  let status;
  if (busy) {
    status = (
      <>
        <div className="line">
          <span className="text">
            {job.paused ? "已暂停" : `${verb}中…`} {total ? `${done} / ${total} 帧` : "准备中"}
            {rate && !job.paused && ` · ${Math.round(rate.fps)} 帧/秒 · 剩余约 ${formatDuration(rate.remaining)}`}
          </span>
          <span className="percent">{Math.round(ratio * 100)}%</span>
        </div>
        <ProgressBar ratio={ratio} tone={job.mode === "restore" ? "violet" : "accent"} paused={job.paused} />
      </>
    );
  } else if (job.cancelled) {
    status = <span className="hint">已取消{verb}，没有生成文件</span>;
  } else if (job.error) {
    status = (
      <div className="error" title={job.error}>
        {verb}失败：{job.error}
      </div>
    );
  } else if (job.result && "salt" in job.result) {
    const result = job.result;
    const sound = result.audio ? "声音一起加密" : result.audio_mirror ? "声音频谱翻转" : "原视频没有声音";
    status = (
      <div className="line">
        <span className="done">✓ 高强度加密完成</span>
        <span className="text" title={result.output}>
          {result.frames} 帧 · 隐藏视频约 {result.hidden_kbps} kbps · {sound}
        </span>
        {/* The desktop player cannot decrypt it; only the browser script plays it. */}
        {share && (
          <Button variant="ghost" size="small" title={share} onClick={copyShare}>
            {copied === "done" ? "已复制" : copied === "failed" ? "复制失败" : "复制观看说明"}
          </Button>
        )}
        <Button variant="ghost" size="small" onClick={() => revealItemInDir(result.output)}>
          打开文件夹
        </Button>
      </div>
    );
  } else if (job.result) {
    const result = job.result;
    status = (
      <div className="line">
        <span className="done">✓ {verb}完成</span>
        <span className="text" title={result.output}>
          {result.frames} 帧 · {result.encoder} · 音频{describeAudio(result)}
          {job.mode === "scramble" && ` · 上传尺寸 ${result.upload_width} × ${result.upload_height}`}
          {result.invert_off_for_hdr && " · HDR 视频不支持反色，已自动关闭"}
        </span>
        {job.mode === "scramble" && (
          <Button variant="ghost" size="small" title="载入加密后的视频，按观众端的方式实时还原播放" onClick={() => onPreview(result.output)}>
            看还原效果
          </Button>
        )}
        {share && (
          <Button variant="ghost" size="small" title={share} onClick={copyShare}>
            {copied === "done" ? "已复制" : copied === "failed" ? "复制失败" : "复制观看参数"}
          </Button>
        )}
        <Button variant="ghost" size="small" onClick={() => revealItemInDir(result.output)}>
          打开文件夹
        </Button>
      </div>
    );
  } else {
    const hint = blocked
      ? blocked
      : !canRun
      ? "先在左侧选择一个视频"
      : scrambled
        ? "这是加密过的视频，参数已读出，点「解密还原」"
        : "参数确认后，点「加密打乱」";
    status = <span className="hint">{hint}</span>;
  }

  return (
    <Bar>
      <Output>
        <span className="label">输出到：</span>
        <span className="path" data-default={!outputDir} title={outputDir || undefined}>
          {outputDir || "与视频相同的文件夹"}
        </span>
        <Button size="small" onClick={pickDir} disabled={busy}>
          更改
        </Button>
        {outputDir && (
          <Button variant="ghost" size="small" aria-label="恢复为视频所在文件夹" title="恢复为视频所在文件夹" onClick={() => onOutputDir("")} disabled={busy}>
            ×
          </Button>
        )}
      </Output>
      <Status aria-live="polite">{status}</Status>
      <Actions>
        {busy && (
          <>
            <Button variant="ghost" size="large" onClick={onCancel}>
              取消
            </Button>
            <Button size="large" onClick={() => onPause(!job.paused)}>
              {job.paused ? "继续" : "暂停"}
            </Button>
          </>
        )}
        {/* Each file goes one way only: restoring a plain video or scrambling a scrambled one gives garbage. */}
        <Button
          variant="violet"
          size="large"
          disabled={!canRun || busy || !scrambled}
          title={canRun && !scrambled ? "这个视频没有 Vatrix 参数，不是加密过的视频" : undefined}
          onClick={() => onRun("restore")}
        >
          解密还原
        </Button>
        <Button
          variant="primary"
          size="large"
          disabled={!canRun || busy || scrambled}
          title={canRun && scrambled ? "这个视频已经加密过了" : undefined}
          onClick={() => onRun("scramble")}
        >
          加密打乱
        </Button>
      </Actions>
    </Bar>
  );
}
