// Long text must never hold the event loop (the e-mail pattern in redact() was quadratic: 100,000 characters took about
// 7 seconds), and the public mirror cuts a reply at a word and never inside an emoji or a letter with its marks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACT_MAX_INPUT, errorKind, redact, shorten } from '../src/privacy.js';
import { MAX_INBOUND_TEXT, clipInboundText, parseInbound } from '../src/linq.js';
import { mergeParts } from '../src/inbound.js';
import { callsTag } from '../src/core/groups.js';
import { isGroupCall } from '../src/group.js';

const time = (fn) => {
  const started = performance.now();
  const out = fn();
  return { out, ms: performance.now() - started };
};

// ---- B8: no pattern is quadratic on long input ----

test('redact: 200,000 characters of every shape that made a pattern slow finish far under 200 ms', () => {
  const shapes = {
    'one long word': 'a'.repeat(200_000),
    'word and dot': 'a.'.repeat(100_000),
    'word and hyphen': 'a-a'.repeat(70_000),
    'dots only': '.'.repeat(200_000),
    'digit then blanks': `1${' '.repeat(200_000)}x`,
    'join code then blanks': `1234${' '.repeat(200_000)}x`,
    'digits and dots': '1.'.repeat(100_000),
    'at signs': 'a@'.repeat(100_000),
    'blanks': ' '.repeat(200_000),
    'emoji': [0x1f468, 0x1f469, 0x1f467].map((c) => String.fromCodePoint(c)).join(String.fromCodePoint(0x200d)).repeat(30_000),
    'arabic': 'ابتث '.repeat(40_000),
  };
  for (const [name, text] of Object.entries(shapes)) {
    const { ms } = time(() => redact(text));
    assert.ok(ms < 200, `${name}: ${ms.toFixed(0)} ms`);
  }
});

test('redact: the text is cut to REDACT_MAX_INPUT before it is masked, and the result says it was cut', () => {
  assert.equal(REDACT_MAX_INPUT, 2000);
  const out = redact('word '.repeat(100_000));
  assert.ok(out.endsWith('...'));
  assert.ok(Array.from(out).length <= 203);
  // masking still works inside what is looked at
  assert.equal(redact('mail me at someone@example.com now'), 'mail me at [email] now');
  assert.equal(redact('call +1 (415) 555-0199 please'), 'call [number] please');
  // something was cut off even when little is left of it, so the reader can tell
  assert.equal(redact(`1234567890${' 4'.repeat(1500)}${' z'.repeat(2000)}`).endsWith('...'), true);
});

test('redact: a half e-mail at the cut is dropped, and a surrogate pair is never left in two', () => {
  // 1990 digits shrink to "[number]", so what comes after them in the first 2000 units would show: here the start of an address
  const out = redact(`${'9'.repeat(1990)} alice@example.com and so on${' more'.repeat(50)}`);
  assert.equal(out, '[number]...', 'the start of an address that was cut in two is not shown, and the cut is marked');
  const emoji = `${'a '.repeat(999)}a\u{1F600}${'b'.repeat(500)}`; // the pair starts at unit 1999
  const cut = redact(emoji, 5000);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut), 'no lone high surrogate');
  assert.ok(!/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cut), 'no lone low surrogate');
});

test('redact still keeps what it kept: short text, join codes, and the old cap of 200 characters plus three dots', () => {
  assert.equal(redact('blue box, top shelf'), 'blue box, top shelf');
  assert.equal(redact('4821'), '[code]');
  assert.equal(redact('join 4821'), 'join [code]');
  assert.equal(redact(''), '');
  assert.equal(redact(null), '');
  assert.equal(redact('x'.repeat(300)).length, 203, 'one endless word is cut hard at 200');
});

// ---- the text is cut at the entry, before any word check can be slow on it ----

test('an inbound text is cut to 2000 characters when it is parsed, and a pair is never split', () => {
  assert.equal(MAX_INBOUND_TEXT, 2000);
  const event = (value) => ({ event_id: 'e1', data: { chat: { id: 'c1' }, sender_handle: { handle: '+10000000001' }, parts: [{ type: 'text', value }] } });
  assert.equal(parseInbound(event('hello')).text, 'hello');
  assert.equal(parseInbound(event('a'.repeat(100_000))).text.length, 2000);
  const pair = `${'a'.repeat(1999)}\u{1F600}more`; // the emoji starts at unit 1999: its second half is past the cut
  const text = parseInbound(event(pair)).text;
  assert.equal(text, 'a'.repeat(1999));
  assert.equal(clipInboundText('a'.repeat(2000)).length, 2000, 'exactly at the cap is left alone');
});

test('parts that arrive close together are merged, and together they are cut too', () => {
  const part = (text) => ({ eventId: 'e', chatId: 'c', sender: 's', text, media: [] });
  const merged = mergeParts(Array.from({ length: 50 }, () => part('b'.repeat(1500))));
  assert.ok(merged.text.length <= MAX_INBOUND_TEXT);
  assert.equal(mergeParts([part('one'), part('two')]).text, 'one\ntwo');
});

