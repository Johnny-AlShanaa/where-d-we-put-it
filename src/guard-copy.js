// The few fixed lines the guards say, in the five languages the fixed replies use (English, Arabic, German, Spanish,
// French). Every entry has all five. A table of its own like src/core/remind-copy.js, so it does not touch COPY in
// src/agent.js. Short and plain; none of them is ever sent as an answer to a question about the home.

export const GUARD_LANGS = ['en', 'ar', 'de', 'es', 'fr'];

export const GUARD_COPY = {
  // The daily cap of one sender (src/spend-cap.js): said once a day, then silence for the rest of that day.
  overLimit: {
    en: "I've reached my limit for today, please try again tomorrow.",
    ar: 'وصلت إلى حدّي لهذا اليوم، حاول مرة أخرى غداً.',
    de: 'Ich habe mein Limit für heute erreicht, bitte versuch es morgen noch einmal.',
    es: 'He llegado a mi límite de hoy, inténtalo de nuevo mañana.',
    fr: "J'ai atteint ma limite pour aujourd'hui, réessaie demain.",
  },
  // The daily cap of the whole app: said once a day to each person who is turned away.
  atCapacity: {
    en: "I'm at capacity today, please try again tomorrow.",
    ar: 'أنا في أقصى طاقتي اليوم، حاول مرة أخرى غداً.',
    de: 'Ich bin heute ausgelastet, bitte versuch es morgen noch einmal.',
    es: 'Hoy estoy al máximo de mi capacidad, inténtalo de nuevo mañana.',
    fr: "Je suis à pleine capacité aujourd'hui, réessaie demain.",
  },
  // A message could not be handled because of an error on our side (src/inbound.js): nothing was answered, so it is sent again.
  wentWrong: {
    en: 'Something went wrong on my side, please send that again.',
    ar: 'حدث خطأ من جهتي، أرسل ذلك مرة أخرى من فضلك.',
    de: 'Bei mir ist etwas schiefgelaufen, bitte schick das noch einmal.',
    es: 'Algo salió mal por mi parte, envíalo de nuevo, por favor.',
    fr: "Quelque chose s'est mal passé de mon côté, renvoie ça, s'il te plaît.",
  },
};

/** One guard line in a language (English when it has no copy for it). */
export function guardLine(name, lang) {
  const entry = GUARD_COPY[name];
  return entry[lang] ?? entry.en;
}
