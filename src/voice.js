// Voice messages: speech becomes text, and from then on the message is handled like typed text.
//
// A voice memo from an iPhone reaches us as an audio attachment (Linq delivers it as M4A, mime audio/mp4 or
// audio/x-m4a; Linq does not transcribe it). This module sits in front of the agent (src/inbound.js calls
// `prefetch` when a message arrives and `handle` when its batch is processed):
//
//   prefetch(msg)        starts the work at once, in the 2 second quiet time that inbound.js waits for more parts
//                        anyway: limits, download (same rules as photos: https only, 10 MB cap), a fresh Luxor
//                        sandbox with the open speech model (src/luxor-voice.js), always closed afterwards.
//   handle(msg, next)    waits for that work, then calls next() with the audio parts removed and the transcript
//                        joined to the typed text (photos stay). When it cannot work it never goes silent and never
//                        answers with the general help text: one short honest line that says to type it or to use
//                        the microphone key on the iPhone keyboard. With typed text or a photo in the same batch,
//                        that part is answered as usual and the line is added after the answer.
//
// The audio is never written to our disk or database (it lives in memory until it is in the VM). Log lines hold the
// pseudonym, milliseconds and lengths only: never the transcript, never a phone number.
//
// Limits (they protect the sandbox credits): a whole-app daily cap (LUXOR_VOICE_DAILY_CAP, default 200 per UTC
// day), a per sender daily cap (30 per UTC day), at most 3 VMs at once and 3 audio parts per message (see
// luxor-voice.js), and about one minute of speech per voice message. A voice message counts when it is accepted
// and is given back only when no VM was started for it.
//
// "Forget everything" is the one thing speech must not confirm: a mishearing must never delete a home. While that
// question is open, a spoken yes is answered with a request to type YES, and nothing is deleted.
import { createDailyBudget, parseDailyCap } from './home-export.js';
import { isYes } from './agent.js';
import { getMemberBySender } from './core/homes.js';
import { senderHasher, senderKey } from './core/invites.js';
import { getPending } from './core/items.js';
import { resolveLang } from './lang.js';
import { LuxorError } from './luxor.js';
import { MAX_AUDIO_SECONDS } from './luxor-voice.js';
import { download as downloadMedia, MAX_DOWNLOAD_BYTES } from './media.js';
import { pseudonym } from './privacy.js';

export const DEFAULT_VOICE_DAILY_CAP = 200;
export const VOICE_PER_SENDER_DAILY = 30;
export const MAX_AUDIO_PARTS = 3; // audio parts of one message that are transcribed; more is answered as "too long"
export const MAX_AUDIO_BYTES = MAX_DOWNLOAD_BYTES; // same cap as photos (10 MB: about a minute even as a plain WAV)
export const VOICE_DOWNLOAD_TIMEOUT_MS = 8_000;
export const VOICE_JOB_TIMEOUT_MS = 15_000;
const MAX_SENDERS_KEPT = 5_000;

// ---- the fixed lines (English, Arabic, German, Spanish, French, like COPY in agent.js) ----

const MIC_EN = 'type it, or tap the microphone key on your iPhone keyboard, which turns speech into text';

