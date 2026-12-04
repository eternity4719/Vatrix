// Worker for viewer/strong.html: fetches a carrier, decodes it with WebCodecs,
// reads, corrects and decrypts every frame, decodes the hidden stream and
// posts its frames (VideoFrame, transferred) to the page: at most FRAMES_OUT
// decoded at a time, with up to RECORDS_AHEAD compressed frames buffered.
import { demuxFmp4 } from './fmp4.js';
import { HEIGHT, RS_K, RS_N, RecordReader, WIDTH, deriveKey, openCarrier, readCarrier } from './strong.js';

const FRAMES_OUT = 4;
const RECORDS_AHEAD = 90;
let inFlight = 0;
/** Set once playback starts: decodes more as soon as the page frees a frame. */
let feedHook = null;
let wake = null;
// Woken by decoder output, queue drain or the page consuming frames; the
// timeout keeps a missed wake-up from stalling the pipeline.
const sleep = () => new Promise((ok) => { wake = ok; setTimeout(ok, 10); });
const poke = () => { const w = wake; wake = null; w?.(); };

self.onmessage = ({ data }) => {
  if (data.type === 'consumed') {
    inFlight -= data.count;
    feedHook?.();
    poke();
  }
  if (data.type === 'start') start(data).catch((error) => self.postMessage({ type: 'error', message: String(error?.message ?? error) }));
};

const stats = {
  carriers: 0, corrected: 0, worst: 0, limit: (RS_N - RS_K) / 2, rescued: 0, rs: 0, auth: 0, records: 0, skipped: 0, hidden: 0,
  copyMs: 0, readMs: 0, openMs: 0, path: '', format: '', size: '', windowStart: 0, windowCarriers: 0, fps: 0,
};

/** Y, U, V of an RGB frame (BT.709 limited), for frames copyTo cannot hand over or that need scaling. */
let canvas = null, context = null;
function planesFromCanvas(frame) {
  canvas ??= new OffscreenCanvas(WIDTH, HEIGHT);
  context ??= canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(frame, 0, 0, WIDTH, HEIGHT);
  const rgba = context.getImageData(0, 0, WIDTH, HEIGHT).data;
  const y = new Uint8Array(WIDTH * HEIGHT);
  const u = new Uint8Array(WIDTH * HEIGHT / 4);
  const v = new Uint8Array(WIDTH * HEIGHT / 4);
  for (let i = 0, p = 0; i < y.length; i++, p += 4) {
    y[i] = 16 + 0.1826 * rgba[p] + 0.6142 * rgba[p + 1] + 0.0620 * rgba[p + 2];
  }
  for (let cy = 0; cy < HEIGHT / 2; cy++) {
    for (let cx = 0; cx < WIDTH / 2; cx++) {
      const p = ((cy * 2) * WIDTH + cx * 2) * 4;
      const [r, g, b] = [rgba[p], rgba[p + 1], rgba[p + 2]];
      u[cy * WIDTH / 2 + cx] = 128 - 0.1006 * r - 0.3386 * g + 0.4392 * b;
      v[cy * WIDTH / 2 + cx] = 128 + 0.4392 * r - 0.3989 * g - 0.0403 * b;
    }
  }
  return { y, yStride: WIDTH, u, uStride: WIDTH / 2, v, vStride: WIDTH / 2, chromaStep: 1 };
}

let copyBuffer = null;
async function planesOf(frame) {
  const native = frame.codedWidth >= WIDTH && frame.displayWidth === WIDTH && frame.displayHeight === HEIGHT;
  if (native && (frame.format === 'I420' || frame.format === 'NV12')) {
    const size = frame.allocationSize();
    if (!copyBuffer || copyBuffer.length < size) copyBuffer = new Uint8Array(size);
    const layout = await frame.copyTo(copyBuffer);
    stats.path = 'copyTo';
    if (frame.format === 'I420') {
      return {
        y: copyBuffer.subarray(layout[0].offset), yStride: layout[0].stride,
        u: copyBuffer.subarray(layout[1].offset), uStride: layout[1].stride,
        v: copyBuffer.subarray(layout[2].offset), vStride: layout[2].stride, chromaStep: 1,
      };
    }
    return {
      y: copyBuffer.subarray(layout[0].offset), yStride: layout[0].stride,
      u: copyBuffer.subarray(layout[1].offset), uStride: layout[1].stride,
      v: copyBuffer.subarray(layout[1].offset + 1), vStride: layout[1].stride, chromaStep: 2,
    };
  }
  stats.path = 'canvas';
  return planesFromCanvas(frame);
}

