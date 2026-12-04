// High-strength mode, picture half (prototype): the source video, compressed
// and encrypted, carried as a 1080p picture of data blocks. Shared by the
// experiment encoder (Node) and the browser player; no DOM, no Node APIs.
//
// Carrier frame: 1920×1080 4:2:0, 8-pixel blocks, 240×135 of them. Row 0 is a
// reference row (every level combination, for calibrating what the platform's
// transcode did to the levels); rows 1–134 carry data, 4 bits a block: luma
// at 4 levels (2 bits, Gray-coded) and each chroma plane at 2 levels.
// Measured on Bilibili's logged-in 1080p tier, 2026-12-04, see
// scripts/experiment/video_modem_compare.sh.
//
// Per carrier frame: header + payload → AES-256-GCM (key from the seed via
// PBKDF2, nonce from the frame index) → Reed–Solomon (255,191), 63 codewords
// interleaved across the frame, so one damaged area spreads over many of them.
// Payload is a slice of one continuous stream of records, in time order: one
// per hidden video frame and one per audio packet,
// [u32 length][u8 flags: 1 = keyframe, 2 = audio, 4 = filler][u32 index][data]:
// an H.264 access unit (Annex B) indexed by frame, or a 20 ms Opus packet
// (48 kHz stereo) indexed by packet.

export const WIDTH = 1920;
export const HEIGHT = 1080;
export const BLOCK = 8;
export const COLUMNS = WIDTH / BLOCK;
export const ROWS = HEIGHT / BLOCK;
export const DATA_BLOCKS = COLUMNS * (ROWS - 1);
export const CODED_CAPACITY = DATA_BLOCKS / 2;
export const RS_N = 255;
// 64 parity bytes, up to 32 byte errors per codeword: Bilibili's logged-in
// 1080p tier settles at 6–8 % byte errors a frame after the first second
// (2026-12-04), past what 32 parity bytes (6.3 %) can fix.
export const RS_K = 191;
export const CODEWORDS = Math.floor(CODED_CAPACITY / RS_N);
export const CIPHER_BYTES = CODEWORDS * RS_K;
const TAG = 16;
export const PLAIN_BYTES = CIPHER_BYTES - TAG;
const HEADER = 8;
export const PAYLOAD_BYTES = PLAIN_BYTES - HEADER;
export const NO_RECORD = 0xffffffff;
/** Audio packets: 20 ms of 48 kHz Opus each. */
export const AUDIO_PACKET_MS = 20;
const RECORD_HEADER = 9;
/** Record flag of filler (pipeline::strong::pack_paced): skipped. */
const FILLER = 4;
const PBKDF2_ITERATIONS = 200_000;

const LUMA = [16, 89, 162, 235];
const CHROMA = [48, 208];
/** Gray code: neighbouring luma levels differ in one bit. */
const LEVEL_OF_BITS = [0, 1, 3, 2];
const BITS_OF_LEVEL = [0, 1, 3, 2];

// ---------------------------------------------------------------- GF(256), RS

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const div = (a, b) => (a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0);
const NSYM = RS_N - RS_K;

/** Generator with roots α^0..α^(NSYM-1), highest degree first. */
const GENERATOR = (() => {
  let g = [1];
  for (let i = 0; i < NSYM; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= mul(g[j], EXP[i]);
    }
    g = next;
  }
  return Uint8Array.from(g);
})();

/** Systematic RS(255,RS_K): RS_K data bytes in, 255 out (data first). */
export function rsEncode(data) {
  const out = new Uint8Array(RS_N);
  out.set(data);
  for (let i = 0; i < RS_K; i++) {
    const coef = out[i];
    if (!coef) continue;
    const l = LOG[coef];
    for (let j = 1; j < GENERATOR.length; j++) {
      if (GENERATOR[j]) out[i + j] ^= EXP[l + LOG[GENERATOR[j]]];
    }
  }
  out.set(data);
  return out;
}

/**
 * Corrects a codeword in place: e unknown byte errors plus the bytes at
 * `erasures` (array indices of bytes known to be doubtful, right or wrong),
 * as long as 2e + erasures ≤ NSYM. Returns the number of bytes changed, or -1
 * when the codeword is beyond repair (the word may then be partly changed).
 */
