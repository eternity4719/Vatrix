// High-strength picture decoder, run as a worker by the test page
// (viewer/strong.html, as a module) and by the userscript (bundled into a
// classic worker by userscript/build.mjs).
//
// It reads the carrier fragment by fragment (a whole file, or byte ranges of
// a DASH stream), decodes it with WebCodecs, reads, corrects and decrypts each
// frame, and decodes the hidden stream just in time: at most FRAMES_OUT
// decoded frames are out with the page, up to RECORDS_AHEAD compressed ones
// wait here. A seek restarts at the fragment holding the new time.
//
// Messages in:  start { source, meta, seed, from, generation } · seek { time, generation } · clock { time } · consumed { count } · stop
//   generation is the page's seek counter, echoed on every frame and packet
//   so the page can drop what was already on its way when it seeked.
//   clock is the page's playhead: picture that fell behind it is dropped
//   undecoded (on to the next keyframe), so a page that draws nothing (a
//   background tab) still gets its sound on time.
//   source is { kind: 'file', url } (a fragmented MP4, read whole), { kind: 'mp4', url } (a plain MP4
//   with its moov up front, read by range: the desktop app's own output) or
//   { kind: 'dash', urls, init: 'a-b', index: 'c-d', referrer }
// Messages out: loaded · frame { frame, index, ahead, generation } · audio { index, data, generation } · stats · done · error
import { boxHeader, parseFragments, parseInit, parseProgressive, parseSidx, scanFragments } from './fmp4.js';
import { HEIGHT, RS_K, RS_N, RecordReader, WIDTH, correctCarrier, decryptCarrier, deriveKey, readCarrier } from './strong.js';

const FRAMES_OUT = 4;
const RECORDS_AHEAD = 90;

let inFlight = 0;
let wake = null;
const sleep = () => new Promise((ok) => { wake = ok; setTimeout(ok, 10); });
const poke = () => { const w = wake; wake = null; w?.(); };

const stats = {
  carriers: 0, corrected: 0, worst: 0, limit: (RS_N - RS_K) / 2, rescued: 0, rs: 0, auth: 0, unmatched: 0, records: 0, audio: 0, skipped: 0, hidden: 0,
  copyMs: 0, readMs: 0, openMs: 0, path: '', format: '', size: '', windowStart: 0, windowCarriers: 0, fps: 0, ahead: 0, fetchMs: 0,
};

let player = null;

self.onmessage = ({ data }) => {
  if (data.type === 'start') {
    player?.stop();
    player = createPlayer(data);
    player.run(data.from ?? 0, data.generation ?? 0);
  } else if (data.type === 'seek') {
    player?.run(data.time, data.generation ?? 0);
  } else if (data.type === 'clock') {
    player?.clock(data.time);
  } else if (data.type === 'consumed') {
    inFlight = Math.max(0, inFlight - data.count);
    player?.feed();
    poke();
  } else if (data.type === 'stop') {
    player?.stop();
    player = null;
  }
};

const fail = (error) => self.postMessage({ type: 'error', message: String(error?.message ?? error) });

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
  for (let i = 0, p = 0; i < y.length; i++, p += 4) y[i] = 16 + 0.1826 * rgba[p] + 0.6142 * rgba[p + 1] + 0.0620 * rgba[p + 2];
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
  const native = frame.displayWidth === WIDTH && frame.displayHeight === HEIGHT;
  if (native && (frame.format === 'I420' || frame.format === 'NV12')) {
    const size = frame.allocationSize();
    if (!copyBuffer || copyBuffer.length < size) copyBuffer = new Uint8Array(size);
    const layout = await frame.copyTo(copyBuffer);
    stats.path = 'copyTo';
    const chroma = frame.format === 'I420'
      ? { u: copyBuffer.subarray(layout[1].offset), uStride: layout[1].stride, v: copyBuffer.subarray(layout[2].offset), vStride: layout[2].stride, chromaStep: 1 }
      : { u: copyBuffer.subarray(layout[1].offset), uStride: layout[1].stride, v: copyBuffer.subarray(layout[1].offset + 1), vStride: layout[1].stride, chromaStep: 2 };
    return { y: copyBuffer.subarray(layout[0].offset), yStride: layout[0].stride, ...chroma };
  }
  stats.path = 'canvas';
  return planesFromCanvas(frame);
}