export const VOICE_COPY = {
  // No key, no snapshot, a limit reached, no free VM, a failure: nothing was understood.
  unavailable: {
    en: `I can't understand voice messages right now. Please ${MIC_EN}.`,
    ar: 'لا أستطيع فهم الرسائل الصوتية الآن. اكتبها لي من فضلك، أو اضغط على زر الميكروفون في لوحة مفاتيح الآيفون ليحوّل كلامك إلى نص.',
    de: 'Sprachnachrichten kann ich gerade nicht verstehen. Tipp es bitte ein, oder nutze die Mikrofontaste auf der iPhone-Tastatur, die deine Sprache in Text umwandelt.',
    es: 'Ahora mismo no puedo entender mensajes de voz. Escríbelo, por favor, o usa la tecla del micrófono del teclado del iPhone, que convierte tu voz en texto.',
    fr: "Je ne peux pas comprendre les messages vocaux pour le moment. Écris-le, s'il te plaît, ou utilise la touche micro du clavier de l'iPhone, qui transforme ta voix en texte.",
  },
  tooLong: {
    en: `That voice message is too long for me (I can take about a minute). Please send a shorter one, or ${MIC_EN}.`,
    ar: 'هذه الرسالة الصوتية أطول مما أستطيع التعامل معه (حوالي دقيقة). أرسل رسالة أقصر، أو اكتبها، أو اضغط على زر الميكروفون في لوحة مفاتيح الآيفون ليحوّل كلامك إلى نص.',
    de: 'Diese Sprachnachricht ist mir zu lang (ich schaffe etwa eine Minute). Schick bitte eine kürzere, oder tipp es ein, oder nutze die Mikrofontaste auf der iPhone-Tastatur, die Sprache in Text umwandelt.',
    es: 'Ese mensaje de voz es demasiado largo para mí (puedo con cerca de un minuto). Envía uno más corto, escríbelo, o usa la tecla del micrófono del teclado del iPhone, que convierte la voz en texto.',
    fr: "Ce message vocal est trop long pour moi (environ une minute au maximum). Envoie-en un plus court, écris-le, ou utilise la touche micro du clavier de l'iPhone, qui transforme la voix en texte.",
  },
  nothingHeard: {
    en: `I couldn't make out any words in that voice message. Please try again, or ${MIC_EN}.`,
    ar: 'لم أستطع تمييز أي كلمات في هذه الرسالة الصوتية. حاول مرة أخرى، أو اكتبها، أو اضغط على زر الميكروفون في لوحة مفاتيح الآيفون ليحوّل كلامك إلى نص.',
    de: 'In dieser Sprachnachricht konnte ich keine Wörter verstehen. Versuch es bitte noch einmal, oder tipp es ein, oder nutze die Mikrofontaste auf der iPhone-Tastatur, die Sprache in Text umwandelt.',
    es: 'No pude distinguir ninguna palabra en ese mensaje de voz. Inténtalo de nuevo, escríbelo, o usa la tecla del micrófono del teclado del iPhone, que convierte la voz en texto.',
    fr: "Je n'ai distingué aucun mot dans ce message vocal. Réessaie, écris-le, ou utilise la touche micro du clavier de l'iPhone, qui transforme la voix en texte.",
  },
  // A spoken yes while "forget everything" waits for its answer: only a typed YES counts.
  typeYes: {
    en: "To delete everything for good I need you to type YES. A voice message can be misheard, so I won't act on it. Type NO to cancel.",
    ar: 'لحذف كل شيء نهائياً أحتاج أن تكتب نعم. قد أسمع الرسالة الصوتية بشكل خاطئ، لذلك لن أنفذ بناءً عليها. اكتب لا للإلغاء.',
    de: 'Um alles endgültig zu löschen, musst du JA eintippen. Eine Sprachnachricht kann falsch verstanden werden, deshalb handle ich danach nicht. Tipp NEIN zum Abbrechen.',
    es: 'Para borrar todo para siempre necesito que escribas SÍ. Un mensaje de voz podría entenderse mal, así que no actúo con él. Escribe NO para cancelar.',
    fr: 'Pour tout supprimer définitivement, je dois que tu écrives OUI. Un message vocal peut être mal compris, donc je n\'agis pas dessus. Écris NON pour annuler.',
  },
  // The same for "join another home and leave your saved things behind?" (src/core/joins.js).
  typeYesJoin: {
    en: "To leave your saved things behind and join the other home I need you to type YES. A voice message can be misheard, so I won't act on it. Type NO to cancel.",
    ar: 'لكي تترك أغراضك المحفوظة وتنضم إلى البيت الآخر أحتاج أن تكتب نعم. قد أسمع الرسالة الصوتية بشكل خاطئ، لذلك لن أنفذ بناءً عليها. اكتب لا للإلغاء.',
    de: 'Um deine gespeicherten Dinge zurückzulassen und dem anderen Zuhause beizutreten, musst du JA eintippen. Eine Sprachnachricht kann falsch verstanden werden, deshalb handle ich danach nicht. Tipp NEIN zum Abbrechen.',
    es: 'Para dejar atrás tus cosas guardadas y unirte al otro hogar necesito que escribas SÍ. Un mensaje de voz podría entenderse mal, así que no actúo con él. Escribe NO para cancelar.',
    fr: "Pour laisser tes choses enregistrées et rejoindre l'autre maison, je dois que tu écrives OUI. Un message vocal peut être mal compris, donc je n'agis pas dessus. Écris NON pour annuler.",
  },
};

