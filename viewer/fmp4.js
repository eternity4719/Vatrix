// Minimal MP4 demuxer for one H.264 video track: enough for Bilibili's DASH
// .m4s (init segment, sidx index, then moof+mdat fragments), ffmpeg's
// frag_keyframe output, and a plain MP4 with its moov up front (the desktop
// app's own output, played from disk). Byte offsets are absolute in the file,
// so fragments can be fetched by range one at a time.

function boxes(view, start, end, shift = 0) {
  const out = [];
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    const type = String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5), view.getUint8(at + 6), view.getUint8(at + 7));
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) break;
    out.push({ type, start: at, body: at + header, end: at + size, fileStart: at + shift });
    at += size;
  }
  return out;
}

const child = (view, box, type) => boxes(view, box.body, box.end).find((b) => b.type === type);
const path = (view, box, ...types) => types.reduce((b, t) => (b ? child(view, b, t) : undefined), box);
const fourcc = (view, at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

function videoTrak(view, buffer) {
  const moov = boxes(view, 0, buffer.byteLength).find((b) => b.type === 'moov');
  if (!moov) throw new Error('没有 moov，不是 MP4');
  const trak = boxes(view, moov.body, moov.end).filter((b) => b.type === 'trak')
    .find((t) => { const hdlr = path(view, t, 'mdia', 'hdlr'); return hdlr && fourcc(view, hdlr.body + 8) === 'vide'; });
  if (!trak) throw new Error('没有视频轨');
  return { moov, trak };
}

/** The video track from an init segment (or a whole file): codec, avcC, timescale, sample defaults. */
export function parseInit(buffer) {
  const view = new DataView(buffer);
  const { moov, trak } = videoTrak(view, buffer);
  const mdhd = path(view, trak, 'mdia', 'mdhd');
  const timescale = view.getUint32(mdhd.body + (view.getUint8(mdhd.body) === 1 ? 20 : 12));
  const tkhd = path(view, trak, 'tkhd');
  const trackId = view.getUint32(tkhd.body + (view.getUint8(tkhd.body) === 1 ? 20 : 12));
  const stsd = path(view, trak, 'mdia', 'minf', 'stbl', 'stsd');
  const entry = boxes(view, stsd.body + 8, stsd.end)[0];
  if (!entry || !['avc1', 'avc3'].includes(entry.type)) throw new Error(`视频编码不是 H.264（${entry?.type}）`);
  const avcC = boxes(view, entry.body + 78, entry.end).find((b) => b.type === 'avcC');
  const description = new Uint8Array(buffer.slice(avcC.body, avcC.end));
  const defaults = { duration: 0, size: 0, flags: 0 };
  const mvex = child(view, moov, 'mvex');
  for (const b of mvex ? boxes(view, mvex.body, mvex.end).filter((x) => x.type === 'trex') : []) {
    if (view.getUint32(b.body + 4) !== trackId) continue;
    defaults.duration = view.getUint32(b.body + 12);
    defaults.size = view.getUint32(b.body + 16);
    defaults.flags = view.getUint32(b.body + 20);
  }
  return {
    codec: `avc1.${[1, 2, 3].map((i) => description[i].toString(16).padStart(2, '0')).join('')}`,
    description, timescale, trackId, defaults,
    width: view.getUint16(entry.body + 24), height: view.getUint16(entry.body + 26),
  };
}

/**
 * Fragments listed by a sidx box. `buffer` holds the box, `fileOffset` is where
 * it starts in the file. Returns [{ start, end, time, duration }] with byte
 * ranges (end exclusive) and times in seconds from the stream's first sample.
 */
export function parseSidx(buffer, fileOffset) {
  const view = new DataView(buffer);
  const sidx = boxes(view, 0, buffer.byteLength).find((b) => b.type === 'sidx');
  if (!sidx) throw new Error('没有 sidx 索引');
  const version = view.getUint8(sidx.body);
  const timescale = view.getUint32(sidx.body + 8);
  let at = sidx.body + 12;
  const firstOffset = version === 0 ? view.getUint32(at + 4) : Number(view.getBigUint64(at + 8));
  at += version === 0 ? 8 : 16;
  const count = view.getUint16(at + 2);
  at += 4;
  let start = fileOffset + sidx.end - sidx.start + firstOffset;
  let time = 0;
  const fragments = [];
  for (let i = 0; i < count; i++, at += 12) {
    const size = view.getUint32(at) & 0x7fffffff;
    const duration = view.getUint32(at + 4) / timescale;
    fragments.push({ start, end: start + size, time, duration });
    start += size;
    time += duration;
  }
  return fragments;
}

/**
 * Samples of the track in a buffer holding one or more moof+mdat pairs that
 * start at `fileOffset` in the file. Sample offsets are into this buffer.
 */
export function parseFragments(buffer, track) {
  const view = new DataView(buffer);
  const samples = [];
  for (const moof of boxes(view, 0, buffer.byteLength).filter((b) => b.type === 'moof')) {
    for (const traf of boxes(view, moof.body, moof.end).filter((b) => b.type === 'traf')) {
      const tfhd = child(view, traf, 'tfhd');
      const tfFlags = view.getUint32(tfhd.body) & 0xffffff;
      if (view.getUint32(tfhd.body + 4) !== track.trackId) continue;
      let at = tfhd.body + 8;
      // An explicit base offset is absolute in the file; fragments here are parsed on their own, so use the moof.
      if (tfFlags & 0x1) at += 8;
      if (tfFlags & 0x2) at += 4;
      const duration0 = tfFlags & 0x8 ? view.getUint32((at += 4) - 4) : track.defaults.duration;
      const size0 = tfFlags & 0x10 ? view.getUint32((at += 4) - 4) : track.defaults.size;
      const flags0 = tfFlags & 0x20 ? view.getUint32((at += 4) - 4) : track.defaults.flags;
      const tfdt = child(view, traf, 'tfdt');
      let dts = tfdt ? (view.getUint8(tfdt.body) === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4)) : 0;
      for (const trun of boxes(view, traf.body, traf.end).filter((b) => b.type === 'trun')) {
        const version = view.getUint8(trun.body);
        const flags = view.getUint32(trun.body) & 0xffffff;
        const count = view.getUint32(trun.body + 4);
        let p = trun.body + 8;
        let offset = moof.start;
        if (flags & 0x1) { offset = moof.start + view.getInt32(p); p += 4; }
        let first = null;
        if (flags & 0x4) { first = view.getUint32(p); p += 4; }
        for (let i = 0; i < count; i++) {
          const duration = flags & 0x100 ? view.getUint32((p += 4) - 4) : duration0;
          const size = flags & 0x200 ? view.getUint32((p += 4) - 4) : size0;
          let sampleFlags = flags & 0x400 ? view.getUint32((p += 4) - 4) : flags0;
          if (i === 0 && first !== null) sampleFlags = first;
          let cto = 0;
          if (flags & 0x800) { cto = version === 1 ? view.getInt32(p) : view.getUint32(p); p += 4; }
          samples.push({ offset, size, dts, cts: dts + cto, duration, key: ((sampleFlags >> 16) & 1) === 0 });
          offset += size;
          dts += duration;
        }
      }
    }
  }
  return samples;
}

