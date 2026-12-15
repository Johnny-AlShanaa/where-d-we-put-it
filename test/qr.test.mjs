// The QR codes on the printed box labels. A wrong code looks exactly like a right one, so these shapes are pinned:
// on 2026-12-15 each of them was compared cell by cell with OpenCV's own encoder and read back by its decoder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { qrMatrix, qrPath } from '../public/qr.mjs';

const BASE = 'https://where-d-we-put-it-production.up.railway.app/box#n=';
const shape = (text) => {
  const m = qrMatrix(text);
  return `${m.length} ${createHash('sha256').update(m.map((r) => r.map(Number).join('')).join('\n')).digest('hex').slice(0, 16)}`;
};

test('codes checked with a second encoder keep their shape', () => {
  assert.deepEqual([
    'a', BASE + 'Box%201', BASE + 'Box%20999', BASE + encodeURIComponent('Küche'),
    BASE + encodeURIComponent('Winter clothes, blue box'), 'x'.repeat(120), 'y'.repeat(150), 'z'.repeat(180), 'w'.repeat(213),
  ].map(shape), [
    '21 e8ab680854e4019c',
    '37 d5261d47ad3a7f07',
    '37 4596afb680c9d73d',
    '37 a19d342745f631ac',
    '41 d686e1de48842dec',
    '45 b91b7e904d3e58a9',
    '49 230adb2b282df71c',
    '53 b5b8a6ef7916e3ed',
    '57 9018344b2b099d5a',
  ]);
});

test('the path draws exactly the dark cells, inside a quiet zone of 4', () => {
  const m = qrMatrix(BASE + 'Box%207');
  const { d, size } = qrPath(BASE + 'Box%207');
  assert.equal(size, m.length + 8);
  const drawn = m.map((row) => row.map(() => false));
  for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(w); i++) drawn[y - 4][x - 4 + i] = true;
  }
  assert.deepEqual(drawn, m);
});

test('a text that does not fit is refused, not cut', () => {
  assert.equal(qrMatrix('a'.repeat(213)).length, 57);
  assert.throws(() => qrMatrix('a'.repeat(214)), /too long/);
});
