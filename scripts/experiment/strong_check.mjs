// Reads a high-strength carrier back offline: decodes it with ffmpeg (scaled
// to 1920×1080 if a platform tier is smaller), demodulates, RS-corrects and
// decrypts every frame, and checks the records against the hidden stream.
// Usage: node scripts/experiment/strong_check.mjs <carrier video> <meta.json> <seed>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HEIGHT, RS_K, RS_N, RecordReader, WIDTH, deriveKey, openCarrier, readCarrier } from '../../viewer/strong.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FFMPEG = join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe');
const [file, metaPath, seed] = process.argv.slice(2);
if (!seed) {
  console.error('usage: node scripts/experiment/strong_check.mjs <carrier video> <meta.json> <seed>');
  process.exit(2);
}
const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
const key = await deriveKey(seed, Uint8Array.from(Buffer.from(meta.salt, 'hex')));

const decoder = spawn(FFMPEG, ['-v', 'error', '-i', file, '-an', '-vf', `scale=${WIDTH}:${HEIGHT}:flags=bicubic`,
  '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
const size = WIDTH * HEIGHT * 3 / 2;
const reader = new RecordReader();
const stats = { frames: 0, corrected: 0, worst: 0, rescued: 0, audio: 0, rs: 0, auth: 0, records: 0, keys: 0, ms: 0 };
let pending = Buffer.alloc(0);
const frames = [];
decoder.stdout.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= size) {
    frames.push(pending.subarray(0, size));
    pending = pending.subarray(size);
  }
});
await new Promise((ok) => decoder.on('close', ok));

// Uploads made by the app start with a one-second QR intro (meta.intro).
const introFrames = Math.round((meta.intro ?? 0) * meta.fps);
for (let index = 0; index < frames.length - introFrames; index++) {
  const f = frames[index + introFrames];
  const t0 = performance.now();
  const { coded, confidence } = readCarrier({
    y: f.subarray(0, WIDTH * HEIGHT), yStride: WIDTH,
    u: f.subarray(WIDTH * HEIGHT, size * 5 / 6), uStride: WIDTH / 2,
    v: f.subarray(size * 5 / 6), vStride: WIDTH / 2, chromaStep: 1,
  });
  const opened = await openCarrier(key, index, coded, confidence);
  stats.ms += performance.now() - t0;
  stats.frames++;
  if (opened.failed) {
    stats[opened.failed]++;
    reader.lose();
    continue;
  }
  stats.corrected += opened.corrected;
  stats.worst = Math.max(stats.worst, opened.worst);
  stats.rescued += opened.rescued;
  for (const record of reader.push(index, opened.firstRecord, opened.payload)) {
    if (record.audio) { stats.audio++; continue; }
    stats.records++;
    if (record.key) stats.keys++;
  }
}
console.log(`${file}: ${stats.frames} carriers, RS fixed ${stats.corrected} bytes (${(stats.corrected / stats.frames).toFixed(1)}/frame, ` +
  `worst codeword ${stats.worst}/${(RS_N - RS_K) / 2}, ${stats.rescued} codewords rescued by erasures), RS failed ${stats.rs}, auth failed ${stats.auth}, ` +
  `records ${stats.records}/${meta.frames}, audio packets ${stats.audio}/${meta.audioPackets ?? 0}, ${(stats.ms / stats.frames).toFixed(1)} ms/frame`);
