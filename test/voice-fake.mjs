// Helpers for the voice tests: a fake Luxor client that answers the transcription command with canned
// measurements (what src/voice-transcribe.py would print), and audio-looking bytes. No network, no key, no model.
import { fakeLuxor } from './luxor-fake.mjs';

const enc = (s) => new TextEncoder().encode(s);

/** One sentence as the script reports it: sensible confident numbers unless overridden. */
export const segment = (text, extra = {}) => ({ text, avgLogprob: -0.2, noSpeechProb: 0.01, compressionRatio: 1.1, start: 0, end: 2, ...extra });

/** One file as the script reports it. */
export const fileResult = (segments, extra = {}) => ({ tooLong: false, duration: 4.0, language: 'en', heardAs: 'en', languageProb: 0.99, segments, ms: 2300, ...extra });

/** The script's stdout: one json line. */
export const scriptJson = (files, extra = {}) => enc(JSON.stringify({ ok: true, importMs: 90, loadMs: 700, files, ...extra }) + '\n');

/** The sentences a person can really be heard to say: the numbers of what the model gives on silence and on noise. */
export const SILENCE_INVENTION = segment('you', { avgLogprob: -0.54, noSpeechProb: 0.94, compressionRatio: 0.27 });
export const NOISE_INVENTION = segment('වවවවවවවව', { avgLogprob: -0.19, noSpeechProb: 0.83, compressionRatio: 20.8 });

/**
 * A fake Luxor client whose transcription command prints `files`. `exec` may replace the whole answer
 * ({status, exitCode, stdout, stderr}) or return a promise.
 */
export function fakeVoiceLuxor({ files = [fileResult([segment('The scissors are in the kitchen drawer.')])], exec, ...opts } = {}) {
  return fakeLuxor({
    ...opts,
    onExec: (script, info) => {
      if (script.includes('transcribe.py')) return exec ? exec(script, info) : { stdout: scriptJson(files) };
      return opts.onExec?.(script, info);
    },
  });
}

/** Bytes that look like an iPhone voice memo (an M4A file) to the quick check. */
export const m4aBytes = (size = 64) => {
  const buf = Buffer.alloc(size, 0x11);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypM4A ', 4, 'latin1');
  return new Uint8Array(buf);
};

/** A voice memo as Linq delivers it: one audio attachment. */
export const voicePart = (id = 'a1', extra = {}) => ({ id, url: `https://cdn.linqapp.com/${id}.m4a`, mime: 'audio/x-m4a', size: 64, filename: `${id}.m4a`, ...extra });
