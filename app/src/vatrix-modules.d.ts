// Types for the browser modules the player shares with the userscript
// (aliased in vite.config.ts); only what the app uses.

declare module "@vatrix/viewer" {
  export interface RestorerParams {
    /** Source size before padding. */
    width: number;
    height: number;
    tile: number;
    margin: number;
    seed: string;
    invert?: boolean;
  }

  export interface Restorer {
    /** Draws one restored frame of `source` into the context's canvas. */
    draw(source: HTMLVideoElement): void;
    destroy(): void;
  }

  export function createRestorer(gl: WebGL2RenderingContext, params: RestorerParams): Restorer;

  /** Draws whole frames (the high-strength mode's hidden video) onto the canvas. */
  export const createFrameBlitter: (gl: WebGL2RenderingContext) => unknown;

  /** Factory the audio worklet is built from. */
  export const createMirrorStream: (...args: never[]) => unknown;
  /** Samples the real-time spectrum mirror lags by; encoders shift the track early by as much. */
  export const MIRROR_STREAM_LATENCY: number;
}

declare module "@vatrix/audio" {
  export interface AudioHandle {
    readonly mode: string;
    enable(): void;
    disable(): void;
    destroy(): void;
  }

  /**
   * Routes the video's own sound through the spectrum mirror in real time.
   * Holds the original muted until Web Audio may start (after a click).
   */
  export function createRealtimeMirror(options: {
    video: HTMLVideoElement;
    report: (state: string, text: string) => void;
    fallback?: () => AudioHandle;
    createMirrorStream: unknown;
    size?: number;
  }): AudioHandle;
}

declare module "@vatrix/strong" {
  import type { Restorer } from "@vatrix/viewer";

  /** What a high-strength video needs besides the seed, as the parameters line carries it. */
  export interface StrongParamsLine {
    salt: string;
    codec: string;
    fps: number;
    audio: boolean;
    audioMirror: boolean;
    seed?: string | null;
  }

  /** The parameters line in some text (`Vatrix高强度 salt=… codec=… fps=…`), or null. */
  export function strongMeta(text: string): (StrongParamsLine & { seed: string | null }) | null;

  /** Writes the line `strongMeta` reads; the seed only when given. */
  export function strongLine(params: StrongParamsLine): string;

  /** What the worker reads the carrier from; `mp4` is a plain MP4 read by range. */
  export interface StrongSource {
    kind: "mp4";
    url: string;
  }

  /**
   * Plays a high-strength upload: a worker decodes and decrypts the carrier,
   * `draw` shows the hidden frame due at the video's time, the hidden sound
   * (if any) plays in step with the video. `report` gets status lines.
   */
  export function createStrongRestorer(
    gl: WebGL2RenderingContext,
    options: {
      video: HTMLVideoElement;
      meta: {
        width: number;
        height: number;
        intro: number;
        salt: string;
        codec: string;
        fps: number;
        audio: boolean;
      };
      seed: string;
      locate: () => Promise<{ label: string; source: StrongSource }>;
      createWorker: () => Worker;
      createFrameBlitter: unknown;
      report: (text: string, bad?: boolean) => void;
    },
  ): Restorer;
}

declare module "@vatrix/settings" {
  /**
   * The parameters line for a video description or a viewer, in the format
   * the script's description import reads, plus where to get the script.
   * `seedOmitted` when the seed is not one word and had to be left out.
   */
  export function shareText(plan: {
    width: number;
    height: number;
    tile: number;
    margin: number;
    seed: string;
    invert: boolean;
    audioMirror: boolean;
  }): { text: string; seedOmitted: boolean };
}
