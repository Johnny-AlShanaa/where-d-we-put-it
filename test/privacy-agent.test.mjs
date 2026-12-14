import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, pseudonym } from '../src/privacy.js';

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
  assert.equal(redact('4821'), '[code]', 'a message that is only a join code is masked');
  assert.equal(redact('join 4821'), 'join [code]');
  assert.equal(redact('box 4821 is in the attic'), 'box 4821 is in the attic', 'digits inside a sentence are left alone');
  assert.equal(redact('x'.repeat(300)).length, 203);
});

test('pseudonym is stable and hides the sender', () => {
  const a = pseudonym('+10000000000');
  assert.equal(a, pseudonym('+10000000000'));
  assert.notEqual(a, pseudonym('+10000000001'));
  assert.ok(!a.includes('10000000000'));
});
