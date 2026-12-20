// The voice step in front of the agent (src/voice.js): audio parts become text, or one honest line when they cannot.
// Everything is a fake: a fake transcriber, a fake download, an in-memory database. No network, no model, no phone numbers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY } from '../src/agent.js';
import { createHomeFor, setMemberPreferredLang } from '../src/core/homes.js';
import { LuxorError } from '../src/luxor.js';
import { SUPPORTED_LANGS } from '../src/lang.js';
import { openDb } from '../src/store.js';
import {
  createVoice,
  DEFAULT_VOICE_DAILY_CAP,
  isAudioPart,
  looksLikeAudio,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_PARTS,
  VOICE_COPY,
  VOICE_DOWNLOAD_TIMEOUT_MS,
  VOICE_JOB_TIMEOUT_MS,
  VOICE_PER_SENDER_DAILY,
  voiceLine,
} from '../src/voice.js';
import { m4aBytes, voicePart } from './voice-fake.mjs';

const SENDER = '+14155550101';
const OTHER = '+14155550102';
const photo = (id = 'p1') => ({ id, url: `https://cdn.linqapp.com/${id}.jpg`, mime: 'image/jpeg', size: 10, filename: `${id}.jpg` });
const msg = (extra = {}) => ({ eventId: 'evt_1', chatId: 'chat_1', isGroup: false, sender: SENDER, service: 'iMessage', text: '', media: [voicePart()], ...extra });

/** A transcriber that says `text` (or does what `behave` says) and remembers its calls. */
function fakeTranscriber({ text = 'The scissors are in the kitchen drawer.', configured = true, behave } = {}) {
  const calls = [];
  return {
    calls,
    configured: () => configured,
    async transcribe(job) {
      calls.push(job);
      if (behave) return behave(job, calls.length);
      return { text, audioSeconds: 3.2, language: 'en', kept: 1, dropped: 0, proof: { sessionId: 'sbx_1', readyMs: 400, runMs: 2000, ms: 3000, loadMs: 700 } };
    },
  };
}

function setup({ transcriber = fakeTranscriber(), download, db = openDb(':memory:'), now, ...opts } = {}) {
  const logs = [];
  const downloads = [];
  const voice = createVoice({
    transcriber,
    db,
    env: {},
    download:
      download ??
      (async (url, o) => {
        downloads.push({ url, ...o });
        return m4aBytes();
      }),
    log: (line) => logs.push(line),
    ...(now ? { now } : {}),
    ...opts,
  });
  const seen = [];
  const reply = { parts: [{ type: 'text', value: 'Saved in the kitchen drawer.' }, { type: 'media', attachment_id: 'att_1' }], summary: 'Saved in the kitchen drawer.' };
  const next = async (m) => {
    seen.push(m);
    return reply;
  };
  return { voice, transcriber, logs, downloads, seen, next, reply, db };
}

const isOnly = (reply, line) => reply.parts.length === 1 && reply.parts[0].type === 'text' && reply.parts[0].value === line && reply.summary === line;

// ---- the happy path ----

test('a voice message only: the agent gets the transcript as the text and no audio part; the answer is the agent\'s', async () => {
  const s = setup();
  const out = await s.voice.handle(msg(), s.next);
  assert.equal(out, s.reply);
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].text, 'The scissors are in the kitchen drawer.');
  assert.deepEqual(s.seen[0].media, []);
  assert.equal(s.seen[0].chatId, 'chat_1');
  assert.equal(s.seen[0].sender, SENDER);
  assert.equal(s.seen[0].eventId, 'evt_1');

  // the download follows the photo rules: https url, the same cap, its own short time
  assert.deepEqual(s.downloads, [{ url: 'https://cdn.linqapp.com/a1.m4a', timeoutMs: VOICE_DOWNLOAD_TIMEOUT_MS, maxBytes: MAX_AUDIO_BYTES }]);
  assert.equal(MAX_AUDIO_BYTES, 10 * 1024 * 1024);
  // the transcriber gets the bytes and its own time budget
  assert.equal(s.transcriber.calls.length, 1);
  assert.deepEqual([...s.transcriber.calls[0].audio], [...m4aBytes()]);
  assert.equal(s.transcriber.calls[0].timeoutMs, VOICE_JOB_TIMEOUT_MS);
  assert.ok(VOICE_JOB_TIMEOUT_MS <= 15_000, 'the whole answer has to fit in 15 s together with the 2 s wait and the model');
});