export function rsDecode(word, erasures = []) {
  const syndromes = new Uint8Array(NSYM);
  let clean = true;
  for (let j = 0; j < NSYM; j++) {
    let acc = 0;
    for (let i = 0; i < RS_N; i++) acc = mul(acc, EXP[j]) ^ word[i];
    syndromes[j] = acc;
    if (acc) clean = false;
  }
  if (clean) return 0;
  const f = erasures.length;
  if (f > NSYM) return -1;
  // Erasure locator Γ(x) = Π(1 + X_j·x); polynomials lowest degree first.
  let gamma = [1];
  for (const i of erasures) {
    const x = EXP[(RS_N - 1 - i) % 255];
    const next = gamma.concat(0);
    for (let k = 0; k < gamma.length; k++) next[k + 1] ^= mul(gamma[k], x);
    gamma = next;
  }
  // Berlekamp–Massey started from Γ: finds the errata locator Λ = Γ·(error locator).
  let c = gamma.slice(), b = gamma.slice(), l = f, m = 1, last = 1;
  for (let n = f; n < NSYM; n++) {
    let d = 0;
    for (let i = 0; i < c.length && i <= n; i++) d ^= mul(c[i], syndromes[n - i]);
    if (!d) { m++; continue; }
    const scale = div(d, last);
    const next = c.slice();
    while (next.length < b.length + m) next.push(0);
    for (let i = 0; i < b.length; i++) next[i + m] ^= mul(scale, b[i]);
    if (2 * l <= n + f) {
      b = c;
      l = n + 1 - l + f;
      last = d;
      m = 1;
    } else {
      m++;
    }
    c = next;
  }
  while (c.length > 1 && !c[c.length - 1]) c.pop();
  if (c.length - 1 !== l || 2 * l - f > NSYM) return -1;
  // Chien search: array index i holds the coefficient of x^(254-i).
  const positions = [];
  for (let i = 0; i < RS_N; i++) {
    const inverse = EXP[(255 - ((RS_N - 1 - i) % 255)) % 255];
    let value = 0;
    for (let k = c.length - 1; k >= 0; k--) value = mul(value, inverse) ^ c[k];
    if (!value) positions.push(i);
  }
  if (positions.length !== l) return -1;
  // Forney with first root α^0: e = X·Ω(X⁻¹)/Λ'(X⁻¹), Ω = S·Λ mod x^NSYM.
  const omega = new Uint8Array(NSYM);
  for (let i = 0; i < NSYM; i++) {
    let v = 0;
    for (let k = 0; k <= Math.min(i, c.length - 1); k++) v ^= mul(c[k], syndromes[i - k]);
    omega[i] = v;
  }
  let changed = 0;
  for (const i of positions) {
    const power = RS_N - 1 - i;
    const x = EXP[power];
    const inverse = EXP[(255 - power) % 255];
    let num = 0;
    for (let k = NSYM - 1; k >= 0; k--) num = mul(num, inverse) ^ omega[k];
    let den = 0;
    for (let k = c.length - 1; k >= 1; k--) {
      if (k & 1) {
        // Λ' keeps the odd terms: Λ_k·x^(k-1).
        den ^= mul(c[k], EXP[(LOG[inverse] * (k - 1)) % 255]);
      }
    }
    if (!den) return -1;
    const magnitude = mul(x, div(num, den));
    word[i] ^= magnitude;
    if (magnitude) changed++;
  }
  return changed;
}

// ------------------------------------------------------------ frame layout

/** Byte j of the coded frame belongs to codeword j % 63, at position ⌊j / 63⌋. */
export function interleave(codewords) {
  const out = new Uint8Array(CODED_CAPACITY);
  for (let j = 0; j < CODEWORDS * RS_N; j++) out[j] = codewords[j % CODEWORDS][Math.floor(j / CODEWORDS)];
  return out;
}

export function deinterleave(coded, Type = Uint8Array) {
  const words = Array.from({ length: CODEWORDS }, () => new Type(RS_N));
  for (let j = 0; j < CODEWORDS * RS_N; j++) words[j % CODEWORDS][Math.floor(j / CODEWORDS)] = coded[j];
  return words;
}

