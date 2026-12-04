/**
 * High-strength mode, picture (prototype, Bilibili only): the video's picture
 * is a field of data blocks carrying the real video, compressed and encrypted
 * (viewer/strong.js). A worker fetches the logged-in 1080p stream by range,
 * decodes and decrypts it (viewer/strong-worker.js); the restorer here draws
 * the hidden frame for the player's current time on the overlay canvas.
 *
 * Until the intro QR carries it, the description says what the player needs
 * besides the seed: `Vatrix高强度 salt=<32 hex> codec=avc1.xxxxxx fps=30`,
 * optionally with `seed=…`.
 */

const STRONG_MARK = /Vatrix\s*高强度\s+salt\s*[:：=]\s*([0-9a-f]{32})\s+codec\s*[:：=]\s*(avc1\.[0-9a-f]{6})\s+fps\s*[:：=]\s*([0-9]+)/iu;
const STRONG_SEED = /\bseed\s*[:：=]\s*([^\s，,；;]+)/iu;

/** The high-strength parameters in a description, or null for any other video. */
export function strongMeta(text) {
  const match = STRONG_MARK.exec(text ?? '');
  if (!match) return null;
  return {
    salt: match[1].toLowerCase(), codec: match[2].toLowerCase(), fps: Number(match[3]),
    width: 1920, height: 1080, seed: STRONG_SEED.exec(text)?.[1] ?? null,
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
    quality: stream.id,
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
 * Restorer for main.js: `draw(video)` draws the hidden frame due at the
 * video's current time (or the last one, while the next is not decoded yet).
 */
export function createStrongRestorer(gl, { video, meta, seed, locate, workerSource, createFrameBlitter, report }) {
  const blitter = createFrameBlitter(gl);
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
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

  const release = (frame) => { frame.close(); consumed++; };
  const flush = () => {
    if (consumed) worker.postMessage({ type: 'consumed', count: consumed });
    consumed = 0;
  };
  const clearQueue = () => {
    for (const item of queue.splice(0)) release(item.frame);
    flush();
  };

  worker.onmessage = ({ data }) => {
    if (destroyed) {
      data.frame?.close();
      return;
    }
    if (data.type === 'frame') {
      queue.push({ frame: data.frame, index: data.index });
    } else if (data.type === 'stats') {
      stats = data.stats;
      if (problem && stats.carriers > carriersAtProblem) problem = '';
      if (problem) return;
      const bad = stats.rs + stats.auth;
      const note = stats.auth && !stats.records ? ' · 校验全部失败：seed 不对？' : '';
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

  // A seek restarts the worker at the new time; frames it already sent are stale.
  video.addEventListener('seeking', () => {
    clearQueue();
    worker.postMessage({ type: 'seek', time: video.currentTime });
  }, { signal: listeners.signal });

  report('高强度 · 正在获取 1080P 画面…');
  locate(location.href).then(({ quality: id, source }) => {
    if (destroyed) return;
    quality = { 112: '1080P 高码率', 80: '1080P' }[id] ?? `画质 ${id}`;
    worker.postMessage({ type: 'start', source, meta, seed, from: video.currentTime });
  }).catch((error) => { if (!destroyed) report(error.message ?? String(error), true); });

  return {
    geometry: { width: meta.width, height: meta.height },
    draw() {
      if (destroyed) throw new Error('restorer has been destroyed');
      const due = Math.floor(video.currentTime * meta.fps + 1e-3);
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
      worker.postMessage({ type: 'stop' });
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      for (const item of queue.splice(0)) item.frame.close();
      shown?.close();
      blitter.destroy();
    },
  };
}