/** A box's type and size from its first 16 bytes (size 0 = up to the end of the file). */
export function boxHeader(buffer) {
  const view = new DataView(buffer);
  const type = fourcc(view, 4);
  const size = view.getUint32(0);
  return { type, size: size === 1 ? Number(view.getBigUint64(8)) : size };
}

/**
 * The video samples of a plain (non-fragmented) MP4, from its moov box alone,
 * grouped by keyframe: [{ start, end, time, samples }] like the fragments of a
 * fragmented file, sample offsets relative to `start`. Times are presentation
 * times: the edit list's start (B-frame delay) is taken off, as a player does.
 */
export function parseProgressive(moovBuffer, track) {
  const view = new DataView(moovBuffer);
  const { trak } = videoTrak(view, moovBuffer);
  const stbl = path(view, trak, 'mdia', 'minf', 'stbl');
  const box = (type) => child(view, stbl, type);

  const stsz = box('stsz');
  const fixedSize = view.getUint32(stsz.body + 4);
  const count = view.getUint32(stsz.body + 8);
  const sizeOf = (i) => fixedSize || view.getUint32(stsz.body + 12 + 4 * i);

  const co64 = box('co64');
  const stco = co64 ?? box('stco');
  const chunks = view.getUint32(stco.body + 4);
  const chunkOffset = (c) => (co64 ? Number(view.getBigUint64(stco.body + 8 + 8 * c)) : view.getUint32(stco.body + 8 + 4 * c));

  // Samples per chunk, run-length coded by first chunk (1-based).
  const stsc = box('stsc');
  const runs = [];
  for (let i = 0, n = view.getUint32(stsc.body + 4); i < n; i++) {
    runs.push({ first: view.getUint32(stsc.body + 8 + 12 * i) - 1, perChunk: view.getUint32(stsc.body + 12 + 12 * i) });
  }

  const durations = [];
  const stts = box('stts');
  for (let i = 0, n = view.getUint32(stts.body + 4); i < n; i++) {
    const repeat = view.getUint32(stts.body + 8 + 8 * i);
    const delta = view.getUint32(stts.body + 12 + 8 * i);
    for (let k = 0; k < repeat; k++) durations.push(delta);
  }
  const offsets = new Int32Array(count);
  const ctts = box('ctts');
  if (ctts) {
    const signed = view.getUint8(ctts.body) === 1;
    for (let i = 0, s = 0, n = view.getUint32(ctts.body + 4); i < n; i++) {
      const repeat = view.getUint32(ctts.body + 8 + 8 * i);
      const value = signed ? view.getInt32(ctts.body + 12 + 8 * i) : view.getUint32(ctts.body + 12 + 8 * i);
      for (let k = 0; k < repeat && s < count; k++) offsets[s++] = value;
    }
  }
  const stss = box('stss');
  const keys = stss ? new Set() : null;
  if (stss) for (let i = 0, n = view.getUint32(stss.body + 4); i < n; i++) keys.add(view.getUint32(stss.body + 8 + 4 * i) - 1);

  // The first edit that is not empty says which media time plays at 0.
  let shift = 0;
  const elst = path(view, trak, 'edts', 'elst');
  if (elst) {
    const wide = view.getUint8(elst.body) === 1;
    for (let i = 0, n = view.getUint32(elst.body + 4); i < n; i++) {
      const at = elst.body + 8 + i * (wide ? 20 : 12) + (wide ? 8 : 4);
      const mediaTime = wide ? Number(view.getBigInt64(at)) : view.getInt32(at);
      if (mediaTime >= 0) { shift = mediaTime; break; }
    }
  }

  const samples = [];
  let sample = 0, dts = 0;
  for (let c = 0, run = 0; c < chunks && sample < count; c++) {
    while (run + 1 < runs.length && runs[run + 1].first <= c) run++;
    let offset = chunkOffset(c);
    for (let k = 0; k < runs[run].perChunk && sample < count; k++, sample++) {
      const size = sizeOf(sample);
      const duration = durations[sample] ?? durations[durations.length - 1] ?? 0;
      samples.push({ offset, size, dts: dts - shift, cts: dts + offsets[sample] - shift, duration, key: keys ? keys.has(sample) : true });
      offset += size;
      dts += duration;
    }
  }

  const fragments = [];
  for (const s of samples) {
    if (s.key || !fragments.length) fragments.push({ start: s.offset, end: s.offset + s.size, time: s.dts / track.timescale, samples: [] });
    const f = fragments[fragments.length - 1];
    f.start = Math.min(f.start, s.offset);
    f.end = Math.max(f.end, s.offset + s.size);
    f.samples.push(s);
  }
  for (const f of fragments) {
    f.samples = f.samples.map((s) => ({ ...s, offset: s.offset - f.start }));
  }
  return fragments;
}

/** Fragment byte ranges of a whole file without sidx: each moof up to the next one. */
export function scanFragments(buffer) {
  const view = new DataView(buffer);
  const top = boxes(view, 0, buffer.byteLength);
  const moofs = top.filter((b) => b.type === 'moof');
  return moofs.map((moof, i) => ({ start: moof.start, end: i + 1 < moofs.length ? moofs[i + 1].start : buffer.byteLength }));
}
