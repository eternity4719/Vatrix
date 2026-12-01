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