test('the transcriber gets the language this person is usually answered in, English for someone new', async () => {
  const fresh = setup();
  await fresh.voice.handle(msg(), fresh.next);
  assert.equal(fresh.transcriber.calls[0].lang, 'en');

  const s = setup({ hash: (sender) => `h:${sender}` });
  const { member } = createHomeFor(s.db, { senderHash: `h:${SENDER}`, lang: 'de' });
  await s.voice.handle(msg(), s.next);
  assert.equal(s.transcriber.calls[0].lang, 'de', 'the language they last wrote in');
  assert.equal(setMemberPreferredLang(s.db, member.id, 'fr').ok, true);
  await s.voice.handle(msg({ media: [voicePart('a2')] }), s.next);
  assert.equal(s.transcriber.calls[1].lang, 'fr', 'the language the owner set comes first');
});

test('typed text and a voice message in the same batch are joined (typed first); a photo stays', async () => {
  const s = setup();
  await s.voice.handle(msg({ text: 'Also the hammer', media: [photo(), voicePart()] }), s.next);
  assert.equal(s.seen[0].text, 'Also the hammer\nThe scissors are in the kitchen drawer.');
  assert.deepEqual(s.seen[0].media.map((m) => m.id), ['p1']);

  const s2 = setup();
  await s2.voice.handle(msg({ media: [voicePart(), photo('p9')] }), s2.next);
  assert.equal(s2.seen[0].text, 'The scissors are in the kitchen drawer.', 'a photo with a spoken caption');
  assert.deepEqual(s2.seen[0].media.map((m) => m.id), ['p9']);
});

test('a message without audio goes straight to the agent, untouched, and nothing is started', async () => {
  const s = setup();
  const typed = msg({ text: 'where are the scissors', media: [photo()] });
  const out = await s.voice.handle(typed, s.next);
  assert.equal(out, s.reply);
  assert.equal(s.seen[0], typed, 'the same message object');
  assert.equal(s.transcriber.calls.length, 0);
  assert.equal(s.downloads.length, 0);
  s.voice.prefetch(typed);
  assert.equal(s.transcriber.calls.length, 0);
  assert.deepEqual(s.logs, []);
});

test('prefetch starts the work at once; handle uses the same job, so the audio is processed once', async () => {
  const s = setup();
  const m = msg();
  s.voice.prefetch(m);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.transcriber.calls.length, 1, 'started before the batch is handled');
  const merged = { ...m, text: '', media: [...m.media] }; // the batch builds a new message from the same parts
  await s.voice.handle(merged, s.next);
  assert.equal(s.transcriber.calls.length, 1);
  assert.equal(s.downloads.length, 1);
  assert.equal(s.seen[0].text, 'The scissors are in the kitchen drawer.');
});

test('two voice messages in one batch: two jobs, texts in arrival order; more than the limit is "too long"', async () => {
  let n = 0;
  const s = setup({ transcriber: fakeTranscriber({ behave: async () => ({ text: `part ${++n}`, audioSeconds: 2, proof: {} }) }) });
  await s.voice.handle(msg({ media: [voicePart('a1'), voicePart('a2')] }), s.next);
  assert.equal(s.transcriber.calls.length, 2);
  assert.match(s.seen[0].text, /^part \d\npart \d$/);

  assert.equal(MAX_AUDIO_PARTS, 3);
  const s2 = setup();
  const out = await s2.voice.handle(msg({ media: [1, 2, 3, 4].map((i) => voicePart(`a${i}`)) }), s2.next);
  assert.equal(s2.transcriber.calls.length, 3, 'the fourth is not started');
  assert.ok(out.parts[0].value.endsWith(voiceLine('tooLong', 'en')), 'the person is told about the part that was left out');
});

