// The voice transcriber (src/luxor-voice.js) against a fake Luxor client: no network, no key, no model.
// What the real model does with silence and noise is checked with the real thing (docs/LUXOR.md); here the
// judgement of its numbers is tested with the numbers it really gave.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { LuxorError } from '../src/luxor.js';
import {
  createVoiceTranscriber,
  DEFAULT_VOICE_TIMEOUT_MS,
  DOUBT,
  isDoubtful,
  judgeFile,
  MAX_AUDIO_SECONDS,
  parseScriptOutput,
  transcribeScript,
  VOICE_INSTALL_SCRIPT,
  VOICE_JOB_DIR,
  VOICE_MODEL_DIR,
  VOICE_PYTHON,
  VOICE_RESOURCES,
  voiceSnapshotId,
} from '../src/luxor-voice.js';
import { deferred, manualClock } from './luxor-fake.mjs';
import { fakeVoiceLuxor, fileResult, m4aBytes, NOISE_INVENTION, scriptJson, segment, SILENCE_INVENTION } from './voice-fake.mjs';

const ENV = { LUXOR_VOICE_SNAPSHOT_ID: 'snap_voice_1' };
const AUDIO = m4aBytes(200);
const quiet = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};
function transcriber(client, extra = {}) {
  const { lines, log } = quiet();
  return { t: createVoiceTranscriber({ client, env: ENV, log, ...extra }), lines };
}

test('a transcription from the voice snapshot: one session, the script and the audio in the job folder, the text, the real proof, the session closed', async () => {
  const client = fakeVoiceLuxor({ files: [fileResult([segment('Where are the scissors?'), segment('They are in the kitchen drawer.')], { duration: 4.1, language: 'en' })] });
  const { t, lines } = transcriber(client);
  const out = await t.transcribe({ audio: AUDIO });

  assert.equal(out.text, 'Where are the scissors? They are in the kitchen drawer.');
  assert.equal(out.language, 'en');
  assert.equal(out.audioSeconds, 4.1);
  assert.equal(out.kept, 2);
  assert.equal(out.dropped, 0);
  assert.equal(out.proof.sessionId, 'sbx_test_1');
  assert.equal(out.proof.runMs, 2300);
  assert.equal(out.proof.loadMs, 790);

  // the session starts from the voice snapshot, with a name, tags and a hard time limit; a snapshot keeps its own size
  assert.equal(client.created.length, 1);
  const options = client.created[0];
  assert.equal(options.snapshotId, 'snap_voice_1');
  assert.equal(options.cpuCores, undefined);
  assert.match(options.name, /^voice-[0-9a-f]{8}$/);
  assert.deepEqual(options.tags, ['wheres-it', 'voice']);
  assert.equal(options.allowOutbound, false, 'the VM that hears the audio has no outbound network');
  assert.ok(options.maxDurationMs > DEFAULT_VOICE_TIMEOUT_MS, 'the VM ends by itself even when it cannot be closed');

  // the script and the audio went in, byte for byte, and the one command runs the script on the audio
  const written = Object.fromEntries(client.writes.map((w) => [w.path, w.data]));
  assert.deepEqual(Object.keys(written).sort(), [`${VOICE_JOB_DIR}/audio.bin`, `${VOICE_JOB_DIR}/transcribe.py`]);
  assert.deepEqual([...written[`${VOICE_JOB_DIR}/audio.bin`]], [...AUDIO]);
  assert.equal(written[`${VOICE_JOB_DIR}/transcribe.py`], transcribeScript());
  assert.equal(client.exec.length, 1);
  const { command, args, timeoutMs } = client.exec[0];
  assert.equal(command, 'bash');
  assert.equal(args[0], '-c');
  assert.equal(args[1], `cd ${VOICE_JOB_DIR} && HF_HUB_OFFLINE=1 ${VOICE_PYTHON} transcribe.py ${VOICE_MODEL_DIR} ${MAX_AUDIO_SECONDS} en,ar,de,es,fr en audio.bin`);
  assert.ok(timeoutMs > 0 && timeoutMs <= DEFAULT_VOICE_TIMEOUT_MS);

  // closed, and the place is free again
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.deepEqual(t.load(), { active: 0, waiting: 0 });

  // the one log line holds ids and numbers, never the audio and never the text
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[luxor\] voice ok session=sbx_test_1 ready=\d+ms load=790ms run=2300ms total=\d+ms audio=4\.1s len=\d+ kept=2 dropped=0 lang=en heard=en\/0\.99$/);
  assert.doesNotMatch(lines.join('\n'), /scissors|kitchen/);
});

