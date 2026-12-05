/**
 * High-strength mode, picture (prototype, Bilibili only): the video's picture
 * is a field of data blocks carrying the real video, compressed and encrypted
 * (viewer/strong.js). A worker fetches the logged-in 1080p stream by range,
 * decodes and decrypts it (viewer/strong-worker.js); the restorer here draws
 * the hidden frame for the player's current time on the overlay canvas.
 *
 * What the player needs besides the seed comes from the version-2 intro QR
 * (strongFromHeader), or, for the prototype uploads made before it, from a
 * description line `Vatrix高强度 salt=<32 hex> codec=avc1.xxxxxx fps=30`
 * with optional `audio=opus` (the sound travels in the stream; the upload's
 * own track is silence) and `seed=…`.
 */

const STRONG_MARK = /Vatrix\s*高强度\s+salt\s*[:：=]\s*([0-9a-f]{32})\s+codec\s*[:：=]\s*(avc1\.[0-9a-f]{6})\s+fps\s*[:：=]\s*([0-9]+)/iu;
/** A seed is one word: it ends at white space or punctuation that cannot be part of it (`seed：123（…）`). */
const STRONG_SEED = /\bseed\s*[:：=]\s*([^\s，,；;。（）()【】「」]+)/iu;
const STRONG_AUDIO = /\baudio\s*[:：=]\s*opus\b/iu;
/** The upload's own track is the spectrum-mirrored sound (the sound was not put in the stream). */
const STRONG_MIRROR = /\baudio\s*[:：=]\s*mirror\b/iu;
/** Opus packets in the stream: 20 ms, 48 kHz stereo (viewer/strong.js AUDIO_PACKET_MS). */
const PACKET_SECONDS = 0.02;

/** Carrier frame size; the hidden video is letterboxed into it. */
const STRONG_SIZE = { width: 1920, height: 1080 };

/**
 * The high-strength parameters in a line of text (a video description, or one
 * pasted into the desktop app), for a video whose intro is gone; or null.
 */
export function strongMeta(text) {
  const match = STRONG_MARK.exec(text ?? '');
  if (!match) return null;
  return {
    ...STRONG_SIZE, intro: 0,
    salt: match[1].toLowerCase(), codec: match[2].toLowerCase(), fps: Number(match[3]),
    seed: STRONG_SEED.exec(text)?.[1] ?? null, audio: STRONG_AUDIO.test(text), audioMirror: STRONG_MIRROR.test(text),
  };
}

/**
 * The line `strongMeta` reads: everything a player needs but the seed, which
 * goes in only when given (it is then public, like a seed in the intro).
 */
export function strongLine({ salt, codec, fps, audio, audioMirror, seed = null }) {
  const sound = audio ? ' audio=opus' : audioMirror ? ' audio=mirror' : '';
  return `Vatrix高强度 salt=${salt} codec=${codec} fps=${fps}${sound}${seed ? ` seed=${seed}` : ''}`;
}

/** The parameters from a version-2 intro QR (parseStrongHeader's `strong`): the carrier follows its one second. */
export function strongFromHeader(strong) {
  return { ...STRONG_SIZE, intro: 1, ...strong };
}

/**
 * Plays the hidden sound: Opus packets from the worker, decoded with
 * WebCodecs, each scheduled on an AudioContext at the time the video's clock
 * says. Follows pause, seek, speed, volume and mute of the video; re-anchors
 * when the two clocks drift apart. Packet times are the hidden stream's,
 * which starts `intro` seconds into the video.
 */
