import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, pseudonym } from '../src/privacy.js';
import { replyFor } from '../src/agent.js';

test('redact masks phone numbers and e-mails', () => {
  const out = redact('call +1 (415) 555-0199 or mail a.b@example.com, code 123456');
  assert.ok(!out.includes('555'));
  assert.ok(!out.includes('example.com'));
  assert.ok(!out.includes('123456'));
  assert.match(out, /\[number\]/);
  assert.match(out, /\[email\]/);
});

test('redact keeps normal text and caps length', () => {
  assert.equal(redact('blue box, top shelf'), 'blue box, top shelf');
  assert.equal(redact('x'.repeat(300)).length, 203);
});

test('pseudonym is stable and hides the sender', () => {
  const a = pseudonym('+10000000000');
  assert.equal(a, pseudonym('+10000000000'));
  assert.notEqual(a, pseudonym('+10000000001'));
  assert.ok(!a.includes('10000000000'));
});

test('START gets the welcome', () => {
  const r = replyFor({ text: 'START', media: [] });
  assert.match(r.summary, /shared memory/);
});

test('a photo comes back with a text part first', () => {
  const r = replyFor({ text: '', media: [{ url: 'https://cdn.example/x.jpg' }] });
  assert.equal(r.parts[0].type, 'text');
  assert.deepEqual(r.parts[1], { type: 'media', url: 'https://cdn.example/x.jpg' });
});

test('Arabic in, Arabic out', () => {
  const r = replyFor({ text: 'وين الصندوق الأزرق؟', media: [] });
  assert.match(r.summary, /وصلتني/);
});