function referenceNibble(column) {
  return (BITS_OF_LEVEL[column % 4] << 2) | (((column >> 2) & 1) << 1) | ((column >> 3) & 1);
}

/** Paints coded bytes (CODED_CAPACITY) into an I420 1920×1080 frame buffer. */
export function paintCarrier(coded, frame) {
  const y = frame.subarray(0, WIDTH * HEIGHT);
  const u = frame.subarray(WIDTH * HEIGHT, WIDTH * HEIGHT * 5 / 4);
  const v = frame.subarray(WIDTH * HEIGHT * 5 / 4);
  const cw = WIDTH / 2;
  const half = BLOCK / 2;
  for (let row = 0; row < ROWS; row++) {
    for (let column = 0; column < COLUMNS; column++) {
      let nibble;
      if (row === 0) {
        nibble = referenceNibble(column);
      } else {
        const d = (row - 1) * COLUMNS + column;
        const byte = coded[d >> 1];
        nibble = d & 1 ? byte & 15 : byte >> 4;
      }
      const luma = LUMA[LEVEL_OF_BITS[nibble >> 2]];
      const cu = CHROMA[(nibble >> 1) & 1];
      const cv = CHROMA[nibble & 1];
      for (let dy = 0; dy < BLOCK; dy++) {
        const at = (row * BLOCK + dy) * WIDTH + column * BLOCK;
        y.fill(luma, at, at + BLOCK);
      }
      for (let dy = 0; dy < half; dy++) {
        const at = (row * half + dy) * cw + column * half;
        u.fill(cu, at, at + half);
        v.fill(cv, at, at + half);
      }
    }
  }
}

/**
 * Reads the coded bytes back from a decoded frame. `planes` is
 * { y, yStride, u, uStride, v, vStride, chromaStep } with chromaStep 1 for
 * I420 and 2 for NV12 (u and v then index the same plane, v one byte on).
 */
export function readCarrier(planes) {
  const { y, yStride, u, uStride, v, vStride, chromaStep } = planes;
  const lumaAt = new Float32Array(COLUMNS * ROWS);
  const uAt = new Float32Array(COLUMNS * ROWS);
  const vAt = new Float32Array(COLUMNS * ROWS);
  const half = BLOCK / 2;
  for (let row = 0; row < ROWS; row++) {
    for (let column = 0; column < COLUMNS; column++) {
      // Inner 6×6 luma and 2×2 chroma: the edges bleed into neighbours.
      let sum = 0;
      for (let dy = 1; dy < BLOCK - 1; dy++) {
        const at = (row * BLOCK + dy) * yStride + column * BLOCK;
        for (let dx = 1; dx < BLOCK - 1; dx++) sum += y[at + dx];
      }
      const k = row * COLUMNS + column;
      lumaAt[k] = sum / 36;
      let su = 0, sv = 0;
      for (let dy = 1; dy < half - 1; dy++) {
        const cy = row * half + dy;
        for (let dx = 1; dx < half - 1; dx++) {
          const cx = (column * half + dx) * chromaStep;
          su += u[cy * uStride + cx];
          sv += v[cy * vStride + cx];
        }
      }
      uAt[k] = su / 4;
      vAt[k] = sv / 4;
    }
  }
  // Calibrate on the reference row.
  const lumaMean = [0, 0, 0, 0], lumaCount = [0, 0, 0, 0];
  const uMean = [0, 0], vMean = [0, 0], uCount = [0, 0], vCount = [0, 0];
  for (let column = 0; column < COLUMNS; column++) {
    const level = column % 4;
    lumaMean[level] += lumaAt[column];
    lumaCount[level]++;
    const ub = (column >> 2) & 1, vb = (column >> 3) & 1;
    uMean[ub] += uAt[column]; uCount[ub]++;
    vMean[vb] += vAt[column]; vCount[vb]++;
  }
  for (let i = 0; i < 4; i++) lumaMean[i] /= lumaCount[i];
  const lumaCut = [0, 1, 2].map((i) => (lumaMean[i] + lumaMean[i + 1]) / 2);
  const lumaGap = Math.max(1, (lumaMean[3] - lumaMean[0]) / 3);
  const [u0, u1] = [uMean[0] / uCount[0], uMean[1] / uCount[1]];
  const [v0, v1] = [vMean[0] / vCount[0], vMean[1] / vCount[1]];
  const uCut = (u0 + u1) / 2, vCut = (v0 + v1) / 2;
  const uHalf = Math.max(1, Math.abs(u1 - u0) / 2), vHalf = Math.max(1, Math.abs(v1 - v0) / 2);
  const coded = new Uint8Array(CODED_CAPACITY);
  // How sure each byte is: the smallest margin to a decision boundary among
  // its two blocks' three values, in units of the level spacing.
  const confidence = new Float32Array(CODED_CAPACITY).fill(Infinity);
  for (let d = 0; d < DATA_BLOCKS; d++) {
    const k = COLUMNS + d;
    const l = lumaAt[k];
    const level = l < lumaCut[0] ? 0 : l < lumaCut[1] ? 1 : l < lumaCut[2] ? 2 : 3;
    const nibble = (BITS_OF_LEVEL[level] << 2) | ((uAt[k] > uCut) << 1) | (vAt[k] > vCut);
    coded[d >> 1] |= d & 1 ? nibble : nibble << 4;
    const margin = Math.min(
      Math.min(Math.abs(l - lumaCut[0]), Math.abs(l - lumaCut[1]), Math.abs(l - lumaCut[2])) / lumaGap,
      Math.abs(uAt[k] - uCut) / uHalf, Math.abs(vAt[k] - vCut) / vHalf);
    confidence[d >> 1] = Math.min(confidence[d >> 1], margin);
  }
  return { coded, confidence, levels: lumaMean };
}