function createStrongAudio(video, intro, signal, report) {
  const now = () => video.currentTime - intro;
  const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  const gain = context.createGain();
  gain.connect(context.destination);
  const decoded = new Map(); // packet index → AudioBuffer
  const playing = new Map(); // packet index → its source node
  let anchor = null; // context time at which the video's time 0 would play, at the current rate
  let warned = false;

  const decoder = new AudioDecoder({
    output: (data) => {
      const index = Math.round(data.timestamp / 1e6 / PACKET_SECONDS);
      const buffer = context.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
      for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const plane = new Float32Array(data.numberOfFrames);
        data.copyTo(plane, { planeIndex: channel, format: 'f32-planar' });
        buffer.copyToChannel(plane, channel);
      }
      data.close();
      decoded.set(index, buffer);
      schedule(index);
    },
    error: (e) => report(`高强度声音解码出错：${e.message}`, true),
  });
  const configure = () => decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
  configure();

  const volume = () => { gain.gain.value = video.muted ? 0 : video.volume; };
  function schedule(index) {
    if (anchor === null || playing.has(index)) return;
    const buffer = decoded.get(index);
    const rate = video.playbackRate;
    const when = anchor + index * PACKET_SECONDS / rate;
    const late = context.currentTime - when;
    if (late * rate >= buffer.duration) return; // already past
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = rate;
    node.connect(gain);
    node.start(Math.max(when, context.currentTime), Math.max(0, late * rate));
    node.onended = () => { playing.delete(index); decoded.delete(index); };
    playing.set(index, node);
  }
  function silence() {
    for (const node of playing.values()) {
      node.onended = null;
      node.stop();
    }
    playing.clear();
    anchor = null;
  }
  function anchorNow() {
    silence();
    if (video.paused || video.seeking || video.readyState < 3) return;
    void context.resume().then(() => {
      if (context.state !== 'running' && !warned) {
        warned = true;
        report('高强度：浏览器还没允许出声，点一下页面就有声音了。', true);
      }
    });
    // No head start: the packet playing right now starts part-way in (schedule
    // offsets into it), so the heard position equals the video's at any rate
    // and the drift check below measures drift alone.
    anchor = context.currentTime - now() / video.playbackRate;
    for (const index of [...decoded.keys()].sort((a, b) => a - b)) schedule(index);
  }
  const on = (name, handler) => video.addEventListener(name, handler, { signal });
  for (const name of ['playing', 'ratechange']) on(name, anchorNow);
  for (const name of ['pause', 'waiting']) on(name, silence);
  on('volumechange', volume);
  document.addEventListener('pointerdown', () => { void context.resume().then(() => { if (anchor === null) anchorNow(); }); }, { signal });
  // The two clocks drift; a tenth of a second is audible against lips, so re-anchor before that.
  const drift = setInterval(() => {
    for (const index of decoded.keys()) if (index * PACKET_SECONDS < now() - 2) decoded.delete(index);
    if (anchor === null) {
      if (!video.paused && !video.seeking && video.readyState >= 3) anchorNow();
      return;
    }
    const heard = (context.currentTime - anchor) * video.playbackRate;
    if (Math.abs(heard - now()) > 0.06) anchorNow();
  }, 500);
  volume();

  return {
    push(index, data) {
      if (index * PACKET_SECONDS < now() - 0.5) return; // behind the playhead (after a seek)
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: index * PACKET_SECONDS * 1e6, duration: PACKET_SECONDS * 1e6, data }));
    },
    /** A seek: everything buffered belongs to the old position. */
    clear() {
      silence();
      decoded.clear();
      decoder.reset();
      configure();
    },
    destroy() {
      clearInterval(drift);
      silence();
      if (decoder.state !== 'closed') decoder.close();
      void context.close();
    },
  };
}

/**
 * The 1080p AVC stream of the current Bilibili page, with the viewer's own
 * login: byte ranges of its init segment and index, and every mirror URL.
 */