test('the person\'s language goes to the script as a hint: only a language the bot speaks, anything else is English', async () => {
  for (const [lang, sent] of [['de', 'de'], ['AR', 'ar'], ['fr-CA', 'fr'], ['it', 'en'], [null, 'en'], [undefined, 'en'], ['de; rm -rf /', 'en'], [7, 'en']]) {
    const client = fakeVoiceLuxor();
    const { t } = transcriber(client);
    await t.transcribe({ audio: AUDIO, lang });
    assert.ok(client.exec[0].args[1].endsWith(` ${MAX_AUDIO_SECONDS} en,ar,de,es,fr ${sent} audio.bin`), `${lang} -> ${client.exec[0].args[1]}`);
  }
});

test('the voice VM is the speech model at the size the snapshot was taken with: 4 cores and 4 GB', () => {
  assert.deepEqual({ ...VOICE_RESOURCES }, { cpuCores: 4, memoryMb: 4096, diskSizeGb: 10 });
});

test('the script settings that matter are in the script: voice filter, one pass, 4 threads, int8, a wide search for short clips only', () => {
  const script = transcribeScript();
  for (const needle of ['vad_filter=True', 'temperature=0.0', 'condition_on_previous_text=False', 'cpu_threads=4', 'compute_type="int8"', 'beam_size=5 if short else 1', 'local_files_only=True']) {
    assert.ok(script.includes(needle), needle);
  }
  assert.doesNotMatch(script, /[\u2013\u2014]/, 'no em or en dash');
});