/** One fixed voice line by name, in a language (English when it has no copy). */
export const voiceLine = (name, lang) => VOICE_COPY[name][lang] ?? VOICE_COPY[name].en;

const AUDIO_NAME_RE = /\.(?:m4a|caf|mp3|wav|aac|amr|ogg|oga|opus|flac|aiff?)$/i;

/** True for an attachment that is audio: an audio mime type, or no useful mime type and an audio file name. */
export function isAudioPart(part) {
  const mime = String(part?.mime ?? '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('audio/')) return true;
  return (mime === '' || mime === 'application/octet-stream') && AUDIO_NAME_RE.test(String(part?.filename ?? ''));
}

const ascii = (buf, from, to) => buf.toString('latin1', from, to);
// Brands of an MP4 family file that carry audio (the iPhone voice memo is "M4A "). Photo brands (heic, avif) are not here.
const AUDIO_BRAND_RE = /^(?:M4A |M4B |M4P |mp41|mp42|isom|iso[2-6]|3gp\d|3g2\d|qt {2}|dash|f4a )$/;

/** A quick look at the first bytes: does this really look like an audio file (not a picture, a PDF or text)? */
export function looksLikeAudio(input) {
  if (!(input instanceof Uint8Array) || input.length < 12) return false;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (ascii(buf, 4, 8) === 'ftyp') return AUDIO_BRAND_RE.test(ascii(buf, 8, 12));
  const head4 = ascii(buf, 0, 4);
  if (head4 === 'caff' || head4 === 'OggS' || head4 === 'fLaC') return true;
  if (head4 === 'RIFF') return ascii(buf, 8, 12) === 'WAVE';
  if (head4 === 'FORM') return /^AIF[FC]$/.test(ascii(buf, 8, 12));
  if (ascii(buf, 0, 3) === 'ID3' || ascii(buf, 0, 5) === '#!AMR') return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // Matroska / WebM
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0; // MP3 or AAC frame header
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** `cap` voice messages per sender per UTC day, kept in memory only (keyed by the pseudonym, never a number). */
function createSenderBudget({ cap, now }) {
  const used = new Map(); // pseudonym -> {day, n}
  const today = () => utcDay(now());
  return {
    take(who) {
      const day = today();
      const entry = used.get(who);
      const n = entry && entry.day === day ? entry.n : 0;
      if (n >= cap) return false;
      used.set(who, { day, n: n + 1 });
      if (used.size > MAX_SENDERS_KEPT) for (const [key, value] of used) if (value.day !== day) used.delete(key);
      return true;
    },
    give(who) {
      const entry = used.get(who);
      if (entry && entry.n > 0) entry.n--;
    },
  };
}

const failure = (reason) => ({ ok: false, reason });
/** Which fixed line a reason gets: too long and nothing heard have their own, everything else is "can't right now". */
const lineFor = (reason) => (reason === 'too_long' ? 'tooLong' : reason === 'nothing' ? 'nothingHeard' : 'unavailable');
const PRIORITY = ['too_long', 'nothing'];

const textReply = (value) => ({ parts: [{ type: 'text', value }], summary: value });

/** Add a line after a reply: to its text part, or in front of its media when it has no text part. */
function withNote(reply, note) {
  if (!reply || !Array.isArray(reply.parts) || reply.parts.length === 0) return reply ?? textReply(note);
  const [first, ...more] = reply.parts;
  const parts = first?.type === 'text' ? [{ ...first, value: `${first.value}\n\n${note}` }, ...more] : [{ type: 'text', value: note }, ...reply.parts];
  return { ...reply, parts, summary: `${reply.summary ?? ''}\n\n${note}`.trim() };
}

/**
 * @param {{transcriber?: {configured: () => boolean, transcribe: Function}, db?: object, hash?: (sender: string) => string,
 *          download?: Function, env?: object, now?: () => number, log?: (line: string) => void,
 *          dailyCap?: number, senderCap?: number, downloadTimeoutMs?: number, jobTimeoutMs?: number,
 *          maxBytes?: number}} opts
 *   transcriber: the Luxor voice job (src/luxor-voice.js); download: how a media url becomes bytes (media.js,
 *   same rules as photos). Everything is injectable for tests. db and hash are only used to find the member's
 *   language and an open "forget everything" question.
 * @returns {{enabled: () => boolean, prefetch: (msg: object) => void, handle: (msg: object, next: (msg: object) => Promise<object | null>) => Promise<object | null>}}
 */
export function createVoice({
  transcriber,
  db,
  hash,
  download = downloadMedia,
  env = process.env,
  now = Date.now,
  log = console.log,
  dailyCap = parseDailyCap(env?.LUXOR_VOICE_DAILY_CAP, DEFAULT_VOICE_DAILY_CAP),
  senderCap = VOICE_PER_SENDER_DAILY,
  downloadTimeoutMs = VOICE_DOWNLOAD_TIMEOUT_MS,
  jobTimeoutMs = VOICE_JOB_TIMEOUT_MS,
  maxBytes = MAX_AUDIO_BYTES,
} = {}) {
  const appBudget = createDailyBudget({ cap: dailyCap, now });
  const senderBudget = createSenderBudget({ cap: senderCap, now });
  /** audio part -> its job, started by prefetch and awaited by handle (a part is never done twice) */
  const jobs = new WeakMap();

  /** Count a voice message on the sender and on the whole app. Nothing is counted when one says no. */
  function reserve(who) {
    if (!senderBudget.take(who)) return null;
    if (!appBudget.take().ok) {
      senderBudget.give(who);
      return null;
    }
    return () => {
      senderBudget.give(who);
      appBudget.give();
    };
  }

  /** One audio part, start to finish. Never throws: the answer is {ok: true, text} or {ok: false, reason}. */
  async function runPart(part, msg) {
    const who = pseudonym(msg.sender);
    const started = now();
    const finish = (outcome, extra = '') => {
      const label = outcome.ok ? (outcome.text ? 'ok' : 'nothing') : `skipped reason=${outcome.reason}`;
      log(`[voice] who=${who} ${label} ms=${now() - started}${extra}`);
      return outcome;
    };
    if (!transcriber?.configured?.()) return finish(failure('off'));
    if (Number.isFinite(part.size) && part.size > maxBytes) return finish(failure('too_long'));
    const refund = reserve(who);
    if (!refund) return finish(failure('limit'));

    let audio;
    try {
      audio = await download(part.url, { timeoutMs: downloadTimeoutMs, maxBytes });
    } catch (err) {
      refund(); // no VM was started
      return finish(failure(err?.code === 'TOO_LARGE' ? 'too_long' : 'failed'));
    }
    if (!looksLikeAudio(audio)) {
      refund();
      return finish(failure('failed'));
    }
    try {
      const out = await transcriber.transcribe({ audio, timeoutMs: jobTimeoutMs, lang: resolveLang('', memberState(msg).member) });
      const extra = ` audio=${out.audioSeconds}s len=${out.text.length} ready=${out.proof?.readyMs}ms run=${out.proof?.runMs}ms`;
      if (!out.text) return finish({ ok: true, text: '' }, extra);
      return finish({ ok: true, text: out.text }, extra);
    } catch (err) {
      const code = err instanceof LuxorError ? err.code : 'FAILED';
      if (code === 'BUSY' || code === 'NOT_CONFIGURED') refund(); // no VM was started
      return finish(failure(code === 'TOO_LONG' ? 'too_long' : code === 'BUSY' ? 'busy' : code === 'TIMEOUT' ? 'timeout' : code === 'NOT_CONFIGURED' ? 'off' : 'failed'));
    }
  }

  function jobFor(part, msg) {
    let job = jobs.get(part);
    if (!job) {
      job = runPart(part, msg).catch(() => failure('failed'));
      jobs.set(part, job);
    }
    return job;
  }

  const audioOf = (msg) => (Array.isArray(msg?.media) ? msg.media.filter(isAudioPart) : []);

  /** The member of a sender (or null) and whether they have an open "forget everything" question. Never throws. */
  function memberState(msg) {
    try {
      const hasher = hash ?? senderHasher(db);
      const key = senderKey(msg.sender);
      const member = getMemberBySender(db, hasher(key)) ?? (key !== String(msg.sender) ? getMemberBySender(db, hasher(String(msg.sender))) : null);
      const open = member ? getPending(db, member.id, now()) : null;
      const forgetOpen = open?.kind === 'confirm_forget';
      return { member, forgetOpen, joinOpen: forgetOpen && typeof open.payload?.joinCode === 'string' };
    } catch {
      return { member: null, forgetOpen: true, joinOpen: false }; // unsure: the safe side (a spoken yes is not taken)
    }
  }

  return {
    enabled: () => Boolean(transcriber?.configured?.()),

    /** Start the work for every audio part of a message that has just arrived. Never throws, never waits. */
    prefetch(msg) {
      for (const part of audioOf(msg).slice(0, MAX_AUDIO_PARTS)) jobFor(part, msg);
    },

    /**
     * Handle one batch. Without audio it is just next(msg). With audio, next() gets the transcript as text and
     * no audio parts; when nothing could be understood the person gets the fixed line (after the answer to the
     * typed text or photo, when there is any).
     */
    async handle(msg, next) {
      const audio = audioOf(msg);
      if (audio.length === 0) return next(msg);

      const outcomes = await Promise.all(audio.map((part, i) => (i < MAX_AUDIO_PARTS ? jobFor(part, msg) : failure('too_long'))));
      const spoken = outcomes.filter((o) => o.ok && o.text);
      const failed = outcomes.filter((o) => !o.ok || !o.text).map((o) => (o.ok ? 'nothing' : o.reason));
      const rest = msg.media.filter((part) => !isAudioPart(part));
      const typed = String(msg.text ?? '').trim();
      const combined = [typed, ...spoken.map((o) => o.text)].filter(Boolean).join('\n');
      const { member, forgetOpen, joinOpen } = memberState(msg);
      const lang = resolveLang(combined, member);

      // A mishearing must never delete a home: while "forget everything" waits, a spoken yes is not a yes.
      if (spoken.length > 0 && forgetOpen && isYes(combined) && !isYes(typed)) {
        log(`[voice] who=${pseudonym(msg.sender)} yes needs typing`);
        return textReply(voiceLine(joinOpen ? 'typeYesJoin' : 'typeYes', lang));
      }

      const reason = PRIORITY.find((r) => failed.includes(r)) ?? failed[0];
      const note = reason ? voiceLine(lineFor(reason), lang) : '';
      if (spoken.length === 0 && !typed && rest.length === 0) return textReply(note);

      const reply = await next({ ...msg, text: combined, media: rest });
      return note ? withNote(reply, note) : reply;
    },
  };
}