export async function locateStrongStream(href) {
  const url = new URL(href);
  const bvid = /\/video\/(BV[0-9A-Za-z]{10})/.exec(url.pathname)?.[1];
  if (!bvid) throw new Error('不是 B 站视频页');
  const part = Math.max(1, Number(url.searchParams.get('p')) || 1);
  const json = async (address) => {
    const response = await fetch(address, { credentials: 'include' });
    const body = await response.json();
    if (body.code !== 0) throw new Error(`B 站接口返回 ${body.code}：${body.message}`);
    return body.data;
  };
  const view = await json(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  const cid = view.pages?.[part - 1]?.cid ?? view.cid;
  const play = await json(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=4048&fourk=1&qn=112`);
  // AVC only (the carrier was decoded and measured as such); the best 1080p tier this viewer gets.
  const stream = (play.dash?.video ?? [])
    .filter((v) => v.codecid === 7 && v.width === 1920 && v.height === 1080)
    .sort((a, b) => b.id - a.id)[0];
  if (!stream) throw new Error('拿不到 1080P 画质：高强度加密的画面要登录 B 站才能看');
  const base = stream.segment_base ?? {};
  return {
    label: { 112: '1080P 高码率', 80: '1080P' }[stream.id] ?? `画质 ${stream.id}`,
    source: {
      kind: 'dash',
      urls: [stream.baseUrl ?? stream.base_url, ...(stream.backupUrl ?? stream.backup_url ?? [])].filter(Boolean),
      init: base.initialization ?? stream.SegmentBase?.Initialization,
      index: base.index_range ?? stream.SegmentBase?.indexRange,
      // The worker's requests need the page as referrer, like the player's own.
      referrer: `${url.origin}/`,
    },
  };
}

/**
 * Restorer for main.js and the desktop player: `draw(video)` draws the hidden
 * frame due at the video's current time (or the last one, while the next is
 * not decoded yet). `locate(href)` resolves to { label, source } for the
 * worker; the worker comes from `workerSource` (the userscript's bundled
 * text) or `createWorker()` (the desktop app's module worker).
 */
export function createStrongRestorer(gl, { video, meta, seed, locate, workerSource = null, createWorker = null, createFrameBlitter, report }) {
  const blitter = createFrameBlitter(gl);
  const workerUrl = workerSource ? URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' })) : null;
  const worker = workerUrl ? new Worker(workerUrl) : createWorker();
  const queue = [];
  let shown = null;
  let consumed = 0;
  let destroyed = false;
  let stats = null;
  let quality = '';
  // Shown until frames come through again; the stats line must not paint over it.
  let problem = '';
  let carriersAtProblem = 0;
  const listeners = new AbortController();
  const intro = meta.intro ?? 0;
  /** The hidden frame due at the playhead; negative during the intro. */
  const dueFrame = () => Math.floor((video.currentTime - intro) * meta.fps + 1e-3);
  const sound = meta.audio ? createStrongAudio(video, intro, listeners.signal, report) : null;

  const release = (frame) => { frame.close(); consumed++; };
  const flush = () => {
    if (consumed) worker.postMessage({ type: 'consumed', count: consumed });
    consumed = 0;
  };
  const clearQueue = () => {
    for (const item of queue.splice(0)) release(item.frame);
    flush();
  };
  // Counts seeks; the worker echoes it, so frames and packets that were already
  // on their way when the user seeked are recognised and let go.
  let generation = 0;

  worker.onmessage = ({ data }) => {
    if (destroyed) {
      data.frame?.close();
      return;
    }
    if ((data.type === 'frame' || data.type === 'audio') && data.generation !== generation) {
      if (data.frame) {
        release(data.frame); // still counted by the worker
        flush();
      }
      return;
    }
    if (data.type === 'frame') {
      queue.push({ frame: data.frame, index: data.index });
    } else if (data.type === 'audio') {
      sound?.push(data.index, data.data);
    } else if (data.type === 'stats') {
      stats = data.stats;
      if (problem && stats.carriers > carriersAtProblem) problem = '';
      if (problem) return;
      const bad = stats.rs + stats.auth;
      // Two seconds of frames that decrypt under no offset: the seed is wrong (or the picture is not ours).
      const note = !stats.records && stats.unmatched > 2 * meta.fps ? ' · 一帧都解不开：seed 不对？' : '';
      report(`高强度 · ${quality} · 解码 ${stats.fps.toFixed(0)} 帧/秒 · 缓冲 ${(stats.ahead / meta.fps).toFixed(1)} 秒 · 坏帧 ${bad}${note}`,
        Boolean(note));
    } else if (data.type === 'error') {
      showProblem(`高强度解码出错：${data.message}`);
    }
  };
  worker.onerror = (event) => showProblem(`高强度解码线程出错：${event.message ?? event}`);
  function showProblem(text) {
    problem = text;
    carriersAtProblem = stats?.carriers ?? 0;
    report(text, true);
  }

  // The playhead, also while nothing is drawn (a background tab fires no frame
  // callbacks but keeps firing timeupdate): late frames are dropped here, and
  // the worker skips picture that fell behind so the sound keeps coming.
  video.addEventListener('timeupdate', () => {
    const due = dueFrame();
    while (queue.length > 1 && queue[1].index <= due) release(queue.shift().frame);
    flush();
    worker.postMessage({ type: 'clock', time: video.currentTime });
  }, { signal: listeners.signal });
  // A seek restarts the worker at the new time; frames it already sent are stale.
  video.addEventListener('seeking', () => {
    generation++;
    clearQueue();
    sound?.clear();
    worker.postMessage({ type: 'seek', time: video.currentTime, generation });
  }, { signal: listeners.signal });

  report('高强度 · 正在获取画面…');
  locate(location.href).then(({ label, source }) => {
    if (destroyed) return;
    quality = label;
    worker.postMessage({ type: 'start', source, meta, seed, from: video.currentTime, generation });
  }).catch((error) => { if (!destroyed) report(error.message ?? String(error), true); });

  return {
    geometry: { width: meta.width, height: meta.height },
    draw() {
      if (destroyed) throw new Error('restorer has been destroyed');
      const due = dueFrame();
      // Everything before the due frame is late; keep the newest of those to show.
      let next = null;
      while (queue.length && queue[0].index <= due) {
        if (next) release(next.frame);
        next = queue.shift();
      }
      if (next) {
        if (shown) release(shown);
        shown = next.frame;
        blitter.draw(shown);
      } else {
        blitter.draw(null);
      }
      flush();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listeners.abort();
      sound?.destroy();
      worker.postMessage({ type: 'stop' });
      worker.terminate();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      for (const item of queue.splice(0)) item.frame.close();
      shown?.close();
      blitter.destroy();
    },
  };
}
