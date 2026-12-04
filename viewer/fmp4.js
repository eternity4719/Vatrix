// Minimal fragmented-MP4 demuxer for one H.264 video track: enough for
// Bilibili's DASH .m4s and ffmpeg's frag_keyframe output. Returns the codec
// string, the avcC record (WebCodecs `description`) and every sample's place
// in the file, decode order.

function boxes(view, start, end) {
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
    out.push({ type, start: at, body: at + header, end: at + size });
    at += size;
  }
  return out;
}

const child = (view, box, type) => boxes(view, box.body, box.end).find((b) => b.type === type);
const path = (view, box, ...types) => types.reduce((b, t) => (b ? child(view, b, t) : undefined), box);

export function demuxFmp4(buffer) {
  const view = new DataView(buffer);
  const top = boxes(view, 0, buffer.byteLength);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('没有 moov，不是 MP4');
  const trak = boxes(view, moov.body, moov.end).filter((b) => b.type === 'trak')
    .find((t) => {
      const hdlr = path(view, t, 'mdia', 'hdlr');
      return hdlr && String.fromCharCode(...new Uint8Array(buffer, hdlr.body + 8, 4)) === 'vide';
    });
  if (!trak) throw new Error('没有视频轨');
  const mdhd = path(view, trak, 'mdia', 'mdhd');
  const timescale = view.getUint8(mdhd.body) === 1 ? view.getUint32(mdhd.body + 20) : view.getUint32(mdhd.body + 12);
  const trackId = view.getUint32(path(view, trak, 'tkhd').body + (view.getUint8(path(view, trak, 'tkhd').body) === 1 ? 20 : 12));
  const stsd = path(view, trak, 'mdia', 'minf', 'stbl', 'stsd');
  const entry = boxes(view, stsd.body + 8, stsd.end)[0];
  if (!entry || !['avc1', 'avc3'].includes(entry.type)) throw new Error(`视频编码不是 H.264（${entry?.type}）`);
  const width = view.getUint16(entry.body + 24);
  const height = view.getUint16(entry.body + 26);
  const avcC = boxes(view, entry.body + 78, entry.end).find((b) => b.type === 'avcC');
  const description = new Uint8Array(buffer.slice(avcC.body, avcC.end));
  const codec = `avc1.${[1, 2, 3].map((i) => description[i].toString(16).padStart(2, '0')).join('')}`;

  const defaults = { duration: 0, size: 0, flags: 0 };
  const trex = moov && path(view, moov, 'mvex');
  for (const b of trex ? boxes(view, trex.body, trex.end).filter((x) => x.type === 'trex') : []) {
    if (view.getUint32(b.body + 4) !== trackId) continue;
    defaults.duration = view.getUint32(b.body + 12);
    defaults.size = view.getUint32(b.body + 16);
    defaults.flags = view.getUint32(b.body + 20);
  }

  const samples = [];
  for (const moof of top.filter((b) => b.type === 'moof')) {
    for (const traf of boxes(view, moof.body, moof.end).filter((b) => b.type === 'traf')) {
      const tfhd = child(view, traf, 'tfhd');
      const tfFlags = view.getUint32(tfhd.body) & 0xffffff;
      if (view.getUint32(tfhd.body + 4) !== trackId) continue;
      let at = tfhd.body + 8;
      let base = moof.start;
      if (tfFlags & 0x1) { base = Number(view.getBigUint64(at)); at += 8; }
      if (tfFlags & 0x2) at += 4;
      const duration0 = tfFlags & 0x8 ? view.getUint32((at += 4) - 4) : defaults.duration;
      const size0 = tfFlags & 0x10 ? view.getUint32((at += 4) - 4) : defaults.size;
      const flags0 = tfFlags & 0x20 ? view.getUint32((at += 4) - 4) : defaults.flags;
      const tfdt = child(view, traf, 'tfdt');
      let dts = tfdt ? (view.getUint8(tfdt.body) === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4)) : 0;
      for (const trun of boxes(view, traf.body, traf.end).filter((b) => b.type === 'trun')) {
        const version = view.getUint8(trun.body);
        const flags = view.getUint32(trun.body) & 0xffffff;
        const count = view.getUint32(trun.body + 4);
        let p = trun.body + 8;
        let offset = base;
        if (flags & 0x1) { offset = base + view.getInt32(p); p += 4; }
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
  if (!samples.length) throw new Error('没有找到视频帧（不是分片 MP4？）');
  return { codec, description, timescale, width, height, samples };
}