// ---- when it cannot work: one honest line, never silence, never the help text ----

const MIC = { en: /microphone key/, ar: /الميكروفون/, de: /Mikrofontaste/, es: /tecla del micrófono/, fr: /touche micro/ };

test('the fixed lines: five languages, all say what to do instead, no long dash, none is the help text', () => {
  for (const [name, entry] of Object.entries(VOICE_COPY)) {
    for (const lang of SUPPORTED_LANGS) {
      const line = entry[lang];
      assert.equal(typeof line, 'string', `${name} ${lang}`);
      assert.ok(line.length > 40 && line.length < 400, `${name} ${lang} is short`);
      assert.equal(/[\u2013\u2014]/.test(line), false, `${name} ${lang} has no long dash`);
      assert.equal(/JOIN/.test(line), false, `${name} ${lang} is not the help text`);
      if (name !== 'typeYes' && name !== 'typeYesJoin') assert.match(line, MIC[lang], `${name} ${lang} names the microphone key of the keyboard`);
    }
    assert.equal(new Set(SUPPORTED_LANGS.map((l) => entry[l])).size, 5, `${name} is really translated`);
  }
  assert.match(VOICE_COPY.typeYes.en, /type YES/);
  assert.match(VOICE_COPY.typeYes.de, /JA/);
  assert.match(VOICE_COPY.typeYes.es, /SÍ/);
  assert.match(VOICE_COPY.typeYes.fr, /OUI/);
  assert.match(VOICE_COPY.typeYes.ar, /نعم/);
  assert.equal(voiceLine('unavailable', 'xx'), VOICE_COPY.unavailable.en, 'a language without a copy falls back to English');
  for (const lang of SUPPORTED_LANGS) assert.notEqual(voiceLine('unavailable', lang), COPY.help[lang]?.('X'));
});

async function onlyLine(s, m = msg()) {
  const before = s.seen.length;
  const out = await s.voice.handle(m, s.next);
  assert.equal(s.seen.length, before, 'the agent is not called for a voice message that gave nothing');
  return out;
}

test('off: no key or snapshot is the "can\'t right now" line, and no download, no VM', async () => {
  const s = setup({ transcriber: fakeTranscriber({ configured: false }) });
  assert.equal(s.voice.enabled(), false);
  assert.ok(isOnly(await onlyLine(s), VOICE_COPY.unavailable.en));
  assert.equal(s.downloads.length, 0);
  assert.equal(s.transcriber.calls.length, 0);
  assert.match(s.logs.join('\n'), /^\[voice\] who=u_[0-9a-f]{10} skipped reason=off ms=\d+$/);
});

test('nothing heard (silence, noise, doubtful text): its own line', async () => {
  const s = setup({ transcriber: fakeTranscriber({ text: '' }) });
  assert.ok(isOnly(await onlyLine(s), VOICE_COPY.nothingHeard.en));
  assert.match(s.logs.join('\n'), /^\[voice\] who=u_[0-9a-f]{10} nothing ms=\d+ audio=3\.2s len=0 /);
});

test('too long: by the size it reports, by the download, or by the length the model measured', async () => {
  const big = setup();
  assert.ok(isOnly(await onlyLine(big, msg({ media: [voicePart('a1', { size: MAX_AUDIO_BYTES + 1 })] })), VOICE_COPY.tooLong.en));
  assert.equal(big.downloads.length, 0, 'refused before any download');

  const cut = setup({ download: async () => Promise.reject(Object.assign(new Error('too big'), { code: 'TOO_LARGE' })) });
  assert.ok(isOnly(await onlyLine(cut), VOICE_COPY.tooLong.en));
  assert.equal(cut.transcriber.calls.length, 0);

  const long = setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('TOO_LONG', 'x')) }) });
  assert.ok(isOnly(await onlyLine(long), VOICE_COPY.tooLong.en));
});