// ------------------------------------------------------------------ crypto

/**
 * AES-256-GCM key from the seed: PBKDF2-SHA-256 over the seed text itself
 * (UTF-8, as typed), salted per video. Not over the 64-bit value the tile
 * mode hashes it to, so a long seed is as strong as it looks.
 */
export async function deriveKey(seedText, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(seedText)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function nonce(index) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, index, true);
  iv.set([0x56, 0x54, 0x58, 0x32]); // "VTX2"
  return iv;
}

// ------------------------------------------------------- carrier frames

/** Header + payload → encrypted, RS-coded, interleaved bytes ready to paint. */
export async function sealCarrier(key, index, firstRecord, payload) {
  const plain = new Uint8Array(PLAIN_BYTES);
  const view = new DataView(plain.buffer);
  view.setUint32(0, index, true);
  view.setUint32(4, firstRecord, true);
  plain.set(payload, HEADER);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(index) }, key, plain));
  const words = [];
  for (let w = 0; w < CODEWORDS; w++) words.push(rsEncode(cipher.subarray(w * RS_K, (w + 1) * RS_K)));
  return interleave(words);
}

/** Erasure counts tried, in order, on a codeword that plain decoding cannot fix. */
const ERASURE_STEPS = [16, 24, 32, 40, 48];

/**
 * Coded bytes (and, from readCarrier, how sure each one is) → { firstRecord,
 * payload, corrected, worst, rescued } or { failed: 'rs' | 'auth' }.
 * `corrected` counts the bytes the RS code fixed; `rescued` the codewords
 * that only decoded with their least confident bytes marked as erasures.
 */
export async function openCarrier(key, index, coded, confidence = null) {
  const corrected = correctCarrier(coded, confidence);
  if (corrected.failed) return corrected;
  const opened = await decryptCarrier(key, index, corrected.cipher);
  return { ...corrected, ...opened, cipher: undefined };
}

/** The RS half of openCarrier: { cipher, corrected, worst, rescued } or { failed: 'rs' }. */
export function correctCarrier(coded, confidence = null) {
  const words = deinterleave(coded);
  const sure = confidence && deinterleave(confidence, Float32Array);
  const cipher = new Uint8Array(CIPHER_BYTES);
  let corrected = 0, worst = 0, rescued = 0;
  for (let w = 0; w < CODEWORDS; w++) {
    let word = words[w].slice();
    let fixed = rsDecode(word);
    if (fixed < 0 && sure) {
      const order = Array.from({ length: RS_N }, (_, i) => i).sort((a, b) => sure[w][a] - sure[w][b]);
      for (const count of ERASURE_STEPS) {
        word = words[w].slice();
        fixed = rsDecode(word, order.slice(0, count));
        if (fixed >= 0) { rescued++; break; }
      }
    }
    if (fixed < 0) return { failed: 'rs', corrected };
    corrected += fixed;
    worst = Math.max(worst, fixed);
    cipher.set(word.subarray(0, RS_K), w * RS_K);
  }
  return { cipher, corrected, worst, rescued };
}

