import { useEffect, useState } from "react";
import { styled } from "@linaria/react";

import { type EncoderInfo, type PlanPreview, hardwareEncoder, planPreview } from "../ipc";
import type { Tab } from "./TitleBar";
import defaultSettings from "../default-settings.json";

/**
 * What a seed left at the old defaults was: the shipped one, before new
 * settings got a random seed of their own. Tile uploads made back then that
 * do not carry their seed decrypt with it.
 */
const OLD_DEFAULT_SEED = defaultSettings.seed;
import { Badge, Button, Card, CardTitle, Field, Input, Label, Note, Slider, Switch, TextArea } from "./ui";

/** The values the sliders offer; every one of them is valid for the core (even, margin ≤ 98). */
export const TILE_RANGE = { min: 16, max: 256, step: 16 };
export const MARGIN_RANGE = { min: 0, max: 32, step: 4 };

/** Every tile the slider can offer without regard to the frame. */
const ANY_TILE = Array.from({ length: (TILE_RANGE.max - TILE_RANGE.min) / TILE_RANGE.step + 1 }, (_, i) => TILE_RANGE.min + i * TILE_RANGE.step);

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * The tiles to offer for a frame size: even ones that divide both sides, so
 * nothing is padded and the upload keeps the video's own size. A padded size
 * (1920×1088 for tile 32 on 1080p) is not a platform tier and gets rescaled,
 * which cost 8–9 VMAF in scripts/experiment/scramble_compare.sh. A size with
 * fewer than two such tiles (1366×768) falls back to every tile, padded.
 */
export function tileStops(width: number, height: number): number[] {
  const common = gcd(width, height);
  const aligned = [];
  for (let tile = TILE_RANGE.min; tile <= TILE_RANGE.max; tile += 2) {
    if (common % tile === 0) aligned.push(tile);
  }
  return aligned.length >= 2 ? aligned : ANY_TILE;
}

/** {@link tileStops}, or for a file restored by hand every tile an upload may have used. */
export function planTileStops(width: number, height: number, manual: boolean): number[] {
  return manual ? EVEN_TILES : tileStops(width, height);
}

/**
 * Every even tile in the slider's range: an upload restored by hand may have
 * used any of them (the command line scrambles with any even tile in it).
 */
const EVEN_TILES = Array.from({ length: (TILE_RANGE.max - TILE_RANGE.min) / 2 + 1 }, (_, i) => TILE_RANGE.min + i * 2);

/** The nearest value a slider can show, for settings saved before the sliders existed. */
export function snapToRange(value: number, { min, max, step }: { min: number; max: number; step: number }): number {
  return Math.min(max, Math.max(min, min + Math.round((value - min) / step) * step));
}

/** Twelve random digits, the first never 0: a number seed, which the intro QR can carry as is. */
function randomSeed(): string {
  const digits = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(digits, (byte, i) => (i === 0 ? 1 + (byte % 9) : byte % 10)).join("");
}

const SeedRow = styled.div`
  display: flex;
  gap: 8px;
  align-items: center;

  > input {
    flex: 1;
    min-width: 0;
  }
`;

const SizeRow = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
`;

const ResetRow = styled.div`
  display: flex;
  justify-content: flex-end;
`;

/** How the grid falls on the loaded video: the count of cells, and the upload size when it differs. */
const GridInfo = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-left: 2px solid;
  border-image: var(--accent-grad) 1;
  background: linear-gradient(90deg, var(--accent-soft), rgba(99, 102, 241, 0.05) 70%, transparent);
  animation: vx-fade 240ms var(--ease);

  .count {
    font-size: 13px;
    color: var(--text-2);
  }

  .count b {
    margin: 0 2px;
    font-size: 17px;
    font-weight: 600;
    color: #bae6fd;
    font-variant-numeric: tabular-nums;
  }

  .extra {
    font-size: 12px;
    color: var(--text-3);
  }
`;

