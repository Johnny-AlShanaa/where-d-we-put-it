// Which language the speech model writes (src/voice-transcribe.py). The script only ever runs in the sandbox VM, so
// here its own code runs in a local Python with a fake model that answers with numbers the real one gave. Without a
// Python on the machine these tests are skipped.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('../src/voice-transcribe.py', import.meta.url));
const python = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['-c', 'import json'], { timeout: 20_000 }).status === 0);
const skip = python ? false : 'no Python on this machine';

const HARNESS = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("voice", sys.argv[1]); voice = importlib.util.module_from_spec(spec); spec.loader.exec_module(voice)
job = json.loads(sys.stdin.read())
fake, audio = types.ModuleType("faster_whisper"), types.ModuleType("faster_whisper.audio")
audio.decode_audio = lambda path, sampling_rate: [0.0] * int(job["seconds"] * sampling_rate)
sys.modules["faster_whisper"], sys.modules["faster_whisper.audio"] = fake, audio
calls = []
class Model:
    def transcribe(self, audio, language=None, beam_size=None, **rest):
        calls.append([language, beam_size])
        probs = [tuple(p) for p in job["probs"]]
        said = job["says"].get(language or probs[0][0])
        seg = [] if said is None else [types.SimpleNamespace(text=said[0], avg_logprob=said[1], no_speech_prob=0.003, compression_ratio=0.8, start=0.0, end=2.0)]
        info = types.SimpleNamespace(language=language or probs[0][0], language_probability=probs[0][1], all_language_probs=None if language else probs, duration_after_vad=job.get("speech", job["seconds"]))
        return iter(seg), info
out = voice.transcribe_file(Model(), "audio.bin", 60.0, ["en", "ar", "de", "es", "fr"], job["home"])
print(json.dumps({"out": out, "calls": calls}))
`;

function run(job) {
  const res = spawnSync(python, ['-c', HARNESS, SCRIPT], { input: JSON.stringify({ seconds: 2.26, home: 'en', ...job }), encoding: 'utf8', timeout: 20_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(res.status, 0, res.stderr);
  const { out, calls } = JSON.parse(res.stdout);
  return { ...out, calls, text: out.segments.map((s) => s.text).join(' ') };
}

// The numbers of a real two second question from an iPhone, spoken with an accent.
const ACCENT = { probs: [['fa', 0.714], ['en', 0.16], ['ar', 0.04]], says: { fa: ['nonsense', -1.049], en: ['Where is my passport?', -0.195], ar: ['nonsense', -0.9], de: ['nonsense', -0.9] } };

test('an English question heard as Persian is written in English, whatever the language of the home', { skip }, () => {
  for (const home of ['en', 'ar', 'de', 'fr']) {
    const r = run({ ...ACCENT, home });
    assert.equal(r.text, 'Where is my passport?', home);
    assert.equal(r.language, 'en');
    assert.equal(r.heardAs, 'fa');
    assert.deepEqual(r.calls, [[null, 5], ['en', 5]]);
  }
});

test('a language the bot speaks and the model is sure of stays, also in a home with another language', { skip }, () => {
  const r = run({ home: 'en', probs: [['de', 0.97], ['en', 0.01]], says: { de: ['Wo ist mein Pass?', -0.7], en: ['Where is my pass?', -0.3] } });
  assert.equal(r.text, 'Wo ist mein Pass?', 'no second language when the first one is certain, even with weak words');
  assert.deepEqual(r.calls, [[null, 5]]);
});

test('another language is kept only when the model has next to no doubt', { skip }, () => {
  const says = { it: ['Dove sono le chiavi?', -0.3], en: ['Where are the keys?', -0.5] };
  assert.equal(run({ probs: [['it', 0.98], ['es', 0.01]], says }).text, 'Dove sono le chiavi?');
  assert.equal(run({ probs: [['it', 0.6], ['en', 0.2], ['es', 0.1]], says }).text, 'Where are the keys?');
});

test('when the language is a close call the usual language of the person decides', { skip }, () => {
  const job = { probs: [['en', 0.5], ['de', 0.4]], says: { en: ['Where is the hammer?', -0.4], de: ['Wo ist der Hammer?', -0.3] } };
  assert.equal(run({ ...job, home: 'de' }).text, 'Wo ist der Hammer?');
  assert.equal(run({ ...job, home: 'en' }).text, 'Where is the hammer?');
});

test('weak words in an unsure language are tried once more in the usual language, and the surer text wins', { skip }, () => {
  const probs = [['ar', 0.75], ['en', 0.2]];
  const better = run({ probs, says: { ar: ['nonsense', -0.95], en: ['Undo that.', -0.5] } });
  assert.equal(better.text, 'Undo that.');
  assert.equal(better.language, 'en');
  assert.equal(better.tried, 2);
  const worse = run({ probs, says: { ar: ['first', -0.7], en: ['second', -0.9] } });
  assert.equal(worse.text, 'first');
  assert.equal(worse.language, 'ar');
});

test('no speech after the voice filter is no text, and no language is tried', { skip }, () => {
  const r = run({ speech: 0, probs: [['en', 0.334]], says: { en: ['you', -0.5] } });
  assert.deepEqual(r.segments, []);
  assert.equal(r.calls.length, 1);
});

test('a long clip is searched with beam 1 and one language only; over the limit nothing is transcribed', { skip }, () => {
  const long = run({ seconds: 45, probs: [['en', 0.8]], says: { en: ['The keys are in the hall.', -0.7] } });
  assert.deepEqual(long.calls, [[null, 1]]);
  const over = run({ seconds: 61, probs: [['en', 0.9]], says: {} });
  assert.equal(over.tooLong, true);
  assert.deepEqual(over.calls, []);
});