/** Where the carrier's bytes come from: the track, its fragments with times, and a fetch per fragment. */
async function openSource(source, signal) {
  if (source.kind === 'file') {
    const response = await fetch(source.url, { signal });
    if (!response.ok) throw new Error(`载体下载失败：HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    const track = parseInit(buffer);
    const fragments = scanFragments(buffer).map((f) => ({ ...f, samples: parseFragments(buffer.slice(f.start, f.end), track) }));
    for (const f of fragments) f.time = f.samples[0].dts / track.timescale;
    return { track, fragments, load: async (f) => buffer.slice(f.start, f.end) };
  }
  if (source.kind === 'mp4') {
    // A range may come back shorter than asked (Tauri's asset protocol sends at most
    // 1000 KiB a response, a keyframe group is tens of MB): ask again for the rest.
    const get = async (from, to, signal) => {
      const parts = [];
      let at = from;
      while (at < to) {
        const response = await fetch(source.url, { headers: { Range: `bytes=${at}-${to - 1}` }, signal });
        if (response.status === 416) break; // past the end
        if (!response.ok) throw new Error(`读取视频失败：HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        // Without Range support the whole file comes back.
        if (response.status !== 206) return buffer.slice(from, to);
        if (!buffer.byteLength) break;
        parts.push(new Uint8Array(buffer));
        at += buffer.byteLength;
      }
      if (parts.length === 1) return parts[0].buffer;
      const joined = new Uint8Array(at - from);
      let offset = 0;
      for (const part of parts) {
        joined.set(part, offset);
        offset += part.length;
      }
      return joined.buffer;
    };
    // Top-level boxes, one header at a time to the end: the moov (up front after +faststart,
    // or last), and the moofs of a fragmented file (what a download from Bilibili often is).
    let moov = null;
    const moofs = [];
    let at = 0;
    for (;;) {
      const head = await get(at, at + 16, signal);
      if (head.byteLength < 8) break; // the end of the file
      const { type, size } = boxHeader(head);
      if (size < 8) break; // a box running to the end (size 0), or not MP4 at all
      if (type === 'moov') moov = await get(at, at + size, signal);
      if (type === 'moof') moofs.push(at);
      at += size;
    }
    if (!moov) {
      throw new Error('不是 MP4 封装（FLV、MKV 等），桌面程序直接放不了：先转成 MP4，例如 ffmpeg -i 输入文件 -c copy 输出.mp4');
    }
    const track = parseInit(moov);
    const load = (f, s) => get(f.start, f.end, s);
    // Fragmented: each moof up to the next, its time from the moof's own tfdt.
    const fragments = moofs.length ? [] : parseProgressive(moov, track);
    for (let i = 0; i < moofs.length; i++) {
      const start = moofs[i];
      const end = i + 1 < moofs.length ? moofs[i + 1] : at;
      const head = boxHeader(await get(start, start + 16, signal));
      const samples = parseFragments(await get(start, start + head.size, signal), track);
      if (samples.length) fragments.push({ start, end, time: samples[0].dts / track.timescale });
    }
    if (!fragments.length) throw new Error('视频里没有画面数据');
    return { track, fragments, load };
  }
  // DASH: an init range, a sidx range, then one range per fragment. Mirrors are tried in turn.
  const get = async (range, signal) => {
    let last = null;
    for (const url of source.urls) {
      try {
        const t0 = performance.now();
        // A blob worker sends no Referer of its own; Bilibili's CDN refuses requests without one.
        const response = await fetch(url, { headers: { Range: `bytes=${range}` }, referrer: source.referrer ?? '', signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        stats.fetchMs += performance.now() - t0;
        return buffer;
      } catch (error) {
        if (signal?.aborted) throw error;
        last = error;
      }
    }
    throw new Error(`载体下载失败：${last?.message ?? last}`);
  };
  const track = parseInit(await get(source.init, signal));
  const indexFrom = Number(source.index.split('-')[0]);
  const fragments = parseSidx(await get(source.index, signal), indexFrom);
  return { track, fragments, load: (f, s) => get(`${f.start}-${f.end - 1}`, s) };
}

/**
 * Where the platform's timestamps put frame 0 is not known (reordering
 * delay, edit lists); the frame index is part of the encryption, so the first
 * frame that decrypts at some small offset settles it.
 */
const SHIFTS = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6];