/**
 * The AES half of openCarrier: { firstRecord, payload } or { failed: 'auth' }.
 * The frame index is part of the nonce and of the plaintext, so a wrong index
 * fails here just like a wrong seed.
 */
export async function decryptCarrier(key, index, cipher) {
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(index) }, key, cipher));
  } catch {
    return { failed: 'auth' };
  }
  const view = new DataView(plain.buffer);
  if (view.getUint32(0, true) !== index) return { failed: 'auth' };
  return { firstRecord: view.getUint32(4, true), payload: plain.subarray(HEADER) };
}

// ---------------------------------------------------------- record stream

/** Records → one byte stream, plus where each carrier's first record starts. */
export function packRecords(units) {
  const total = units.reduce((n, u) => n + RECORD_HEADER + u.data.length, 0);
  const stream = new Uint8Array(total);
  const view = new DataView(stream.buffer);
  const starts = [];
  let at = 0;
  for (const unit of units) {
    starts.push(at);
    view.setUint32(at, unit.data.length, true);
    stream[at + 4] = (unit.key ? 1 : 0) | (unit.audio ? 2 : 0) | (unit.filler ? FILLER : 0);
    view.setUint32(at + 5, unit.index, true);
    stream.set(unit.data, at + RECORD_HEADER);
    at += RECORD_HEADER + unit.data.length;
  }
  return { stream, starts };
}

/** For carrier i: its slice of the stream and the offset of the first record starting in it. */
export function carrierSlice(stream, starts, i) {
  const from = i * PAYLOAD_BYTES;
  const payload = new Uint8Array(PAYLOAD_BYTES);
  if (from < stream.length) payload.set(stream.subarray(from, from + PAYLOAD_BYTES));
  let lo = 0, hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < from) lo = mid + 1; else hi = mid;
  }
  const first = lo < starts.length && starts[lo] < from + PAYLOAD_BYTES ? starts[lo] - from : NO_RECORD;
  return { payload, firstRecord: first };
}

/**
 * Reassembles records from consecutive carriers. A missing carrier drops the
 * partial record and resynchronises on the next carrier that starts one.
 */
export class RecordReader {
  constructor() {
    this.buffer = new Uint8Array(0);
    this.synced = false;
    this.expected = null;
  }

  lose() {
    this.buffer = new Uint8Array(0);
    this.synced = false;
    this.expected = null;
  }

  push(index, firstRecord, payload) {
    if (this.expected !== null && index !== this.expected) this.lose();
    this.expected = index + 1;
    let data = payload;
    if (!this.synced) {
      if (firstRecord === NO_RECORD) return [];
      data = payload.subarray(firstRecord);
      this.synced = true;
    }
    const joined = new Uint8Array(this.buffer.length + data.length);
    joined.set(this.buffer);
    joined.set(data, this.buffer.length);
    const records = [];
    const view = new DataView(joined.buffer);
    let at = 0;
    while (at + RECORD_HEADER <= joined.length) {
      const length = view.getUint32(at, true);
      if (length === 0) { at = joined.length; break; } // filler after the stream's end
      if (at + RECORD_HEADER + length > joined.length) break;
      // Filler: room the encoder left so no record arrives before its time.
      if (joined[at + 4] & FILLER) { at += RECORD_HEADER + length; continue; }
      records.push({
        key: (joined[at + 4] & 1) !== 0,
        audio: (joined[at + 4] & 2) !== 0,
        index: view.getUint32(at + 5, true),
        data: joined.slice(at + RECORD_HEADER, at + RECORD_HEADER + length),
      });
      at += RECORD_HEADER + length;
    }
    this.buffer = joined.slice(at);
    return records;
  }
}
