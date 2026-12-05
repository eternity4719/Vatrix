import assert from 'node:assert/strict';
import test from 'node:test';

import { strongLine, strongMeta } from '../src/strong.js';

const SALT = 'ed621c54852e1eaf05f0fb2c41e3e8ee';

test('the parameters line reads back as written, for each way the sound travels', () => {
  for (const sound of [{ audio: true, audioMirror: false }, { audio: false, audioMirror: true }, { audio: false, audioMirror: false }]) {
    const line = strongLine({ salt: SALT, codec: 'avc1.640028', fps: 30, ...sound });
    const meta = strongMeta(line);
    assert.equal(meta.salt, SALT);
    assert.equal(meta.codec, 'avc1.640028');
    assert.equal(meta.fps, 30);
    assert.equal(meta.audio, sound.audio, line);
    assert.equal(meta.audioMirror, sound.audioMirror, line);
    assert.equal(meta.seed, null, 'no seed unless given');
  }
});

test('a seed given goes in the line; the line is found inside a longer description', () => {
  const line = strongLine({ salt: SALT, codec: 'avc1.640028', fps: 30, audio: true, audioMirror: false, seed: '123456789012345678901234' });
  const meta = strongMeta(`装好插件就能看。\n${line}\n欢迎三连`);
  assert.equal(meta.seed, '123456789012345678901234');
  assert.equal(meta.salt, SALT);
});

test('a seed ends where the line or a bracket does, not in the words after it', () => {
  const line = strongLine({ salt: SALT, codec: 'avc1.640028', fps: 30, audio: true, audioMirror: false, seed: '999' });
  // What the app's 复制观看参数 gives: the line, then a sentence on the next line.
  assert.equal(strongMeta(`${line}\n装好 Vatrix 浏览器插件后在 B 站登录观看`).seed, '999');
  assert.equal(strongMeta(`${strongLine({ salt: SALT, codec: 'avc1.640028', fps: 30, audio: true, audioMirror: false })}\nseed：12345（只发给要看的人）`).seed, '12345');
});

test('text without the line is not a high-strength video', () => {
  assert.equal(strongMeta('Vatrix 原始宽1920 高1080 tile 40'), null);
  assert.equal(strongMeta(''), null);
});
