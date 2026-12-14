// Step 0 agent: connection test only (text in, text out; photo in, same photo back).
// The real memory (households, places, items, photo reading, search) replaces this next.

const ARABIC = /[؀-ۿ]/;

function lang(text) {
  return ARABIC.test(text || '') ? 'ar' : 'en';
}

const COPY = {
  welcome: {
    en: "Hi! I'm your home's shared memory. Soon you can tell me where you put things, and anyone at home can ask me later. Right now I'm in test mode: send me a photo or a message.",
    ar: 'أهلا! أنا ذاكرة البيت المشتركة. قريباً بتقلّي وين حطيت أغراضك، وأي حدا بالبيت بيسألني بعدين. هلق أنا بوضع التجربة: ابعتلي صورة أو رسالة.',
  },
  photo: {
    en: 'Got your photo. Sending it back so we know photos work both ways.',
    ar: 'وصلتني الصورة. عم رجّعلك ياها لنتأكد إنه الصور بتمشي بالاتجاهين.',
  },
  text: {
    en: (t) => `Got it: "${t}". (Test mode, the memory comes next.)`,
    ar: (t) => `وصلتني: "${t}". (وضع التجربة، الذاكرة جاية بعدين.)`,
  },
};

/**
 * Decide the reply for one inbound message.
 * @param {{text: string, media: {url: string}[]}} msg
 * @returns {{parts: object[], summary: string}} Linq message parts plus a short log line
 */
export function replyFor(msg) {
  const l = lang(msg.text);
  const text = (msg.text || '').trim();

  if (msg.media.length > 0) {
    const first = msg.media.find((m) => m.url);
    const parts = [{ type: 'text', value: COPY.photo[l] }];
    if (first) parts.push({ type: 'media', url: first.url });
    return { parts, summary: COPY.photo[l] };
  }

  if (!text || /^(start|activate|hi|hello|hey)\b/i.test(text) || /^(مرحبا|اهلا|أهلا|سلام)/.test(text)) {
    return { parts: [{ type: 'text', value: COPY.welcome[l] }], summary: COPY.welcome[l] };
  }

  const short = text.length > 120 ? text.slice(0, 120) + '...' : text;
  const value = COPY.text[l](short);
  return { parts: [{ type: 'text', value }], summary: value };
}

/** Same brain, without a phone: used by POST /api/brain. */
export function brainReply(text) {
  return replyFor({ text: String(text || ''), media: [] }).summary;
}