test('every other failure is the "can\'t right now" line: download, not audio, busy, timeout, failure', async () => {
  const cases = {
    download: setup({ download: async () => Promise.reject(Object.assign(new Error('x'), { code: 'DOWNLOAD_FAILED' })) }),
    'bad url': setup({ download: async () => Promise.reject(Object.assign(new Error('x'), { code: 'BAD_URL' })) }),
    'a picture, not audio': setup({ download: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(40).fill(1)]) }),
    busy: setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('BUSY', 'x')) }) }),
    timeout: setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('TIMEOUT', 'x')) }) }),
    failed: setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('FAILED', 'x')) }) }),
    'a surprise': setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new TypeError('x')) }) }),
    'key gone': setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('NOT_CONFIGURED', 'x')) }) }),
  };
  for (const [name, s] of Object.entries(cases)) {
    assert.ok(isOnly(await onlyLine(s), VOICE_COPY.unavailable.en), name);
  }
  assert.equal(cases['a picture, not audio'].transcriber.calls.length, 0, 'no VM is started for something that is not audio');
});

test('the line is in the language of the typed text, else English', async () => {
  const s = setup({ transcriber: fakeTranscriber({ configured: false }) });
  const german = await s.voice.handle(msg({ text: 'Wo ist die Schere und der Hammer, bitte?' }), async (m) => ({ parts: [{ type: 'text', value: `Antwort auf: ${m.text}` }], summary: 'a' }));
  assert.equal(german.parts[0].value, `Antwort auf: Wo ist die Schere und der Hammer, bitte?\n\n${VOICE_COPY.unavailable.de}`);
  assert.ok(isOnly(await s.voice.handle(msg(), s.next), VOICE_COPY.unavailable.en));
});

test('with typed text or a photo in the same batch that part is answered as usual and the line follows the answer', async () => {
  const s = setup({ transcriber: fakeTranscriber({ text: '' }) });
  const out = await s.voice.handle(msg({ text: 'scissors in the kitchen drawer', media: [photo(), voicePart()] }), s.next);
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].text, 'scissors in the kitchen drawer');
  assert.deepEqual(s.seen[0].media.map((m) => m.id), ['p1']);
  assert.equal(out.parts[0].value, `Saved in the kitchen drawer.\n\n${VOICE_COPY.nothingHeard.en}`);
  assert.equal(out.parts[1].attachment_id, 'att_1', 'the media parts stay behind the text');
  assert.equal(out.summary, `Saved in the kitchen drawer.\n\n${VOICE_COPY.nothingHeard.en}`);
  assert.equal(s.reply.parts[0].value, 'Saved in the kitchen drawer.', 'the agent\'s own reply object is not changed');

  const photoOnly = setup({ transcriber: fakeTranscriber({ configured: false }) });
  const out2 = await photoOnly.voice.handle(msg({ media: [photo(), voicePart()] }), photoOnly.next);
  assert.equal(photoOnly.seen[0].media.length, 1);
  assert.ok(out2.parts[0].value.endsWith(VOICE_COPY.unavailable.en));

  // an agent with no reply never leaves the person with nothing
  const quiet = await setup({ transcriber: fakeTranscriber({ configured: false }) }).voice.handle(msg({ text: 'hi there' }), async () => null);
  assert.equal(quiet.parts[0].value, VOICE_COPY.unavailable.en);
});