test('the install script is wheels only from the pinned file, pins the model files, and does not touch the audio', async () => {
  assert.match(VOICE_INSTALL_SCRIPT, /--only-binary=:all:/);
  assert.match(VOICE_INSTALL_SCRIPT, /-r \/home\/tenki\/voice\/requirements\.txt/);
  assert.match(VOICE_INSTALL_SCRIPT, /revision='[0-9a-f]{40}'/);
  assert.match(VOICE_INSTALL_SCRIPT, /download_model\('small'/);
  const requirements = await readFile(new URL('../scripts/voice-requirements.txt', import.meta.url), 'utf8');
  const lines = requirements.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  assert.ok(lines.length >= 10);
  for (const line of lines) assert.match(line, /^[A-Za-z0-9_.-]+==\d+(?:\.\d+)*$/, `${line} is pinned to one exact version`);
  assert.ok(lines.includes('faster-whisper==1.2.1'));
  assert.ok(lines.some((l) => /^av==15\./.test(l)), 'av is held below the release that breaks the decoder');
});

// ---- what silence and noise give, and what is made of it ----

test('silence and noise: the invented sentences are dropped, the answer is "nothing heard" (empty text)', async () => {
  for (const [name, segments] of [
    ['a sentence on silence (no-speech 0.94)', [SILENCE_INVENTION]],
    ['the repeated characters on white noise', [NOISE_INVENTION]],
    ['no sentence at all (the voice filter removed everything)', []],
    ['only a music note', [segment('♪')]],
    ['only an annotation', [segment('[Music]'), segment('(laughs)')]],
    ['subtitle credits', [segment('Subtitles by the Amara.org community')]],
    ['thanks for watching', [segment('Thanks for watching!')]],
  ]) {
    const client = fakeVoiceLuxor({ files: [fileResult(segments)] });
    const out = await transcriber(client).t.transcribe({ audio: AUDIO });
    assert.equal(out.text, '', name);
    assert.deepEqual(client.closed, ['sbx_test_1'], name);
  }
});

test('isDoubtful: each of the model numbers alone makes a sentence doubtful, a confident one is kept', () => {
  assert.equal(isDoubtful(segment('Box seven is in the garage.')), false);
  assert.equal(isDoubtful(segment('Hello there', { noSpeechProb: DOUBT.noSpeechProb + 0.01 })), true, 'the model thinks nobody speaks');
  assert.equal(isDoubtful(segment('Hello there', { noSpeechProb: DOUBT.noSpeechProb })), false, 'exactly at the line is still kept');
  assert.equal(isDoubtful(segment('Hello there', { avgLogprob: DOUBT.avgLogprob - 0.01 })), true, 'the model is not sure of its words');
  assert.equal(isDoubtful(segment('Hello there', { avgLogprob: DOUBT.avgLogprob })), false);
  assert.equal(isDoubtful(segment('la la la la la', { compressionRatio: DOUBT.compressionRatio + 0.1 })), true, 'the same sounds over and over');
  assert.equal(isDoubtful(segment('   ')), true);
  assert.equal(isDoubtful(segment('...')), true);
  assert.equal(isDoubtful(segment('')), true);
  assert.equal(isDoubtful({}), true);
  // real speech in the five languages is kept
  for (const text of ['I put the passports in the top drawer.', 'Die Schere liegt in der Küchenschublade.', 'Las tijeras están en el cajón.', 'Les ciseaux sont dans le tiroir.', 'المقص في درج المطبخ.', '42']) {
    assert.equal(isDoubtful(segment(text)), false, text);
  }
});

test('judgeFile: the real numbers of real clips. Speech is kept, an invention next to it is dropped, too long is refused', () => {
  const speech = judgeFile(fileResult([segment('Hey, I lent the drill to Sam yesterday.', { avgLogprob: -0.237, noSpeechProb: 0 }), segment('Where did we put the spare keys?', { avgLogprob: -0.237 })], { duration: 5.86 }));
  assert.equal(speech.text, 'Hey, I lent the drill to Sam yesterday. Where did we put the spare keys?');
  assert.equal(speech.tooLong, false);
  assert.equal(speech.kept, 2);

  const mixed = judgeFile(fileResult([segment('Put the box in the garage.'), SILENCE_INVENTION, NOISE_INVENTION]));
  assert.equal(mixed.text, 'Put the box in the garage.');
  assert.equal(mixed.kept, 1);
  assert.equal(mixed.dropped, 2);

  assert.equal(judgeFile(fileResult([], { tooLong: true, duration: 90 })).tooLong, true);
  assert.equal(judgeFile(fileResult([segment('hi')], { duration: MAX_AUDIO_SECONDS + 1 })).tooLong, true, 'also when only the duration says so');
  assert.equal(judgeFile(fileResult([segment('hi')], { duration: MAX_AUDIO_SECONDS })).tooLong, false);

  // a very long answer is cut, spaces are tidied, odd input does not throw
  assert.equal(judgeFile(fileResult([segment('a'.repeat(5000))])).text.length, 2000);
  assert.equal(judgeFile(fileResult([segment('  two   spaced \n words ')])).text, 'two spaced words');
  assert.equal(judgeFile(null).text, '');
  assert.equal(judgeFile({ segments: 'nope' }).text, '');
});

test('parseScriptOutput: the json line is found among other lines, anything else is null', () => {
  assert.deepEqual(parseScriptOutput('warning: something\n{"ok": true, "files": []}\n'), { ok: true, files: [] });
  assert.deepEqual(parseScriptOutput('{"ok": false, "error": "ValueError"}'), { ok: false, error: 'ValueError' });
  for (const bad of ['', 'no json', '{"x": 1}', '[1,2]', null, undefined]) assert.equal(parseScriptOutput(bad), null);
});

// ---- failures: typed, and the VM is always closed ----

test('too long: more than a minute of speech is TOO_LONG, and the VM is closed', async () => {
  const client = fakeVoiceLuxor({ files: [fileResult([], { tooLong: true, duration: 95 })] });
  const { t, lines } = transcriber(client);
  await assert.rejects(t.transcribe({ audio: AUDIO }), (err) => err instanceof LuxorError && err.code === 'TOO_LONG');
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.match(lines.at(-1), /^\[luxor\] voice too long session=sbx_test_1 audio=95s total=\d+ms$/);
});

test('a failing script is FAILED with only the kind of failure, and the VM is closed', async () => {
  const client = fakeVoiceLuxor({ exec: () => ({ status: 'FAILED', exitCode: 2, stdout: new TextEncoder().encode('{"ok": false, "error": "RuntimeError"}\n'), stderr: new TextEncoder().encode('Traceback: /home/tenki/voice-job/audio.bin could not be read') }) });
  const { t, lines } = transcriber(client);
  await assert.rejects(t.transcribe({ audio: AUDIO }), (err) => {
    assert.equal(err.code, 'FAILED');
    assert.equal(err.step, 'transcribe');
    assert.match(err.message, /RuntimeError/);
    return true;
  });
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.match(lines.at(-1), /^\[luxor\] voice failed code=FAILED step=transcribe err=LuxorError$/);
  assert.doesNotMatch(lines.join('\n'), /Traceback|audio\.bin/, 'no command output in the log');
});

test('a success that is not the expected json is FAILED, never a made-up text', async () => {
  for (const stdout of ['', 'hello', '{"ok": true}', '{"ok": true, "files": []}', '{"ok": true, "files": [null]}']) {
    const client = fakeVoiceLuxor({ exec: () => ({ stdout: new TextEncoder().encode(stdout) }) });
    await assert.rejects(transcriber(client).t.transcribe({ audio: AUDIO }), { code: 'FAILED' }, stdout);
    assert.deepEqual(client.closed, ['sbx_test_1']);
  }
});

test('a command that ran out of time in the sandbox is a TIMEOUT, and the VM is closed', async () => {
  const client = fakeVoiceLuxor({ exec: () => ({ status: 'TIMED_OUT', exitCode: 124 }) });
  await assert.rejects(transcriber(client).t.transcribe({ audio: AUDIO }), { code: 'TIMEOUT', step: 'transcribe' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('the deadline is checked between steps: a slow start is a TIMEOUT, nothing more is sent, the VM is closed', async () => {
  const clock = manualClock();
  const client = fakeVoiceLuxor();
  const slow = { ...client, create: async (o) => { const s = await client.create(o); clock.t += 30_000; return s; } };
  const { t } = transcriber(slow, { now: clock.now });
  await assert.rejects(t.transcribe({ audio: AUDIO, timeoutMs: 10_000 }), { code: 'TIMEOUT' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.equal(client.writes.length, 0);
  assert.equal(client.exec.length, 0);
});

test('an SDK error that is a timeout becomes TIMEOUT, an auth error NOT_CONFIGURED, anything else FAILED; each one closes the VM', async () => {
  const cases = [
    [Object.assign(new Error('x'), { name: 'CommandTimeoutError' }), 'TIMEOUT'],
    [Object.assign(new Error('x'), { name: 'InvalidAuthTokenError' }), 'NOT_CONFIGURED'],
    [new Error('boom'), 'FAILED'],
  ];
  for (const [error, code] of cases) {
    const client = fakeVoiceLuxor({ writeError: error });
    await assert.rejects(transcriber(client).t.transcribe({ audio: AUDIO }), { code });
    assert.deepEqual(client.closed, ['sbx_test_1'], code);
  }
});

test('when creating the VM fails there is nothing to close, and the place is free again', async () => {
  const client = fakeVoiceLuxor({ failCreate: Object.assign(new Error('quota'), { name: 'QuotaExceededError' }) });
  const { t } = transcriber(client);
  await assert.rejects(t.transcribe({ audio: AUDIO }), { code: 'FAILED', step: 'create' });
  assert.deepEqual(client.closed, []);
  assert.deepEqual(t.load(), { active: 0, waiting: 0 });
});

test('a close that fails never fails the job, and is logged without the message', async () => {
  const client = fakeVoiceLuxor({ closeError: Object.assign(new Error('secret detail'), { name: 'NetworkError' }) });
  const { t, lines } = transcriber(client);
  const out = await t.transcribe({ audio: AUDIO });
  assert.ok(out.text.length > 0, 'the text is still delivered');
  assert.match(lines.join('\n'), /could not close session sbx_test_1: NetworkError/);
  assert.doesNotMatch(lines.join('\n'), /secret detail/);
});

test('a hung sandbox call is cut off by the failsafe, and the VM is still closed when the call ends', async () => {
  const hang = deferred();
  const client = fakeVoiceLuxor({ exec: () => hang.promise });
  const { t } = transcriber(client, { graceMs: 30 });
  await assert.rejects(t.transcribe({ audio: AUDIO, timeoutMs: 20 }), { code: 'TIMEOUT' });
  hang.resolve({ status: 'SUCCEEDED', exitCode: 0, stdout: scriptJson([fileResult([segment('late')])]) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.closed, ['sbx_test_1'], 'the late job closes its own VM');
  assert.deepEqual(t.load(), { active: 0, waiting: 0 });
});

// ---- the slow job must not pile up VMs ----

test('concurrency: the VMs at once are limited, the next one waits a moment, and one that waits too long is refused as BUSY', async () => {
  const release = deferred();
  const client = fakeVoiceLuxor({ exec: () => release.promise.then(() => ({ stdout: scriptJson([fileResult([segment('ok')])]) })) });
  const { t } = transcriber(client, { maxConcurrent: 2, queueWaitMs: 40 });
  const a = t.transcribe({ audio: AUDIO });
  const b = t.transcribe({ audio: AUDIO });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(t.load(), { active: 2, waiting: 0 });
  assert.equal(client.created.length, 2);

  await assert.rejects(t.transcribe({ audio: AUDIO }), { code: 'BUSY' });
  assert.equal(client.created.length, 2, 'a refused job never starts a VM');

  release.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(t.load(), { active: 0, waiting: 0 });
  assert.equal(client.closed.length, 2);
});

test('the default is 3 VMs at once and a short wait (the home list keeps its own 2)', async () => {
  const release = deferred();
  const client = fakeVoiceLuxor({ exec: () => release.promise.then(() => ({ stdout: scriptJson([fileResult([segment('ok')])]) })) });
  const { t } = transcriber(client, { queueWaitMs: 30 });
  const running = [1, 2, 3].map(() => t.transcribe({ audio: AUDIO }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(t.load(), { active: 3, waiting: 0 });
  await assert.rejects(t.transcribe({ audio: AUDIO }), { code: 'BUSY' });
  release.resolve();
  await Promise.all(running);
});

// ---- not configured ----

test('not configured: no key, or no snapshot, or a snapshot id of the wrong shape means a typed error and no VM', async () => {
  const cases = [
    ['no key', { env: { LUXOR_VOICE_SNAPSHOT_ID: 'snap_x' } }],
    ['no snapshot', { env: { LUXOR_API_KEY: 'lx_test_key_not_real' } }],
    ['bad snapshot id', { env: { LUXOR_API_KEY: 'lx_test_key_not_real', LUXOR_VOICE_SNAPSHOT_ID: 'bad id with spaces' } }],
    ['a key of another shape', { env: { LUXOR_API_KEY: 'sk-nope', LUXOR_VOICE_SNAPSHOT_ID: 'snap_x' } }],
  ];
  for (const [name, { env }] of cases) {
    const { lines, log } = quiet();
    const t = createVoiceTranscriber({ env, log });
    assert.equal(t.configured(), false, name);
    await assert.rejects(t.transcribe({ audio: AUDIO }), (err) => err instanceof LuxorError && err.code === 'NOT_CONFIGURED', name);
    assert.deepEqual(lines, [], name);
  }
  assert.equal(createVoiceTranscriber({ env: { LUXOR_API_KEY: 'lx_test_key_not_real', LUXOR_VOICE_SNAPSHOT_ID: 'snap_x' }, log: () => {} }).configured(), true);
  assert.equal(createVoiceTranscriber({ client: fakeVoiceLuxor(), snapshotId: 'snap_x', env: {}, log: () => {} }).configured(), true, 'a client and a snapshot are enough (tests)');
  assert.equal(createVoiceTranscriber({ client: fakeVoiceLuxor(), env: {}, log: () => {} }).configured(), false, 'a client without a snapshot is not');
});

test('the snapshot id is read when a job starts, and an explicit one wins', async () => {
  const env = {};
  const client = fakeVoiceLuxor();
  const t = createVoiceTranscriber({ client, env, log: () => {} });
  assert.equal(t.configured(), false);
  env.LUXOR_VOICE_SNAPSHOT_ID = 'snap_late';
  assert.equal(t.configured(), true);
  await t.transcribe({ audio: AUDIO });
  assert.equal(client.created[0].snapshotId, 'snap_late');
  const client2 = fakeVoiceLuxor();
  await createVoiceTranscriber({ client: client2, snapshotId: 'snap_given', env: ENV, log: () => {} }).transcribe({ audio: AUDIO });
  assert.equal(client2.created[0].snapshotId, 'snap_given');
  assert.equal(voiceSnapshotId({ LUXOR_VOICE_SNAPSHOT_ID: ' snap_trim ' }), 'snap_trim');
  assert.equal(voiceSnapshotId({}), '');
});

test('bad input is refused before any VM is started', async () => {
  const client = fakeVoiceLuxor();
  const { t } = transcriber(client);
  for (const audio of [undefined, null, 'text, not bytes', new Uint8Array(0), [1, 2, 3]]) {
    await assert.rejects(t.transcribe({ audio }), { code: 'FAILED', step: 'input' });
  }
  assert.equal(client.created.length, 0, 'no VM, no credits');
});

test('the voice files hold no long dash, no brand word and no key-like value; the key is only read from the environment', async () => {
  const read = (...p) => readFile(new URL(['..', ...p].join('/'), import.meta.url), 'utf8');
  const word = new RegExp(['cl', 'aude'].join(''), 'i');
  for (const file of [['src', 'luxor-voice.js'], ['src', 'voice.js'], ['src', 'voice-transcribe.py'], ['scripts', 'luxor-voice-setup.mjs'], ['scripts', 'voice-requirements.txt']]) {
    const text = await read(...file);
    assert.equal(/[\u2013\u2014]/.test(text), false, file.join('/') + ' has no em or en dash');
    assert.equal(word.test(text), false, file.join('/') + ' has no brand word');
    assert.equal(/\b(?:lx|tk)_[A-Za-z0-9]{12,}/.test(text), false, file.join('/') + ' holds no key-like value');
  }
  const source = await read('src', 'luxor-voice.js');
  for (const line of source.split('\n').filter((l) => /LUXOR_API_KEY/.test(l))) assert.doesNotMatch(line, /console\.|log\(/, line.trim());
});
