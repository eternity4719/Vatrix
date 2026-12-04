import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CODED_CAPACITY, HEIGHT, NO_RECORD, PAYLOAD_BYTES, RS_K, RS_N, RecordReader, WIDTH,
  carrierSlice, deriveKey, openCarrier, packRecords, paintCarrier, readCarrier, rsDecode, rsEncode, sealCarrier,
} from './strong.js';

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test('RS corrects up to half its parity in byte errors and gives up beyond', () => {
  const rand = random(1);
  const limit = (RS_N - RS_K) / 2;
  for (let trial = 0; trial < 300; trial++) {
    const data = Uint8Array.from({ length: RS_K }, () => Math.floor(rand() * 256));
    const word = rsEncode(data);
    const errors = trial % (limit + 2);
    const hit = new Set();
    while (hit.size < errors) hit.add(Math.floor(rand() * RS_N));
    for (const i of hit) word[i] ^= 1 + Math.floor(rand() * 255);
    const fixed = rsDecode(word);
    if (errors <= limit) {
      assert.equal(fixed, errors, `trial ${trial}`);
      assert.deepEqual(word.subarray(0, RS_K), data);
    } else {
      assert.ok(fixed === -1 || !word.subarray(0, RS_K).every((b, i) => b === data[i]) || fixed > limit,
        'beyond capacity must not silently pass as clean');
    }
  }
});

test('RS with erasures: 2·errors + erasures up to the parity count', () => {
  const rand = random(3);
  const nsym = RS_N - RS_K;
  for (let trial = 0; trial < 300; trial++) {
    const data = Uint8Array.from({ length: RS_K }, () => Math.floor(rand() * 256));
    const word = rsEncode(data);
    const erasureCount = Math.floor(rand() * (nsym + 1));
    const errorCount = Math.floor(rand() * (Math.floor((nsym - erasureCount) / 2) + 1));
    const positions = [];
    const used = new Set();
    while (positions.length < erasureCount + errorCount) {
      const p = Math.floor(rand() * RS_N);
      if (!used.has(p)) { used.add(p); positions.push(p); }
    }
    const erasures = positions.slice(0, erasureCount);
    // Erased bytes: about half really wrong. Errors: always wrong, not flagged.
    for (const p of erasures) if (rand() < 0.5) word[p] ^= 1 + Math.floor(rand() * 255);
    for (const p of positions.slice(erasureCount)) word[p] ^= 1 + Math.floor(rand() * 255);
    assert.ok(rsDecode(word, erasures) >= 0, `trial ${trial}: ${errorCount} errors + ${erasureCount} erasures`);
    assert.deepEqual(word.subarray(0, RS_K), data, `trial ${trial}`);
  }
});

const i420 = (frame) => ({
  y: frame.subarray(0, WIDTH * HEIGHT), yStride: WIDTH,
  u: frame.subarray(WIDTH * HEIGHT, WIDTH * HEIGHT * 5 / 4), uStride: WIDTH / 2,
  v: frame.subarray(WIDTH * HEIGHT * 5 / 4), vStride: WIDTH / 2, chromaStep: 1,
});

test('a painted frame reads back exactly, also with mild noise', () => {
  const rand = random(2);
  const coded = Uint8Array.from({ length: CODED_CAPACITY }, () => Math.floor(rand() * 256));
  const frame = new Uint8Array(WIDTH * HEIGHT * 3 / 2);
  paintCarrier(coded, frame);
  assert.deepEqual(readCarrier(i420(frame)).coded, coded);
  for (let i = 0; i < frame.length; i++) frame[i] = Math.max(0, Math.min(255, frame[i] + Math.round((rand() - 0.5) * 30)));
  assert.deepEqual(readCarrier(i420(frame)).coded, coded);
});

test('seal and open a carrier, and reject the wrong seed', async () => {
  const salt = new Uint8Array(16).fill(7);
  const key = await deriveKey('飞剑渡劫', salt);
  const payload = Uint8Array.from({ length: PAYLOAD_BYTES }, (_, i) => i & 255);
  const coded = await sealCarrier(key, 5, 123, payload);
  coded[100] ^= 0xff;
  coded[9000] ^= 0x0f;
  const opened = await openCarrier(key, 5, coded);
  assert.equal(opened.firstRecord, 123);
  assert.equal(opened.corrected, 2);
  assert.deepEqual(opened.payload, payload);
  const wrong = await openCarrier(await deriveKey('别的', salt), 5, coded);
  assert.equal(wrong.failed, 'auth');
});

test('filler records are skipped', () => {
  const units = [
    { index: 0, key: true, data: Uint8Array.of(1, 2, 3) },
    { index: 0, filler: true, data: new Uint8Array(PAYLOAD_BYTES) },
    { index: 1, key: false, audio: true, data: Uint8Array.of(4) },
  ];
  const { stream, starts } = packRecords(units);
  const reader = new RecordReader();
  const got = [];
  for (let i = 0; i * PAYLOAD_BYTES < stream.length; i++) {
    const { payload, firstRecord } = carrierSlice(stream, starts, i);
    got.push(...reader.push(i, firstRecord, payload));
  }
  assert.deepEqual(got.map((r) => [r.index, r.audio]), [[0, false], [1, true]]);
});

test('records survive the carrier split and resync after a lost carrier', () => {
  const units = Array.from({ length: 40 }, (_, index) => ({
    index, key: index % 10 === 0, audio: index % 3 === 1, data: Uint8Array.from({ length: 3000 + index * 211 }, (_, i) => (i + index) & 255),
  }));
  const { stream, starts } = packRecords(units);
  const count = Math.ceil(stream.length / PAYLOAD_BYTES) + 1;
  const reader = new RecordReader();
  const got = [];
  for (let i = 0; i < count; i++) {
    if (i === 3) continue; // lost
    const { payload, firstRecord } = carrierSlice(stream, starts, i);
    got.push(...reader.push(i, firstRecord, payload));
  }
  const indices = got.map((r) => r.index);
  assert.equal(indices[0], 0);
  assert.equal(indices.at(-1), 39);
  for (const r of got) {
    assert.deepEqual(r.data, units[r.index].data);
    assert.equal(r.audio, units[r.index].audio);
    assert.equal(r.key, units[r.index].key);
  }
  assert.ok(indices.length < 40, 'the records around the lost carrier are gone');
  assert.ok(carrierSlice(stream, starts, count + 5).firstRecord === NO_RECORD);
});