test('one voice message heard and one not: the heard one is used and the other is mentioned', async () => {
  let n = 0;
  const s = setup({ transcriber: fakeTranscriber({ behave: async () => ({ text: ++n === 1 ? 'keys in the bowl' : '', audioSeconds: 2, proof: {} }) }) });
  const out = await s.voice.handle(msg({ media: [voicePart('a1'), voicePart('a2')] }), s.next);
  assert.equal(s.seen[0].text, 'keys in the bowl');
  assert.ok(out.parts[0].value.endsWith(VOICE_COPY.nothingHeard.en));
});

// ---- limits ----

test('limits: a sender has a daily number of voice messages, the whole app has one too, both given back when no VM ran', async () => {
  assert.equal(VOICE_PER_SENDER_DAILY, 30);
  assert.equal(DEFAULT_VOICE_DAILY_CAP, 200);

  const s = setup({ senderCap: 2 });
  for (let i = 0; i < 2; i++) await s.voice.handle(msg({ media: [voicePart(`a${i}`)] }), s.next);
  const third = await onlyLine(s, msg({ media: [voicePart('a9')] }));
  assert.ok(isOnly(third, VOICE_COPY.unavailable.en), 'the third of the day is not transcribed');
  assert.equal(s.transcriber.calls.length, 2);
  assert.match(s.logs.at(-1), /skipped reason=limit/);
  // another sender is not affected
  await s.voice.handle(msg({ sender: OTHER, media: [voicePart('b1')] }), s.next);
  assert.equal(s.transcriber.calls.length, 3);

  const app = setup({ dailyCap: 2 });
  await app.voice.handle(msg({ sender: SENDER, media: [voicePart('a1')] }), app.next);
  await app.voice.handle(msg({ sender: OTHER, media: [voicePart('b1')] }), app.next);
  assert.ok(isOnly(await onlyLine(app, msg({ sender: '+14155550103', media: [voicePart('c1')] })), VOICE_COPY.unavailable.en));
  assert.equal(app.transcriber.calls.length, 2);
  // the refused one took nothing from that sender's own count
  const again = setup({ dailyCap: 1, senderCap: 1 });
  await again.voice.handle(msg({ media: [voicePart('a1')] }), again.next);
  await again.voice.handle(msg({ sender: OTHER, media: [voicePart('b1')] }), again.next);
  assert.equal(again.transcriber.calls.length, 1);
});

test('limits: a voice message that never reached a VM (download failed, not audio, busy) is given back', async () => {
  for (const make of [
    () => setup({ senderCap: 1, download: async () => Promise.reject(new Error('down')) }),
    () => setup({ senderCap: 1, download: async () => new Uint8Array(40).fill(7) }),
    () => setup({ senderCap: 1, transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('BUSY', 'x')) }) }),
  ]) {
    const s = make();
    await onlyLine(s, msg({ media: [voicePart('a1')] }));
    await onlyLine(s, msg({ media: [voicePart('a2')] })); // with a cap of 1 this would be "limit" if the first had been kept
    assert.doesNotMatch(s.logs.join('\n'), /reason=limit/);
  }
  // a VM that ran and failed or timed out was paid for
  const paid = setup({ senderCap: 1, transcriber: fakeTranscriber({ behave: async () => Promise.reject(new LuxorError('FAILED', 'x')) }) });
  await onlyLine(paid, msg({ media: [voicePart('a1')] }));
  await onlyLine(paid, msg({ media: [voicePart('a2')] }));
  assert.match(paid.logs.at(-1), /reason=limit/);
});