function GridSummary({ preview, width, height, margin }: { preview: PlanPreview; width: number; height: number; margin: number }) {
  const resized = preview.upload_width !== width || preview.upload_height !== height;
  const padded = preview.work.pad_right > 0 || preview.work.pad_bottom > 0;
  const why = [padded && "补边", margin > 0 && "margin"].filter(Boolean).join("与");
  return (
    <GridInfo key={`${preview.columns}x${preview.rows}-${preview.upload_width}`}>
      <span className="count">
        视频会被切成
        <b>
          {preview.columns} × {preview.rows}
        </b>
        = <b>{preview.tile_count.toLocaleString()}</b> 格
      </span>
      {resized && (
        <span className="extra">
          {why}后上传 {preview.upload_width} × {preview.upload_height}（原视频 {width} × {height}）
        </span>
      )}
    </GridInfo>
  );
}

export interface PlanSettings {
  /** The source size, always taken from the loaded file. */
  width: number;
  height: number;
  tile: number;
  margin: number;
  seed: string;
  invert: boolean;
  intro: boolean;
  seedInIntro: boolean;
  gpu: boolean;
  /** Mirror the audio spectrum, which hides whose voice it is; viewers undo it in real time. */
  audio: boolean;
  /**
   * Block reversal of an older file, taken from its tag or intro and only
   * used to restore it; new files are never reversed. 0 otherwise.
   */
  audioMs: number;
  /**
   * High-strength encryption: the whole video, compressed and encrypted,
   * painted as data blocks (pipeline::strong). Tile, margin, inversion and the
   * GPU switch do not apply; the intro is always written.
   */
  strong: boolean;
  /** With `strong`: the sound joins the encrypted stream; off, the upload's track is mirrored as usual. */
  strongAudio: boolean;
}

/**
 * Thirty-eight random digits (~126 bits), the first never 0: the seed for a
 * high-strength upload, still a number the intro QR can carry.
 */
export function randomStrongSeed(): string {
  const digits: number[] = [];
  while (digits.length < 38) {
    for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
      // 250 = 25 × 10: bytes below it give unbiased digits.
      if (digits.length < 38 && byte < 250 && !(digits.length === 0 && byte % 10 === 0)) digits.push(byte % 10);
    }
  }
  return digits.join("");
}

/** Whether a seed is worth a high-strength upload: anything short or worded can be guessed. */
function strongEnough(seed: string): boolean {
  return /^[0-9]{20,}$/.test(seed) || [...seed].length >= 24;
}

interface Props {
  /** Encrypting: how to encrypt. Decrypting: what the loaded file says, and the seed. */
  purpose: Tab;
  settings: PlanSettings;
  /** Only what the user changed: the rest of `settings` may be derived (a tile fitted to the video). */
  onChange: (patch: Partial<PlanSettings>) => void;
  /** A video is loaded, so its size gives the grid real meaning. */
  hasFile: boolean;
  /** The loaded file is scrambled and carries its own geometry and switches, which must not change. */
  locked: boolean;
  /** The loaded file is a high-strength upload: its intro carries everything but, perhaps, the seed. */
  strongFile: boolean;
  /** For a scrambled file: whether its intro carried the seed. Null for any other file. */
  seedFromFile: boolean | null;
  /** Seconds of the loaded video, null without one. */
  duration: number | null;
  /** Restoring a file without parameters by hand; null when that does not apply (no file, or one that carries them). */
  manual: boolean | null;
  onManual: (on: boolean) => void;
  /** Decrypting by hand a high-strength video, from the parameters line its uploader gave. */
  manualStrong: boolean;
  onManualStrong: (on: boolean) => void;
  manualLine: string;
  onManualLine: (text: string) => void;
  /** The pasted line holds everything but, perhaps, the seed. */
  lineValid: boolean;
  onReset: () => void;
}

