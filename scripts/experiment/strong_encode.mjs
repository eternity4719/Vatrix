// High-strength picture and sound, prototype encoder: a clip → hidden H.264
// stream plus Opus 64k sound, interleaved → encrypted, RS-coded carrier frames
// (viewer/strong.js) → carrier.mp4 as the app would upload it (x264 crf 16,
// AAC silence: the real sound only travels inside the picture), plus a
// fragmented, video-only copy for viewer/strong.html and meta.json with what
// the player needs besides the seed. Production belongs in the Rust pipeline;
// this only exists to try the format in browsers.
//
// Usage: node scripts/experiment/strong_encode.mjs <source> <seed> [seconds 30] [start 0] [kbps 2500]
// Output: target/experiment/strong/<source name>/
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_PACKET_MS, HEIGHT, PAYLOAD_BYTES, WIDTH, carrierSlice, deriveKey, packRecords, paintCarrier, sealCarrier,
} from '../../viewer/strong.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FFMPEG = join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe');
const FPS = 30;
const THREADS = '6';
const AUDIO_KBPS = 64;

const [source, seed, seconds = '30', start = '0', kbps = '2500'] = process.argv.slice(2);
if (!source || !seed) {
  console.error('usage: node scripts/experiment/strong_encode.mjs <source> <seed> [seconds] [start] [kbps]');
  process.exit(2);
}
const out = join(ROOT, 'target', 'experiment', 'strong', basename(source, extname(source)));
mkdirSync(out, { recursive: true });

const run = (args) => {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${args.join(' ')}`);
};

// 1. The hidden stream: no B-frames (decode order = display order), a keyframe
// every second for seeking, an AUD before every access unit to split on.
const rate = Number(kbps);
run(['-ss', start, '-t', seconds, '-i', source, '-an',
  '-vf', `scale=${WIDTH}:${HEIGHT}:flags=lanczos,fps=${FPS}`, '-pix_fmt', 'yuv420p',
  '-c:v', 'libx264', '-preset', 'medium', '-b:v', `${rate}k`, '-maxrate', `${Math.round(rate * 1.1)}k`,
  '-bufsize', `${rate}k`, '-bf', '0', '-g', String(FPS), '-keyint_min', String(FPS), '-sc_threshold', '0',
  '-x264-params', 'aud=1', '-threads', THREADS, '-f', 'h264', join(out, 'hidden.h264')]);
run(['-r', String(FPS), '-i', join(out, 'hidden.h264'), '-c', 'copy', join(out, 'hidden.mp4')]);

const h264 = readFileSync(join(out, 'hidden.h264'));
const nals = [];
for (let i = 0; i + 3 < h264.length; i++) {
  if (h264[i] === 0 && h264[i + 1] === 0 && h264[i + 2] === 1) {
    const begin = i > 0 && h264[i - 1] === 0 ? i - 1 : i;
    nals.push({ begin, type: h264[i + 3] & 31, header: i + 3 });
    i += 2;
  }
}
const units = [];
let codec = null;
for (let n = 0; n < nals.length; n++) {
  if (nals[n].type === 7 && !codec) {
    const p = nals[n].header + 1;
    codec = `avc1.${[h264[p], h264[p + 1], h264[p + 2]].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  if (nals[n].type !== 9) continue;
  let end = n + 1;
  while (end < nals.length && nals[end].type !== 9) end++;
  const stop = end < nals.length ? nals[end].begin : h264.length;
  const key = nals.slice(n, end).some((x) => x.type === 5);
  units.push({ index: units.length, key, data: h264.subarray(nals[n].begin, stop) });
}
if (!units.length || !units[0].key) throw new Error('the hidden stream must start with a keyframe');

// 1b. The sound: Opus, 20 ms packets, out of an Ogg file (the first two packets are its headers).
run(['-ss', start, '-t', seconds, '-i', source, '-vn', '-ac', '2', '-ar', '48000',
  '-c:a', 'libopus', '-b:a', `${AUDIO_KBPS}k`, '-frame_duration', String(AUDIO_PACKET_MS), '-application', 'audio',
  '-f', 'ogg', join(out, 'hidden.ogg')]);
const ogg = readFileSync(join(out, 'hidden.ogg'));
const packets = [];
let partial = [];
for (let at = 0; at + 27 <= ogg.length;) {
  if (ogg.toString('latin1', at, at + 4) !== 'OggS') throw new Error('broken Ogg page');
  const segments = ogg[at + 26];
  let body = at + 27 + segments;
  for (let s = 0; s < segments; s++) {
    const lace = ogg[at + 27 + s];
    partial.push(ogg.subarray(body, body + lace));
    body += lace;
    if (lace < 255) {
      packets.push(Buffer.concat(partial));
      partial = [];
    }
  }
  at = body;
}
const audio = packets.slice(2).map((data, index) => ({ index, key: true, audio: true, data }));
// One stream in time order, sound first at equal times so it is never behind the picture.
const timeOf = (u) => (u.audio ? u.index * AUDIO_PACKET_MS / 1000 : u.index / FPS);
const records = [...units, ...audio].sort((a, b) => timeOf(a) - timeOf(b) || Number(b.audio) - Number(a.audio));

// 2. Carriers: one stream, cut into equal payloads; as many carriers as hidden
// frames at least, so the carrier runs as long as the clip.
const { stream, starts } = packRecords(records);
const carriers = Math.max(Math.ceil(stream.length / PAYLOAD_BYTES), units.length);
const salt = new Uint8Array(randomBytes(16));
const key = await deriveKey(seed, salt);

const encoder = spawn(FFMPEG, ['-v', 'error', '-y',
  '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${WIDTH}x${HEIGHT}`, '-r', String(FPS), '-i', '-',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-map', '0:v', '-map', '1:a', '-shortest',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-threads', THREADS, '-c:a', 'aac', '-b:a', '192k',
  join(out, 'carrier.mp4')], { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((ok, fail) => encoder.on('close', (code) => (code === 0 ? ok() : fail(new Error(`carrier encode exited ${code}`)))));
const frame = new Uint8Array(WIDTH * HEIGHT * 3 / 2);
for (let i = 0; i < carriers; i++) {
  const { payload, firstRecord } = carrierSlice(stream, starts, i);
  paintCarrier(await sealCarrier(key, i, firstRecord, payload), frame);
  if (!encoder.stdin.write(frame)) await new Promise((ok) => encoder.stdin.once('drain', ok));
  if (i % 150 === 0) process.stderr.write(`carrier ${i}/${carriers}\r`);
}
encoder.stdin.end();
await done;
run(['-i', join(out, 'carrier.mp4'), '-an', '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
  join(out, 'carrier-frag.mp4')]);

const meta = {
  version: 1, fps: FPS, width: WIDTH, height: HEIGHT, codec,
  salt: Buffer.from(salt).toString('hex'), frames: units.length, audioPackets: audio.length, audioKbps: AUDIO_KBPS, carriers,
  hiddenKbps: Math.round(stream.length * 8 / (units.length / FPS) / 1000),
  carrierKbps: Math.round(PAYLOAD_BYTES * 8 * FPS / 1000),
};
writeFileSync(join(out, 'meta.json'), JSON.stringify(meta, null, 2));
console.log(JSON.stringify(meta));
console.log(out);