test('limits: the day rolls over, and LUXOR_VOICE_DAILY_CAP sets the app cap (0 means off, junk means the default)', async () => {
  const clock = { t: Date.parse('2026-12-15T10:00:00Z') };
  const s = setup({ senderCap: 1, now: () => clock.t });
  await s.voice.handle(msg({ media: [voicePart('a1')] }), s.next);
  assert.ok(isOnly(await onlyLine(s, msg({ media: [voicePart('a2')] })), VOICE_COPY.unavailable.en));
  clock.t += 24 * 60 * 60 * 1000;
  await s.voice.handle(msg({ media: [voicePart('a3')] }), s.next);
  assert.equal(s.transcriber.calls.length, 2);

  const off = createVoice({ transcriber: fakeTranscriber(), db: openDb(':memory:'), env: { LUXOR_VOICE_DAILY_CAP: '0' }, log: () => {}, download: async () => m4aBytes() });
  const zero = await off.handle(msg(), async () => assert.fail('not called'));
  assert.equal(zero.parts[0].value, VOICE_COPY.unavailable.en);

  const one = createVoice({ transcriber: fakeTranscriber(), db: openDb(':memory:'), env: { LUXOR_VOICE_DAILY_CAP: '1' }, log: () => {}, download: async () => m4aBytes() });
  await one.handle(msg({ media: [voicePart('a1')] }), async () => ({ parts: [{ type: 'text', value: 'x' }], summary: 'x' }));
  const second = await one.handle(msg({ sender: OTHER, media: [voicePart('b1')] }), async () => assert.fail('not called'));
  assert.equal(second.parts[0].value, VOICE_COPY.unavailable.en);

  const junk = createVoice({ transcriber: fakeTranscriber(), db: openDb(':memory:'), env: { LUXOR_VOICE_DAILY_CAP: 'lots' }, log: () => {}, download: async () => m4aBytes() });
  const ok = await junk.handle(msg(), async () => ({ parts: [{ type: 'text', value: 'x' }], summary: 'x' }));
  assert.equal(ok.parts[0].value, 'x');
});

// ---- the audio and the logs ----

test('log lines hold the pseudonym, milliseconds and lengths only: never the transcript, never a number', async () => {
  const s = setup();
  await s.voice.handle(msg({ text: 'call me', media: [voicePart()] }), s.next);
  const failing = setup({ transcriber: fakeTranscriber({ behave: async () => Promise.reject(Object.assign(new LuxorError('FAILED', `SECRET ${SENDER}`), { step: 'transcribe' })) }) });
  await failing.voice.handle(msg(), failing.next);
  const all = [...s.logs, ...failing.logs].join('\n');
  assert.match(s.logs[0], new RegExp(`^\\[voice\\] who=u_[0-9a-f]{10} ok ms=\\d+ audio=3\\.2s len=${'The scissors are in the kitchen drawer.'.length} ready=400ms run=2000ms$`));
  for (const leak of ['scissors', 'kitchen', 'drawer', SENDER, '4155550101', 'SECRET', 'cdn.linqapp.com', 'a1.m4a']) assert.ok(!all.includes(leak), `the log must not contain "${leak}"`);
});

test('the audio is not written anywhere: nothing from node:fs is imported by the voice files', async () => {
  const { readFile } = await import('node:fs/promises');
  const voice = await readFile(new URL('../src/voice.js', import.meta.url), 'utf8');
  assert.doesNotMatch(voice, /node:fs|writeFile|createWriteStream|appendFile|saveInbound/);
  const luxorVoice = await readFile(new URL('../src/luxor-voice.js', import.meta.url), 'utf8');
  assert.doesNotMatch(luxorVoice, /writeFileSync|createWriteStream|appendFile|node:fs\/promises/, 'only the script itself is read, never anything written');
});

// ---- what counts as audio ----