/** Every setting that decides how a video is encrypted, or how the loaded one is decrypted, in one list. */
export function PlanPanel({
  purpose,
  settings,
  onChange,
  hasFile,
  locked,
  strongFile,
  seedFromFile,
  duration,
  manual,
  onManual,
  manualStrong,
  onManualStrong,
  manualLine,
  onManualLine,
  lineValid,
  onReset,
}: Props) {
  const encrypting = purpose === "encrypt";
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // undefined while detecting, null when no hardware encoder initialises.
  const [encoder, setEncoder] = useState<EncoderInfo | null | undefined>(undefined);
  const { width, height, tile, margin } = settings;
  // Restoring by hand must reach whatever tile the uploader used, aligned or not.
  const fitted = planTileStops(width, height, Boolean(manual));
  // A scrambled file's own tile may lie off this video's stops (an old 32 on 1080p): show it where it is.
  const stops = locked && !fitted.includes(tile) ? [...fitted, tile].sort((a, b) => a - b) : fitted;
  const set = (patch: Partial<PlanSettings>) => onChange(patch);
  // Only encrypting chooses the mode; a file to decrypt brings its own.
  const strong = settings.strong && encrypting;
  const seedIsNumber = /^[0-9]{1,40}$/.test(settings.seed);

  useEffect(() => {
    let cancelled = false;
    hardwareEncoder()
      .then((result) => {
        if (!cancelled) setEncoder(result);
      })
      .catch(() => {
        if (!cancelled) setEncoder(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    planPreview({ width, height, tile, margin })
      .then((result) => {
        if (cancelled) return;
        setPreview(result);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setPreview(null);
        setError(String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [width, height, tile, margin]);

  if (!encrypting && !hasFile) {
    return (
      <Card>
        <CardTitle>解密参数</CardTitle>
        <Note data-tone="muted">载入加密过的视频后，这里显示从片头二维码读到的参数。</Note>
      </Card>
    );
  }

  // A file without parameters: decrypting it means describing it by hand, or it is not encrypted at all.
  const manualSwitch = manual !== null && (
    <Switch
      title="手动解密"
      description="这个视频读不到 Vatrix 参数（片头被剪掉或读不出）。如果它是加密过的视频，打开后照发布者给的参数填"
      checked={manual}
      onChange={onManual}
    />
  );
  const kindSwitch = manual && (
    <Switch
      title="高强度加密的视频"
      description={manualStrong ? "贴上发布者给的那一行参数（Vatrix高强度 salt=…），再填 seed" : "关着是打乱方块的视频：照发布者给的尺寸、tile 等填"}
      checked={manualStrong}
      onChange={onManualStrong}
    />
  );
  if (!encrypting && manual && manualStrong) {
    return (
      <Card>
        <CardTitle>解密参数</CardTitle>
        {manualSwitch}
        {kindSwitch}
        <Field>
          <Label>参数行</Label>
          {/* Several lines kept as pasted: a line break is where a seed at the end of a line stops. */}
          <TextArea
            spellCheck={false}
            rows={3}
            placeholder="Vatrix高强度 salt=… codec=… fps=30"
            value={manualLine}
            onChange={(e) => onManualLine(e.currentTarget.value)}
          />
          {lineValid ? (
            <Note data-tone="muted">参数已认出。</Note>
          ) : (
            manualLine && <Note data-tone="error">没认出：要有 salt（32 位十六进制）、codec 和 fps，把发布者给的整行贴进来。</Note>
          )}
        </Field>
        <Field>
          <Label>seed</Label>
          <Input type="text" spellCheck={false} value={settings.seed} onChange={(e) => set({ seed: e.currentTarget.value })} />
        </Field>
        <Switch
          title="视频开头有 1 秒 Vatrix 片头"
          description="片头还在、只是二维码读不出时打开；片头被剪掉了就关着"
          checked={settings.intro}
          onChange={(intro) => set({ intro })}
        />
      </Card>
    );
  }
  if (!encrypting && !locked && !strongFile && !manual) {
    return (
      <Card>
        <CardTitle>解密参数</CardTitle>
        {manualSwitch}
        <Note data-tone="muted">不是加密过的视频的话，请到「加密」页处理。</Note>
      </Card>
    );
  }

  if (strongFile) {
    return (
      <Card>
        <CardTitle>解密参数</CardTitle>
        <Note data-tone="muted">高强度加密的视频：其余参数都在片头二维码里，播放只需要 seed。</Note>
        <Field>
          <Label>seed</Label>
          <Input type="text" spellCheck={false} value={settings.seed} onChange={(e) => set({ seed: e.currentTarget.value })} />
          {seedFromFile ? (
            <Note data-tone="muted">seed 已从这个视频的片头二维码读出。</Note>
          ) : (
            <Note>这个视频的片头里没有 seed，现在填的是你自己的；不是你加密的视频，请改成发布者给的 seed。</Note>
          )}
        </Field>
      </Card>
    );
  }

  return (
    <Card>
      <CardTitle>{encrypting ? "加密设置" : "解密参数"}</CardTitle>
      {manualSwitch}
      {kindSwitch}
      {encrypting && (
        <Switch
          title="高强度加密"
          description="画面和声音整个压缩加密成数据方块，没有 seed 谁也看不到内容；画质降到约 2.5 Mbps，观众要登录 B 站才能看"
          checked={settings.strong}
          onChange={(on) =>
            // A short or worded seed would undo the point: switch to a long random one.
            set(on && !strongEnough(settings.seed) ? { strong: on, seed: randomStrongSeed() } : { strong: on })
          }
        />
      )}
      {manual && (
        <SizeRow>
          <Field>
            <Label>原始宽</Label>
            <Input type="number" min={1} value={settings.width} onChange={(e) => set({ width: Number(e.currentTarget.value) || 0 })} />
          </Field>
          <Field>
            <Label>原始高</Label>
            <Input type="number" min={1} value={settings.height} onChange={(e) => set({ height: Number(e.currentTarget.value) || 0 })} />
          </Field>
        </SizeRow>
      )}
      {strong && (
        <Note data-tone="muted">
          不切方块：原片缩放到 1080p、30 帧，压缩加密后画成满屏数据方块，片头二维码固定写入。没装插件的人只看到雪花方块。
        </Note>
      )}
      {!strong && (
        <>
      <Slider
        label="tile · 方块边长"
        unit=" px"
        value={tile}
        stops={stops}
        disabled={locked}
        onChange={(value) => set({ tile: value })}
        description={
          // One line, so the switches below stay in view; the full reasoning on hover.
          <span title="画面被切成的方块的边长。越小打乱得越碎，越认不出原画面；但方块边缘越多，平台转码后的接缝也越明显。">
            越小打乱越碎，但转码后接缝越明显
          </span>
        }
      />
      <Slider
        label="margin · 方块护边"
        unit=" px"
        value={margin}
        {...MARGIN_RANGE}
        disabled={locked}
        onChange={(value) => set({ margin: value })}
        description={
          <span title="每个方块四周多带的一圈像素，用来吸收转码在方块边缘造成的接缝，但上传画面会按 (tile+2×margin)/tile 放大。B 站这类会把超出 1080p 的画面缩回 1080p 的平台，实测加 margin 还原反而更糊；只有平台保留更大尺寸、按像素给码率时（YouTube 1440p 以上）才更清楚。0 表示不加。">
            传 B 站建议 0；YouTube 1440p 以上才有用
          </span>
        }
      />
      {locked && (
        <Note data-tone="muted">tile、margin、反色、片头和音频翻转都取自这个加密文件，解密和播放都按它来，不能修改。</Note>
      )}
      {error ? (
        <Note data-tone="error">{error}</Note>
      ) : hasFile && preview ? (
        <GridSummary preview={preview} width={width} height={height} margin={margin} />
      ) : (
        !hasFile && <Note data-tone="muted">载入视频后，这里会显示它被切成多少格。</Note>
      )}
      {/* YouTube makes a Short of any upload that is not landscape and at most three minutes long. */}
      {encrypting && preview && duration !== null && duration <= 180 && preview.upload_height >= preview.upload_width && (
        <Note data-tone="muted">
          竖屏或方形、3 分钟以内的视频传 YouTube 会变成 Shorts，那里还原不了；观众要在油猴菜单点「Vatrix：还原参数」跳到普通播放页。传 B 站不受影响。
        </Note>
      )}
        </>
      )}
      <Field>
        <Label>seed（数字或任意文字）</Label>
        <SeedRow>
          <Input type="text" spellCheck={false} value={settings.seed} onChange={(e) => set({ seed: e.currentTarget.value })} />
          {encrypting && (
            <Button
              size="small"
              title={strong ? "换成一个随机的 38 位数字（约 126 位强度）" : "换成一个随机的 12 位数字"}
              onClick={() => set({ seed: strong ? randomStrongSeed() : randomSeed() })}
            >
              随机
            </Button>
          )}
        </SeedRow>
        {strong && !strongEnough(settings.seed) && (
          <Note>这个 seed 太短或是普通的词，别人能一个个试出来；建议点「随机」换成 38 位随机数字。</Note>
        )}
        {strong && settings.seedInIntro && !seedIsNumber && (
          <Note data-tone="error">只有 40 位以内的纯数字 seed 能写进片头二维码：点「随机」，或者关掉下面的「把 seed 也写进二维码」。</Note>
        )}
        {seedFromFile === true && <Note data-tone="muted">seed 已从这个视频的片头二维码读出。</Note>}
        {seedFromFile === false && (
          <Note>
            这个视频的片头里没有 seed，现在填的是你自己的；不是你加密的视频，请改成发布者给的 seed。以前用默认设置加密的，seed 是 {OLD_DEFAULT_SEED}。
          </Note>
        )}
        {!encrypting && manual && <Note data-tone="muted">填发布者给的 seed；以前用默认设置加密的，seed 是 {OLD_DEFAULT_SEED}。</Note>}
      </Field>

      {strong ? (
        <div>
          <Switch
            title="把 seed 也写进二维码"
            description={settings.seedInIntro ? "任何装了脚本的人都能直接观看" : "seed 只发给要看的人"}
            checked={settings.seedInIntro}
            onChange={(seedInIntro) => set({ seedInIntro })}
          />
          <Switch
            title="声音一起加密"
            description={
              settings.strongAudio
                ? "声音放进加密数据（Opus 64k），没装插件的人听到的是静音"
                : "声音照旧频谱翻转：音质好些，但听得出旋律和节奏"
            }
            checked={settings.strongAudio}
            onChange={(strongAudio) => set({ strongAudio })}
          />
        </div>
      ) : (
      <div>
        <Switch
          title="反色"
          description="加密与还原两端需要保持一致"
          checked={settings.invert}
          disabled={locked}
          onChange={(invert) => set({ invert })}
        />
        {/* On a scrambled file this says whether it starts with an intro to skip, not whether to write one. */}
        <Switch
          title="片头二维码"
          description={
            !encrypting
              ? "视频开头有 1 秒 Vatrix 片头（解密时跳过）"
              : "在片头第一秒显示含编码参数的二维码，供解码方读取"
          }
          checked={settings.intro}
          disabled={locked}
          onChange={(intro) => set({ intro })}
        />
        {encrypting && (
          <Switch
            title="把 seed 也写进二维码"
            description={settings.intro ? "任何装了脚本的人都能直接观看" : "需要先打开片头二维码"}
            checked={settings.seedInIntro}
            disabled={!settings.intro}
            onChange={(seedInIntro) => set({ seedInIntro })}
          />
        )}
        <Switch
          title="音频频谱翻转"
          description="164 Hz–10 kHz 上下颠倒；观众端实时还原"
          checked={settings.audio}
          disabled={locked}
          onChange={(audio) => set({ audio })}
        />
        <Switch
          title={
            <>
              显卡编码{" "}
              {encoder === undefined ? (
                <Badge>检测中…</Badge>
              ) : encoder ? (
                <Badge data-tone="success">{encoder.label}</Badge>
              ) : (
                <Badge>仅 CPU</Badge>
              )}
            </>
          }
          description={encoder ? `使用 ${encoder.codec}，失败时自动回退 CPU` : "未检测到可用的显卡编码器，将使用 CPU（libx264）"}
          checked={settings.gpu}
          disabled={encoder === null}
          onChange={(gpu) => set({ gpu })}
        />
      </div>
      )}
      {settings.audioMs > 0 && (
        <Note data-tone="muted">
          旧版文件：音频还做了 {settings.audioMs} ms 分块倒放{settings.audio ? "和频谱翻转" : ""}，解密时一并还原。
        </Note>
      )}
      {encrypting && (
        <ResetRow>
          <Button variant="ghost" size="small" onClick={onReset}>
            恢复默认设置
          </Button>
        </ResetRow>
      )}
    </Card>
  );
}