test('the word checks that read every group message stay fast on what is left of a hostile message', () => {
  const event = (value) => ({ event_id: 'e1', data: { chat: { id: 'c1', is_group: true }, sender_handle: { handle: '+10000000001' }, parts: [{ type: 'text', value }] } });
  for (const hostile of [`x${' '.repeat(300_000)}x`, `join ${' '.repeat(300_000)}x`, 'a '.repeat(150_000)]) {
    const msg = parseInbound(event(hostile));
    const { ms } = time(() => [callsTag(msg.text), isGroupCall(msg)]);
    assert.ok(ms < 100, `${ms.toFixed(0)} ms`);
  }
});

// ---- B13: the mirror cuts at a word, and never inside a character ----

test('shorten: a long reply is cut at the last word before the cap, with three dots', () => {
  const reply = 'The spare keys are in the blue box on the second shelf of the garage, next to the paint and the old radio';
  assert.equal(shorten(reply, 40), 'The spare keys are in the blue box on...');
  assert.equal(shorten('short', 40), 'short');
  assert.equal(shorten('x'.repeat(40), 40), 'x'.repeat(40), 'exactly at the cap is left alone');
  // the cap falls exactly at the end of a word: nothing is lost
  assert.equal(shorten('one two three', 7), 'one two...');
  assert.equal(shorten('one two three', 8), 'one two...', 'the cut is at the blank after "two"');
  // one endless word (an address) is cut hard
  assert.equal(shorten(`${'x'.repeat(100)} end`, 20), `${'x'.repeat(20)}...`);
  // the last blank is too early: keep at least half of the cap
  assert.equal(shorten(`a ${'y'.repeat(60)}`, 30), `a ${'y'.repeat(28)}...`);
});

test('shorten: emoji, accents and Arabic are cut between characters, never inside one', () => {
  const family = [0x1f468, 0x1f469, 0x1f467, 0x1f466].map((c) => String.fromCodePoint(c)).join('\u200d'); // one character made of seven code points
  const emoji = shorten(`${family}${family}${family}${family}${family}`, 3);
  assert.equal(emoji, `${family}${family}${family}...`);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji));

  const accent = '\u0301';
  const accents = `e${accent}`.repeat(10); // "e" plus a combining accent, ten times
  assert.equal(shorten(accents, 4), `${`e${accent}`.repeat(4)}...`);

  const flags = '\u{1F1E9}\u{1F1EA}\u{1F1EB}\u{1F1F7}\u{1F1EA}\u{1F1F8}'; // DE FR ES: three flags, each a pair of regional letters
  assert.equal(shorten(`${flags}${flags}`, 4), `${flags}\u{1F1E9}\u{1F1EA}...`);

  const arabic = 'مفاتيح البيت الاحتياطية موجودة في الصندوق الأزرق على الرف الثاني في المرآب بجانب الدهان والمذياع القديم';
  const cut = shorten(arabic, 40);
  assert.ok(cut.endsWith('...'));
  const body = cut.slice(0, -3);
  assert.ok(arabic.startsWith(body), 'a clean start of the text');
  assert.ok(Array.from(body).length <= 40);
  assert.ok(arabic[body.length] === ' ', 'the cut is at a blank: no Arabic word is cut in two');

  const vowels = 'كِتَابٌ '.repeat(30); // letters with vowel signs (Arabic marks)
  const cutVowels = shorten(vowels, 10).slice(0, -3);
  assert.ok(vowels.startsWith(cutVowels));
  assert.equal(vowels[cutVowels.length], ' ', 'cut at a blank, so no letter lost its vowel signs');
  const hard = shorten('كِتَابٌ'.repeat(30), 10).slice(0, -3); // no blank at all: cut hard, but between characters
  assert.equal(Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(hard)).length, 10);
  assert.ok(!/^[\u064b-\u0652]/.test(hard), 'does not start on a mark');
});

test('redact: the mirror text of a reply is cut at a word, emoji and Arabic included', () => {
  const reply = `Your Christmas lights are in the garage, top shelf, next to the \u{1F384} boxes and the red toolbox, please look behind the old bike and the green ladder before you buy new ones`;
  const out = redact(reply, 100);
  assert.ok(out.endsWith('...'));
  assert.ok(/\s\S+$/.test(`x ${out.slice(0, -3).split(' ').at(-1)}`), 'ends in whole words');
  assert.ok(reply.startsWith(out.slice(0, -3)));
  assert.equal(reply[out.length - 3], ' ');
  const arabic = redact('أضواء عيد الميلاد في المرآب على الرف العلوي بجانب الصناديق وصندوق الأدوات الأحمر '.repeat(5), 60);
  assert.ok(arabic.endsWith('...'));
  assert.ok(Array.from(arabic).length <= 63);
});

test('errorKind: only the class and a short code, never the message or a number', () => {
  assert.equal(errorKind(Object.assign(new Error('no such table: items for +1 415 555 0123'), { code: 'ERR_SQLITE_ERROR' })), 'Error ERR_SQLITE_ERROR');
  assert.equal(errorKind(new TypeError('call 415 555 0123')), 'TypeError none');
  assert.equal(errorKind(Object.assign(new Error('x'), { status: 500 })), 'HTTP 500');
  assert.equal(errorKind(Object.assign(new Error('x'), { code: 'a message with spaces and a number 4155550123' })), 'Error other');
  assert.equal(errorKind(undefined), 'Error none');
});