test('isAudioPart: an audio mime type, or an audio file name when the type says nothing; never a photo or a video', () => {
  for (const mime of ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/mpeg', 'audio/x-caf', 'audio/wav', 'AUDIO/MP4', 'audio/aac; codecs=mp4a']) assert.equal(isAudioPart({ mime }), true, mime);
  for (const filename of ['Voice memo.m4a', 'a.CAF', 'a.mp3', 'x.wav', 'x.opus']) {
    assert.equal(isAudioPart({ filename }), true, filename);
    assert.equal(isAudioPart({ mime: 'application/octet-stream', filename }), true, filename);
  }
  for (const part of [{ mime: 'image/jpeg', filename: 'a.jpg' }, { mime: 'video/mp4', filename: 'a.m4a' }, { mime: 'application/pdf' }, { filename: 'a.jpg' }, {}, null, undefined]) assert.equal(isAudioPart(part), false, JSON.stringify(part));
});

test('looksLikeAudio: the first bytes of the real audio containers, and not a picture, a PDF or text', () => {
  const head = (size, fill = 0x11) => Buffer.alloc(size, fill);
  const ftyp = (brand) => {
    const b = head(64);
    b.writeUInt32BE(24, 0);
    b.write(`ftyp${brand}`, 4, 'latin1');
    return b;
  };
  assert.equal(looksLikeAudio(ftyp('M4A ')), true);
  assert.equal(looksLikeAudio(ftyp('mp42')), true);
  assert.equal(looksLikeAudio(ftyp('isom')), true);
  assert.equal(looksLikeAudio(ftyp('heic')), false, 'a photo in the same family of files');
  assert.equal(looksLikeAudio(ftyp('avif')), false);
  const at = (s, offset = 0) => {
    const b = head(64);
    b.write(s, offset, 'latin1');
    return b;
  };
  assert.equal(looksLikeAudio(at('caff')), true);
  assert.equal(looksLikeAudio(at('OggS')), true);
  assert.equal(looksLikeAudio(at('fLaC')), true);
  assert.equal(looksLikeAudio(at('ID3')), true);
  assert.equal(looksLikeAudio(at('#!AMR\n')), true);
  const wav = at('RIFF');
  wav.write('WAVE', 8, 'latin1');
  assert.equal(looksLikeAudio(wav), true);
  const webp = at('RIFF');
  webp.write('WEBP', 8, 'latin1');
  assert.equal(looksLikeAudio(webp), false);
  assert.equal(looksLikeAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00, ...new Array(20).fill(0)])), true, 'an MP3 frame');
  for (const bad of [Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(20).fill(0)]), at('\x89PNG\r\n\x1a\n'), at('%PDF-1.7'), at('<html>'), Buffer.alloc(0), Buffer.alloc(4), null]) {
    assert.equal(looksLikeAudio(bad), false);
  }
});

// ---- the download is the photo download ----

test('the default download is the one photos use: https only, the same size cap, nothing but the bytes kept', async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  let headers = {};
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(m4aBytes(), { status: 200, headers });
  };
  try {
    const transcriber = fakeTranscriber();
    const voice = createVoice({ transcriber, db: openDb(':memory:'), env: {}, log: () => {} });
    const next = async (m) => ({ parts: [{ type: 'text', value: m.text }], summary: m.text });

    const ok = await voice.handle(msg({ media: [voicePart('a1', { url: 'https://cdn.linqapp.com/voice/a1.m4a?signature=x' })] }), next);
    assert.equal(ok.parts[0].value, 'The scissors are in the kitchen drawer.');
    assert.deepEqual(asked, ['https://cdn.linqapp.com/voice/a1.m4a?signature=x']);
    assert.deepEqual([...transcriber.calls[0].audio], [...m4aBytes()]);

    const plain = await voice.handle(msg({ media: [voicePart('a2', { url: 'http://cdn.linqapp.com/a2.m4a' })] }), next);
    assert.equal(plain.parts[0].value, VOICE_COPY.unavailable.en, 'a plain http address is refused');
    assert.equal(asked.length, 1, 'and never fetched');

    headers = { 'content-length': String(MAX_AUDIO_BYTES + 1) };
    const big = await voice.handle(msg({ media: [voicePart('a3')] }), next);
    assert.equal(big.parts[0].value, VOICE_COPY.tooLong.en, 'a file over the cap is "too long"');
    assert.equal(transcriber.calls.length, 1, 'and no VM is started for it');
  } finally {
    globalThis.fetch = realFetch;
  }
});