function createPlayer({ source, meta, seed }) {
  // Times from the page are the video's; the hidden stream starts after the intro (meta.intro seconds).
  const intro = meta.intro ?? 0;
  const introFrames = Math.round(intro * meta.fps);
  let session = 0;
  let abort = null;
  let opened = null;
  let carrier = null, hidden = null;
  let pending = [];
  let minIndex = 0;
  let shift = null;
  let generation = 0;
  const keyPromise = deriveKey(seed, Uint8Array.from(meta.salt.match(/../g), (h) => parseInt(h, 16)));
  const report = setInterval(() => {
    const now = performance.now();
    stats.fps = stats.windowCarriers * 1000 / Math.max(1, now - stats.windowStart);
    stats.windowStart = now;
    stats.windowCarriers = 0;
    stats.ahead = pending.length;
    self.postMessage({ type: 'stats', stats: { ...stats } });
  }, 500);

  let playhead = null;
  let toKey = false;
  function feed() {
    // A second behind the playhead nobody will see it: drop, then resume at a keyframe.
    if (playhead !== null) {
      const behind = Math.floor(playhead * meta.fps) - meta.fps;
      while (pending.length && (pending[0].index < behind || (toKey && !pending[0].key))) {
        if (pending[0].index < behind) toKey = true;
        pending.shift();
        stats.dropped = (stats.dropped ?? 0) + 1;
      }
      if (pending.length && pending[0].key) toKey = false;
      minIndex = Math.max(minIndex, behind);
    }
    while (hidden && pending.length && inFlight + hidden.decodeQueueSize < FRAMES_OUT) {
      const record = pending.shift();
      hidden.decode(new EncodedVideoChunk({
        type: record.key ? 'key' : 'delta', timestamp: record.index * 1e6 / meta.fps, duration: 1e6 / meta.fps, data: record.data,
      }));
    }
    stats.ahead = pending.length;
  }

  function resetDecoders(track, queue) {
    for (const decoder of [carrier, hidden]) if (decoder && decoder.state !== 'closed') decoder.close();
    for (const frame of queue.splice(0)) frame.close();
    hidden = new VideoDecoder({
      output: (frame) => {
        const index = Math.round(frame.timestamp * meta.fps / 1e6);
        if (index < minIndex) { frame.close(); poke(); return; } // decoded only as a reference for later frames
        inFlight++;
        stats.hidden++;
        self.postMessage({ type: 'frame', frame, index, ahead: pending.length, generation }, [frame]);
        poke();
      },
      error: (e) => fail(`隐藏视频解码出错：${e.message}`),
    });
    hidden.addEventListener('dequeue', poke);
    hidden.configure({ codec: meta.codec, optimizeForLatency: true });
    carrier = new VideoDecoder({
      output: (frame) => { queue.push(frame); poke(); },
      error: (e) => fail(`载体解码出错：${e.message}`),
    });
    carrier.addEventListener('dequeue', poke);
    carrier.configure({ codec: track.codec, description: track.description });
  }

  async function run(time, seekGeneration) {
    const my = ++session;
    abort?.abort();
    abort = new AbortController();
    const signal = abort.signal;
    // Every await below may come back after a newer run took over; it must
    // then touch nothing shared (pending, stats, the decoders).
    const live = () => my === session;
    generation = seekGeneration;
    pending = [];
    playhead = null;
    toKey = false;
    minIndex = Math.floor((time - intro) * meta.fps);
    const queue = [];
    try {
      opened ??= await openSource(source, signal);
      const key = await keyPromise;
      if (!live()) return;
      const { track, fragments } = opened;
      self.postMessage({ type: 'loaded', carriers: fragments.length, codec: track.codec, width: track.width, height: track.height });
      resetDecoders(track, queue);
      const reader = new RecordReader();
      let needKey = true;
      // Records never come before their own carrier (pipeline::strong::pack_paced), but the
      // keyframe a frame needs is up to a second earlier: start that far back.
      let first = fragments.findLastIndex((f) => f.time <= time - 1 + 1e-6);
      if (first < 0) first = 0;
      // A fragment can start well before that (a long GOP); its frames up to
      // there only need decoding, not reading. A little margin for the
      // platform's timestamp offset (SHIFTS).
      const readFrom = time - 1.25;

      const process = async (frame) => {
        if (frame.timestamp / 1e6 < readFrom) { frame.close(); return; }
        const raw = Math.round(frame.timestamp / 1e6 * meta.fps) - introFrames;
        if (raw < -SHIFTS.length) { frame.close(); return; } // an intro frame
        // Until a frame has decrypted, failures are the intro's last frames, not damage.
        const searching = shift === null;
        stats.format = String(frame.format);
        stats.size = `${frame.displayWidth}×${frame.displayHeight}`;
        const t0 = performance.now();
        let planes;
        try { planes = await planesOf(frame); } finally { frame.close(); }
        if (!live()) return;
        const t1 = performance.now();
        const { coded, confidence } = readCarrier(planes);
        const t2 = performance.now();
        const fixed = correctCarrier(coded, confidence);
        let result = fixed;
        let index = raw + (shift ?? 0);
        if (!fixed.failed) {
          // The known offset first; if that stops working (a frame the platform
          // dropped or doubled), look around it again.
          const candidates = shift === null ? SHIFTS : [shift, ...SHIFTS.filter((s) => s !== 0).map((s) => shift + s)];
          for (const candidate of candidates) {
            index = raw + candidate;
            result = { ...fixed, ...(await decryptCarrier(key, index, fixed.cipher)) };
            if (!result.failed) { shift = candidate; break; }
          }
          if (!live()) return;
        }
        stats.copyMs += t1 - t0;
        stats.readMs += t2 - t1;
        stats.openMs += performance.now() - t2;
        stats.carriers++;
        stats.windowCarriers++;
        if (result.failed && searching && shift === null) {
          // Not damage (yet): a long run of these means a wrong seed, or not our picture at all.
          stats.unmatched++;
          return;
        }
        if (result.failed) {
          stats[result.failed]++;
          reader.lose();
          needKey = true;
          return;
        }
        stats.corrected += result.corrected;
        stats.worst = Math.max(stats.worst, result.worst);
        stats.rescued += result.rescued;
        for (const record of reader.push(index, result.firstRecord, result.payload)) {
          if (record.audio) {
            // Small and independently decodable: straight to the page, which keeps its own few seconds.
            stats.audio++;
            self.postMessage({ type: 'audio', index: record.index, data: record.data, generation }, [record.data.buffer]);
            continue;
          }
          stats.records++;
          if (needKey && !record.key) { stats.skipped++; continue; }
          needKey = false;
          pending.push(record);
        }
      };

      let nextLoad = opened.load(fragments[first], signal);
      for (let f = first; f < fragments.length; f++) {
        const buffer = await nextLoad;
        if (!live()) return;
        if (f + 1 < fragments.length) nextLoad = opened.load(fragments[f + 1], signal);
        const samples = fragments[f].samples ?? parseFragments(buffer, track);
        for (let s = 0; s < samples.length || queue.length || carrier.decodeQueueSize;) {
          while (s < samples.length && carrier.decodeQueueSize < 4 && queue.length < 4) {
            const sample = samples[s++];
            carrier.decode(new EncodedVideoChunk({
              type: sample.key ? 'key' : 'delta', timestamp: sample.cts * 1e6 / track.timescale,
              duration: sample.duration * 1e6 / track.timescale, data: new Uint8Array(buffer, sample.offset, sample.size),
            }));
          }
          while (queue.length) {
            feed();
            while (pending.length >= RECORDS_AHEAD) {
              await sleep();
              if (!live()) return;
              feed();
            }
            await process(queue.shift());
            if (!live()) return;
          }
          feed();
          if (s >= samples.length) break; // the rest of this fragment's frames come out with the next one
          if (!queue.length) await sleep();
          if (!live()) return;
        }
      }
      // The decoder holds the last frames back for reordering until flushed.
      await carrier.flush();
      while (queue.length) {
        await process(queue.shift());
        if (!live()) return;
      }
      while (pending.length) {
        feed();
        await sleep();
        if (!live()) return;
      }
      await hidden.flush();
      if (live()) self.postMessage({ type: 'done' });
    } catch (error) {
      if (live() && !signal.aborted) fail(error);
    } finally {
      // A run cut short by a seek or stop still holds decoded carrier frames.
      for (const frame of queue.splice(0)) frame.close();
    }
  }

  return {
    run,
    feed,
    clock(time) {
      playhead = time - intro;
      feed();
      poke();
    },
    stop() {
      session++;
      abort?.abort();
      clearInterval(report);
      for (const decoder of [carrier, hidden]) if (decoder && decoder.state !== 'closed') decoder.close();
    },
  };
}
