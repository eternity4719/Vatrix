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

test('RS corrects up to 16 byte errors and gives up beyond', () => {
  const rand = random(1);
  for (let trial = 0; trial < 200; trial++) {
    const data = Uint8Array.from({ length: RS_K }, () => Math.floor(rand() * 256));
    const word = rsEncode(data);
    const errors = trial % 18;
    const hit = new Set();
    while (hit.size < errors) hit.add(Math.floor(rand() * RS_N));
    for (const i of hit) word[i] ^= 1 + Math.floor(rand() * 255);
    const fixed = rsDecode(word);
    if (errors <= 16) {
      assert.equal(fixed, errors, `trial ${trial}`);
      assert.deepEqual(word.subarray(0, RS_K), data);
    } else {
      assert.ok(fixed === -1 || !word.subarray(0, RS_K).every((b, i) => b === data[i]) || fixed > 16,
        'beyond capacity must not silently pass as clean');
    }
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

test('records survive the carrier split and resync after a lost carrier', () => {
  const units = Array.from({ length: 40 }, (_, index) => ({
    index, key: index % 10 === 0, data: Uint8Array.from({ length: 3000 + index * 211 }, (_, i) => (i + index) & 255),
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
  for (const r of got) assert.deepEqual(r.data, units[r.index].data);
  assert.ok(indices.length < 40, 'the records around the lost carrier are gone');
  assert.ok(carrierSlice(stream, starts, count + 5).firstRecord === NO_RECORD);
});