async function start({ carrierUrl, meta, seed }) {
  const response = await fetch(carrierUrl);
  if (!response.ok) throw new Error(`载体下载失败：HTTP ${response.status}`);
  const buffer = await response.arrayBuffer();
  const track = demuxFmp4(buffer);
  const key = await deriveKey(seed, Uint8Array.from(meta.salt.match(/../g), (h) => parseInt(h, 16)));
  const base = Math.min(...track.samples.map((s) => s.cts));
  self.postMessage({ type: 'loaded', carriers: track.samples.length, codec: track.codec, width: track.width, height: track.height });

  const hidden = new VideoDecoder({
    output: (frame) => {
      inFlight++;
      stats.hidden++;
      self.postMessage({ type: 'frame', frame, index: Math.round(frame.timestamp * meta.fps / 1e6), ahead: pending.length }, [frame]);
      poke();
    },
    error: (e) => self.postMessage({ type: 'error', message: `隐藏视频解码出错：${e.message}` }),
  });
  hidden.addEventListener('dequeue', poke);
  hidden.configure({ codec: meta.codec, optimizeForLatency: true });

  const queue = [];
  const carrier = new VideoDecoder({
    output: (frame) => { queue.push(frame); poke(); },
    error: (e) => self.postMessage({ type: 'error', message: `载体解码出错：${e.message}` }),
  });
  carrier.addEventListener('dequeue', poke);
  carrier.configure({ codec: track.codec, description: track.description });

  const reader = new RecordReader();
  let needKey = true;
  stats.windowStart = performance.now();
  const report = setInterval(() => {
    const now = performance.now();
    stats.fps = stats.windowCarriers * 1000 / (now - stats.windowStart);
    stats.windowStart = now;
    stats.windowCarriers = 0;
    self.postMessage({ type: 'stats', stats: { ...stats } });
  }, 500);

  async function process(frame) {
    const index = Math.round((frame.timestamp - base * 1e6 / track.timescale) * meta.fps / 1e6);
    stats.format = String(frame.format);
    stats.size = `${frame.displayWidth}×${frame.displayHeight}`;
    const t0 = performance.now();
    let planes;
    try { planes = await planesOf(frame); } finally { frame.close(); }
    const t1 = performance.now();
    const { coded, confidence } = readCarrier(planes);
    const t2 = performance.now();
    const opened = await openCarrier(key, index, coded, confidence);
    const t3 = performance.now();
    stats.copyMs += t1 - t0;
    stats.readMs += t2 - t1;
    stats.openMs += t3 - t2;
    stats.carriers++;
    stats.windowCarriers++;
    if (opened.failed) {
      stats[opened.failed]++;
      reader.lose();
      needKey = true;
      return;
    }
    stats.corrected += opened.corrected;
    stats.worst = Math.max(stats.worst, opened.worst);
    stats.rescued += opened.rescued;
    for (const record of reader.push(index, opened.firstRecord, opened.payload)) {
      stats.records++;
      if (needKey && !record.key) { stats.skipped++; continue; }
      needKey = false;
      pending.push(record);
    }
  }

  // Decoded frames are scarce (a hardware decoder has a small pool), so the
  // buffer is kept compressed and decoded just in time for the page.
  const pending = [];
  function feed() {
    while (pending.length && inFlight + hidden.decodeQueueSize < FRAMES_OUT) {
      const record = pending.shift();
      hidden.decode(new EncodedVideoChunk({
        type: record.key ? 'key' : 'delta', timestamp: record.index * 1e6 / meta.fps, duration: 1e6 / meta.fps, data: record.data,
      }));
    }
    stats.ahead = pending.length;
  }
  feedHook = feed;

  let next = 0;
  while (next < track.samples.length || queue.length || carrier.decodeQueueSize) {
    while (next < track.samples.length && carrier.decodeQueueSize < 4 && queue.length < 4) {
      const s = track.samples[next++];
      carrier.decode(new EncodedVideoChunk({
        type: s.key ? 'key' : 'delta', timestamp: s.cts * 1e6 / track.timescale, duration: s.duration * 1e6 / track.timescale,
        data: new Uint8Array(buffer, s.offset, s.size),
      }));
    }
    if (next >= track.samples.length && !queue.length) await carrier.flush();
    // Decoder output comes in presentation order; process strictly one at a time.
    while (queue.length) {
      feed();
      while (pending.length >= RECORDS_AHEAD) { await sleep(); feed(); }
      await process(queue.shift());
    }
    feed();
    if (!queue.length && next < track.samples.length) await sleep();
  }
  while (pending.length) { feed(); await sleep(); }
  await hidden.flush();
  clearInterval(report);
  self.postMessage({ type: 'stats', stats: { ...stats } });
  self.postMessage({ type: 'done' });
  carrier.close();
  hidden.close();
}
