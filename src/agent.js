// Orchestrator (docs/ARCHITECTURE.md, "Flow"): one inbound message in, one reply out.
// Fixed commands (welcome, JOIN, HELP, YES/NO) never reach the AI. Everything else goes to
// deps.brain.think() once, and the Decision it returns is executed here, in order.
// A new sender whose first message is not a command or a plain greeting gets a home and the brain
// answers that very message, with a one-line welcome (and the JOIN code) added after the answer.
// No special first word is needed: START only exists because the companion page pre-fills it.
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { transaction } from './store.js';
import { isAcknowledgement } from './core/ack.js';
import { sweepPhotos } from './core/photo-sweep.js';
import { b64Size, MAX_IMAGE_B64, MAX_IMAGES_B64_TOTAL, MAX_PHOTOS_PER_MESSAGE } from './model-limits.js';
import {
  canAskName,
  canDelete,
  canErase,
  closeNameQuestion,
  createHomeFor,
  getHome,
  getMember,
  getMemberBySender,
  getOwner,
  homeLang,
  listMembers,
  markNameAsked,
  memberName,
  memberNames,
  nameQuestionOpen,
  normalizeCode,
  setMemberChat,
  setMemberHint,
  setMemberLang,
  setMemberName,
} from './core/homes.js';
import { claimInvite, contactHint, senderHasher, senderKey } from './core/invites.js';
import { hasOpenJoinRequest, requestJoin, verifyJoinPin } from './core/joins.js';
import { createDashboardToken } from './core/dashboard.js';
import { adminHashes, createAdminToken, isAdminCommand } from './core/admin.js';
import { safeBaseUrl } from './brand.js';
import { baseLang, detectLang, resolveLang, shortDate, SUPPORTED_LANGS } from './lang.js';
import { MORE_LANGUAGES } from './core/more-languages.js';
import {
  addItems,
  addNote,
  catalog,
  clearPending,
  commitUndo,
  countItems,
  deleteItem,
  forgetAll,
  getItem,
  getPending,
  insertPhoto,
  itemTrail,
  lastAction,
  moveItem,
  movePlace,
  photosForItems,
  places,
  renameItem,
  setCount,
  setHolder,
  setPending,
  setSecret,
  undoGroup,
  undoLast,
} from './core/items.js';
import { asksSomething, rememberQuestion, takeQuestion } from './core/last-question.js';
import { FIRST_AFTER_MS, openReminderQuestion, scheduleLoans } from './core/reminders.js';
import { remindText } from './core/remind-copy.js';
import { reminderCommand } from './reminders.js';
import { moveCommand } from './move.js';
import { alikeOptions, alikeThings, MAX_ASKED } from './core/alike.js';
import { MAX_POLL_OPTIONS, pollOptions } from './core/poll-options.js';
import { isOpenGroupCommand } from './core/groups.js';
import { asksForHouseIn } from './core/house-ask.js';
import {
  asksAboutPresent,
  christmasUntil,
  dayAfter,
  foldName,
  isGiftPart,
  isSecretNow,
  mayChange,
  NARROW_SECRET_WORDS,
  PRESENT_WORDS,
  resolveSecretFrom,
  saysWhen,
  SECRET_PROMISE,
  SECRET_WORDS,
  usableUntil,
} from './core/secret.js';
import { groupOpenAvailable, openGroup, peopleWithChat } from './group-open.js';
import { guardLine } from './guard-copy.js';

const MAX_ACTIONS = 20;
// What the brain may decide that is never done in a group chat (the code, the link, the whole list and the erase belong to the private chat).
const GROUP_PRIVATE_ACTIONS = new Set(['dashboard_link', 'export_list', 'invite_help', 'forget_all_request']);
const GROUP_ICON = 'avatar-512.png'; // the square logo in public/brand, the picture of the group the bot opens
const MAX_PHOTOS_BACK = 3;
const MAX_REPLY_CHARS = 2000;

// ---- why a photo could not be used ----
// A photo (or a file) that was left out is named to the member with the real reason, in their language: too large to
// accept, damaged, the HEIC format, not a picture, or it simply did not arrive. `g` is a group of entries with the same
// reason: {reason, file, nums, count, many}. `S` is who it is about: "Photo 2", "Photos 2, 4", "That photo", "That file".
// Only the reasons where sending again can help say so.

/** Entries (a photo number, or {n, reason}; n null is a file that was no picture) grouped by reason, in order of arrival. */
function groupProblems(entries) {
  const groups = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const n = typeof entry === 'number' ? entry : entry?.n;
    const reason = typeof entry === 'number' ? 'failed' : (entry?.reason ?? 'failed');
    const file = !Number.isInteger(n);
    let group = groups.find((g) => g.reason === reason && g.file === file);
    if (!group) groups.push((group = { reason, file, nums: [], count: 0 }));
    group.count++;
    if (!file) group.nums.push(n);
  }
  for (const g of groups) g.many = g.count > 1;
  return groups;
}

const PHOTO_NOTICE = {
  en: {
    subject: (g, only) =>
      g.file ? (g.many ? 'Those files' : 'That file') : only ? 'That photo' : g.many ? `Photos ${g.nums.join(', ')}` : `Photo ${g.nums[0]}`,
    tooLarge: (g, S) => `${S} ${g.many ? 'are' : 'is'} too large for me to accept. Please send ${g.many ? 'smaller copies' : 'a smaller copy'}.`,
    damaged: (g, S) =>
      `${S} ${g.many ? 'look' : 'looks'} damaged or incomplete, so I can't open ${g.many ? 'them' : 'it'}. Please send ${g.many ? 'fresh copies' : 'a fresh copy'}.`,
    heic: (g, S) =>
      `${S} ${g.many ? 'are' : 'is'} in the HEIC format, which I can't read yet. Tell me in words what ${g.many ? 'they show' : 'it shows'}. To send ${g.many ? 'regular photos' : 'a regular photo'}, choose Most Compatible under Settings, Camera, Formats, or send a screenshot instead.`,
    notPhoto: (g, S) =>
      `${S} ${g.many ? "aren't photos" : "isn't a photo"} I can read (a PDF, a text file or a video, for example), so I left ${g.many ? 'them' : 'it'} out. Send a photo, or tell me in words.`,
    failed: (g, S) => `${S} didn't reach me, so I left ${g.many ? 'them' : 'it'} out. Please send ${g.many ? 'them' : 'it'} again.`,
  },
  ar: {
    subject: (g, only) =>
      g.file ? (g.many ? 'تلك الملفات' : 'ذلك الملف') : only ? 'تلك الصورة' : g.many ? `الصور ${g.nums.join('، ')}` : `الصورة ${g.nums[0]}`,
    tooLarge: (g, S) => `${S} كبيرة جداً ولا أستطيع قبولها. أرسل ${g.many ? 'نسخاً أصغر' : 'نسخة أصغر'}.`,
    damaged: (g, S) => `${S} تبدو تالفة أو ناقصة، لذلك لا أستطيع فتحها. أرسل ${g.many ? 'نسخاً جديدة' : 'نسخة جديدة'}.`,
    heic: (g, S) =>
      `${S} بصيغة HEIC التي لا أستطيع قراءتها بعد. أخبرني بالكلمات ماذا تُظهر. ولإرسال ${g.many ? 'صور عادية' : 'صورة عادية'}، اختر "الأكثر توافقاً" من الإعدادات ثم الكاميرا ثم التنسيقات، أو أرسل لقطة شاشة بدلاً من ذلك.`,
    notPhoto: (g, S) =>
      g.file && !g.many
        ? `${S} ليس صورة أستطيع قراءتها (مثل ملف PDF أو ملف نصي أو فيديو)، لذلك تركته. أرسل صورة أو أخبرني بالكلمات.`
        : `${S} ${g.many ? 'ليست صوراً' : 'ليست صورة'} أستطيع قراءتها (مثل ملف PDF أو ملف نصي أو فيديو)، لذلك تركتها. أرسل صورة أو أخبرني بالكلمات.`,
    failed: (g, S) => `${S} لم تصلني، لذلك تركتها. أرسلها مرة أخرى.`,
  },
  de: {
    subject: (g, only) =>
      g.file ? (g.many ? 'Die Dateien' : 'Die Datei') : only ? 'Das Foto' : g.many ? `Fotos ${g.nums.join(', ')}` : `Foto ${g.nums[0]}`,
    tooLarge: (g, S) =>
      `${S} ${g.many ? 'sind' : 'ist'} zu groß, ich kann ${pronoun('de', g)} nicht annehmen. Bitte schick ${g.many ? 'kleinere Kopien' : 'eine kleinere Kopie'}.`,
    damaged: (g, S) =>
      `${S} ${g.many ? 'scheinen' : 'scheint'} beschädigt oder unvollständig zu sein, ich kann ${pronoun('de', g)} nicht öffnen. Bitte schick ${g.many ? 'neue Kopien' : 'eine neue Kopie'}.`,
    heic: (g, S) =>
      `${S} ${g.many ? 'sind' : 'ist'} im Format HEIC, das ich noch nicht lesen kann. Sag mir in Worten, was darauf zu sehen ist. Für ${g.many ? 'normale Fotos' : 'ein normales Foto'} stell am iPhone unter Einstellungen, Kamera, Formate "Maximale Kompatibilität" ein, oder schick stattdessen einen Screenshot.`,
    notPhoto: (g, S) =>
      `${S} ${g.many ? 'sind keine Fotos, die' : 'ist kein Foto, das'} ich lesen kann (zum Beispiel ein PDF, eine Textdatei oder ein Video), deshalb habe ich ${pronoun('de', g)} weggelassen. Schick ein Foto oder sag es mir in Worten.`,
    failed: (g, S) =>
      `${S} ${g.many ? 'sind' : 'ist'} nicht bei mir angekommen, deshalb habe ich ${pronoun('de', g)} weggelassen. Bitte schick ${pronoun('de', g)} noch einmal.`,
  },
  es: {
    subject: (g, only) =>
      g.file ? (g.many ? 'Esos archivos' : 'Ese archivo') : only ? 'Esa foto' : g.many ? `Las fotos ${g.nums.join(', ')}` : `La foto ${g.nums[0]}`,
    tooLarge: (g, S) =>
      `${S} ${g.many ? 'son demasiado grandes' : 'es demasiado grande'} para que ${pronoun('es', g)} acepte. Envía ${g.many ? 'copias más pequeñas' : 'una copia más pequeña'}.`,
    damaged: (g, S) =>
      `${S} ${g.many ? 'parecen dañadas o incompletas' : 'parece dañada o incompleta'}, así que no puedo abrir${pronoun('es', g)}. Envía ${g.many ? 'copias nuevas' : 'una copia nueva'}.`,
    heic: (g, S) =>
      `${S} ${g.many ? 'están' : 'está'} en formato HEIC, que todavía no puedo leer. Cuéntame con palabras qué ${g.many ? 'muestran' : 'muestra'}. Para enviar ${g.many ? 'fotos normales' : 'una foto normal'}, elige "Más compatible" en Ajustes, Cámara, Formatos, o envía una captura de pantalla.`,
    notPhoto: (g, S) =>
      `${S} ${g.many ? 'no son fotos que pueda leer' : 'no es una foto que pueda leer'} (por ejemplo un PDF, un archivo de texto o un vídeo), así que ${pronoun('es', g)} dejé fuera. Envía una foto o cuéntamelo con palabras.`,
    failed: (g, S) => `${S} no ${g.many ? 'llegaron' : 'llegó'} hasta mí, así que ${pronoun('es', g)} dejé fuera. Envía${pronoun('es', g)} de nuevo.`,
  },
  fr: {
    subject: (g, only) =>
      g.file ? (g.many ? 'Ces fichiers' : 'Ce fichier') : only ? 'Cette photo' : g.many ? `Les photos ${g.nums.join(', ')}` : `La photo ${g.nums[0]}`,
    tooLarge: (g, S) =>
      `${S} ${g.many ? 'sont trop volumineuses' : 'est trop volumineuse'} pour que je ${g.many ? 'les ' : "l'"}accepte. Envoie ${g.many ? 'des copies plus petites' : 'une copie plus petite'}.`,
    damaged: (g, S) =>
      `${S} ${g.many ? 'semblent endommagées ou incomplètes' : 'semble endommagée ou incomplète'}, je ne peux donc pas ${g.many ? 'les ouvrir' : "l'ouvrir"}. Envoie ${g.many ? 'de nouvelles copies' : 'une nouvelle copie'}.`,
    heic: (g, S) =>
      `${S} ${g.many ? 'sont' : 'est'} au format HEIC, que je ne sais pas encore lire. Dis-moi avec des mots ce qu'${g.many ? 'elles montrent' : 'elle montre'}. Pour envoyer ${g.many ? 'des photos normales' : 'une photo normale'}, choisis "Le plus compatible" dans Réglages, Appareil photo, Formats, ou envoie une capture d'écran.`,
    notPhoto: (g, S) =>
      `${S} ${g.many ? 'ne sont pas des photos que je peux lire' : "n'est pas une photo que je peux lire"} (par exemple un PDF, un fichier texte ou une vidéo), je ${g.many ? 'les ai' : "l'ai"} donc laissé${g.file ? '' : 'e'}${g.many ? 's' : ''} de côté. Envoie une photo ou dis-le-moi avec des mots.`,
    failed: (g, S) =>
      `${S} ${g.many ? 'ne me sont pas parvenues' : "ne m'est pas parvenue"}, je ${g.many ? 'les ai' : "l'ai"} donc laissée${g.many ? 's' : ''} de côté. Renvoie-${g.many ? 'les' : 'la'}.`,
  },
};

/** "it" or "them" in German and Spanish, where the word depends on the group: a photo, several, or a file. */
function pronoun(lang, g) {
  if (lang === 'de') return g.many || g.file ? 'sie' : 'es';
  return g.file ? (g.many ? 'los' : 'lo') : g.many ? 'las' : 'la';
}

/** The sentences for the photos (and files) that were left out. `only`: it was the only thing attached, so no number. */
const photoNotice = (lang) => (entries, only = false) =>
  groupProblems(entries)
    .map((group) => {
      const words = PHOTO_NOTICE[lang];
      // The only thing sent was no picture: "That file", never "That photo isn't a photo".
      const g = group.reason === 'notPhoto' && only ? { ...group, file: true } : group;
      return (words[g.reason] ?? words.failed)(g, words.subject(g, only));
    })
    .join(' ');

// ---- fixed replies (English, Arabic, German, Spanish, French) ----
// Every entry has all five languages, with the same meaning. The command word stays "JOIN" in all of them. The lines that
// are added to an answer of the model are in more languages, see src/core/more-languages.js.

/** "a, b or c" */
const orList = (names, or) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${or} ${names.at(-1)}`);

export const COPY = {
  welcome: {
    en: (code) =>
      `Hi! I'm Tag, your home's shared memory. Just text me, in any language: tell me where you put things, in a sentence, a photo or a voice message, and anyone in your home can ask me later, like "where are the scissors?" Made a mistake? Say so in your own words and I'll undo it.\n\nTo add someone from your home, ask them to text me:\nJOIN ${code}`,
    ar: (code) =>
      `أهلاً! أنا Tag، ذاكرة البيت المشتركة. راسلني بأي لغة: أخبرني أين وضعت أغراضك، بجملة أو بصورة أو برسالة صوتية، ويستطيع أي شخص من بيتك أن يسألني لاحقاً: "أين المقص؟" وإذا أخطأت، قل ذلك بكلماتك وسأتراجع عن التعديل.\n\nلإضافة شخص من بيتك، اطلب منه أن يرسل لي:\nJOIN ${code}`,
    de: (code) =>
      `Hallo! Ich bin Tag, das gemeinsame Gedächtnis deines Zuhauses. Schreib mir einfach, in jeder Sprache: Sag mir, wo du etwas hingelegt hast, in einem Satz, mit einem Foto oder per Sprachnachricht, und alle in deinem Zuhause können mich später fragen, zum Beispiel "Wo ist die Schere?" Falsch gespeichert? Sag es mir mit deinen eigenen Worten und ich mache es rückgängig.\n\nUm jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}`,
    es: (code) =>
      `¡Hola! Soy Tag, la memoria compartida de tu hogar. Escríbeme en cualquier idioma: cuéntame dónde guardaste las cosas, con una frase, una foto o un mensaje de voz, y cualquiera de tu hogar podrá preguntarme después, por ejemplo "¿dónde están las tijeras?". ¿Te equivocaste? Dímelo con tus propias palabras y lo deshago.\n\nPara añadir a alguien de tu hogar, pídele que me escriba:\nJOIN ${code}`,
    fr: (code) =>
      `Bonjour ! Je suis Tag, la mémoire partagée de ta maison. Écris-moi dans n'importe quelle langue : dis-moi où tu as rangé les choses, en une phrase, une photo ou un message vocal, et toute personne de ta maison pourra me demander plus tard, par exemple "où sont les ciseaux ?". Une erreur ? Dis-le avec tes propres mots et j'annule.\n\nPour ajouter quelqu'un de ta maison, demande-lui de m'écrire :\nJOIN ${code}`,
  },
  welcomeBadCode: {
    en: "I couldn't find that invite code, so I started a new home for you.",
    ar: 'لم أجد رمز الدعوة هذا، لذلك أنشأت لك بيتاً جديداً.',
    de: 'Ich habe diesen Einladungscode nicht gefunden, deshalb habe ich ein neues Zuhause für dich angelegt.',
    es: 'No encontré ese código de invitación, así que creé un hogar nuevo para ti.',
    fr: "Je n'ai pas trouvé ce code d'invitation, alors j'ai créé une nouvelle maison pour toi.",
  },
  welcomeLine: {
    en: (code) => `Welcome! I've started your home's shared memory. Others at home can join by texting me: JOIN ${code}`,
    ar: (code) => `أهلاً! بدأت ذاكرة بيتك المشتركة. لينضم آخرون من بيتك، يرسلون لي: JOIN ${code}`,
    de: (code) =>
      `Willkommen! Ich habe das gemeinsame Gedächtnis deines Zuhauses angelegt. Andere aus deinem Zuhause können beitreten, indem sie mir schreiben: JOIN ${code}`,
    es: (code) =>
      `¡Listo! He creado la memoria compartida de tu hogar. Los demás de tu hogar pueden unirse escribiéndome: JOIN ${code}`,
    fr: (code) =>
      `Bienvenue ! J'ai créé la mémoire partagée de ta maison. Les autres personnes de ta maison peuvent la rejoindre en m'écrivant : JOIN ${code}`,
    ...MORE_LANGUAGES.welcomeLine,
  },
  invitedWelcome: {
    en: (code) =>
      `Hi! I'm Tag. You've been added to your home's shared memory, so you can already find what everyone saved. I'm here to remember where things are: just text me, in any language, where you put something, in a sentence, a photo or a voice message, and anyone in your home can ask me later, like "where are the scissors?" Made a mistake? Say so in your own words and I'll undo it.\n\nTo add someone else from your home, ask them to text me:\nJOIN ${code}`,
    ar: (code) =>
      `أهلاً! أنا Tag. تمت إضافتك إلى ذاكرة بيتك المشتركة، فيمكنك من الآن العثور على ما حفظه الجميع. أنا هنا لأتذكر أين توجد الأغراض: راسلني بأي لغة وأخبرني أين وضعت شيئاً، بجملة أو بصورة أو برسالة صوتية، ويستطيع أي شخص من بيتك أن يسألني لاحقاً: "أين المقص؟" وإذا أخطأت، قل ذلك بكلماتك وسأتراجع عن التعديل.\n\nلإضافة شخص آخر من بيتك، اطلب منه أن يرسل لي:\nJOIN ${code}`,
    de: (code) =>
      `Hallo! Ich bin Tag. Du wurdest zum gemeinsamen Gedächtnis deines Zuhauses hinzugefügt und kannst schon jetzt finden, was alle gespeichert haben. Ich merke mir, wo Dinge liegen: Schreib mir einfach, in jeder Sprache, wo du etwas hingelegt hast, in einem Satz, mit einem Foto oder per Sprachnachricht, und alle in deinem Zuhause können mich später fragen, zum Beispiel "Wo ist die Schere?" Falsch gespeichert? Sag es mit deinen eigenen Worten und ich mache es rückgängig.\n\nUm noch jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}`,
    es: (code) =>
      `¡Hola! Soy Tag. Te añadieron a la memoria compartida de tu hogar, así que ya puedes encontrar lo que guardó cada uno. Yo recuerdo dónde están las cosas: escríbeme en cualquier idioma dónde guardaste algo, con una frase, una foto o un mensaje de voz, y cualquiera de tu hogar podrá preguntarme después, por ejemplo "¿dónde están las tijeras?". ¿Te equivocaste? Dímelo con tus propias palabras y lo deshago.\n\nPara añadir a otra persona de tu hogar, pídele que me escriba:\nJOIN ${code}`,
    fr: (code) =>
      `Bonjour ! Je suis Tag. Te voilà dans la mémoire partagée de ta maison, tu peux donc déjà retrouver ce que chacun a enregistré. Je me souviens d'où sont les choses : écris-moi dans n'importe quelle langue où tu as rangé quelque chose, en une phrase, une photo ou un message vocal, et toute personne de ta maison pourra me demander plus tard, par exemple "où sont les ciseaux ?". Une erreur ? Dis-le avec tes propres mots et j'annule.\n\nPour ajouter quelqu'un d'autre de ta maison, demande-lui de m'écrire :\nJOIN ${code}`,
  },
  invitedWelcomeLine: {
    en: (code) => `Welcome! You've been added to your home's shared memory. Others at home can join by texting me: JOIN ${code}`,
    ar: (code) => `أهلاً! تمت إضافتك إلى ذاكرة بيتك المشتركة. لينضم آخرون من بيتك، يرسلون لي: JOIN ${code}`,
    de: (code) =>
      `Willkommen! Du wurdest zum gemeinsamen Gedächtnis deines Zuhauses hinzugefügt. Andere aus deinem Zuhause können beitreten, indem sie mir schreiben: JOIN ${code}`,
    es: (code) =>
      `¡Listo! Te añadieron a la memoria compartida de tu hogar. Los demás de tu hogar pueden unirse escribiéndome: JOIN ${code}`,
    fr: (code) =>
      `Bienvenue ! Te voilà dans la mémoire partagée de ta maison. Les autres personnes de ta maison peuvent la rejoindre en m'écrivant : JOIN ${code}`,
  },
  joined: {
    en: "You're in! You can now save things and find them together. Tell me where you put something, or ask me where it is. Send HELP for examples.",
    ar: 'تم الانضمام! صار بإمكانكم حفظ الأغراض والبحث عنها معاً. أخبرني أين وضعت شيئاً، أو اسألني أين هو. أرسل HELP لأمثلة.',
    de: 'Du bist dabei! Ab jetzt könnt ihr Dinge zusammen speichern und wiederfinden. Sag mir, wo du etwas hingelegt hast, oder frag mich, wo es ist. Schick HELP für Beispiele.',
    es: '¡Ya estás dentro! Ahora pueden guardar cosas y encontrarlas juntos. Dime dónde pusiste algo o pregúntame dónde está. Envía HELP para ver ejemplos.',
    fr: "C'est fait, tu fais partie de la maison ! Vous pouvez maintenant enregistrer des choses et les retrouver ensemble. Dis-moi où tu as rangé quelque chose, ou demande-moi où il est. Envoie HELP pour des exemples.",
  },
  alreadyIn: {
    en: "You're already in that home.",
    ar: 'أنت في هذا البيت بالفعل.',
    de: 'Du bist schon in diesem Zuhause.',
    es: 'Ya estás en ese hogar.',
    fr: 'Tu es déjà dans cette maison.',
  },
  badCode: {
    en: "I couldn't find that invite code. Check it and try again, for example:\nJOIN MAPLE-42",
    ar: 'لم أجد رمز الدعوة هذا. تأكد منه وحاول مرة أخرى، مثلاً:\nJOIN MAPLE-42',
    de: 'Ich habe diesen Einladungscode nicht gefunden. Prüfe ihn und versuche es noch einmal, zum Beispiel:\nJOIN MAPLE-42',
    es: 'No encontré ese código de invitación. Revísalo e inténtalo de nuevo, por ejemplo:\nJOIN MAPLE-42',
    fr: "Je n'ai pas trouvé ce code d'invitation. Vérifie-le et réessaie, par exemple :\nJOIN MAPLE-42",
  },
  // ---- joining a home needs the owner's approval (src/core/joins.js) ----
  joinAsked: {
    en: 'I asked the owner of that home. Ask them for the 4-digit code and text it to me here.',
    ar: 'سألت صاحب ذلك البيت. اطلب منه الرمز المكوّن من 4 أرقام وأرسله لي هنا.',
    de: 'Ich habe die Person gefragt, der dieses Zuhause gehört. Frag sie nach dem 4-stelligen Code und schick ihn mir hier.',
    es: 'Se lo pregunté al dueño de ese hogar. Pídele el código de 4 dígitos y envíamelo aquí.',
    fr: "J'ai demandé au propriétaire de cette maison. Demande-lui le code à 4 chiffres et envoie-le-moi ici.",
  },
  // The only member of a home with saved things asks to join another home: what stays behind, before anyone is asked.
  joinLeaveAsk: {
    en: (n) =>
      `You have ${n} ${n === 1 ? 'thing' : 'things'} saved here. If you join another home, ${n === 1 ? 'it stays' : 'they stay'} behind and nobody else can reach ${n === 1 ? 'it' : 'them'}. Reply YES to continue, anything else cancels.`,
    ar: (n) =>
      `لديك ${n} من الأغراض المحفوظة هنا. إذا انضممت إلى بيت آخر فستبقى هنا ولن يستطيع أحد الوصول إليها. أرسل نعم للمتابعة، وأي رد آخر يلغي الطلب.`,
    de: (n) =>
      `Du hast hier ${n} ${n === 1 ? 'Ding' : 'Dinge'} gespeichert. Wenn du einem anderen Zuhause beitrittst, ${n === 1 ? 'bleibt es' : 'bleiben sie'} zurück und niemand sonst kann darauf zugreifen. Antworte mit JA zum Fortfahren, alles andere bricht ab.`,
    es: (n) =>
      `Tienes ${n} ${n === 1 ? 'cosa guardada' : 'cosas guardadas'} aquí. Si te unes a otro hogar, ${n === 1 ? 'se queda' : 'se quedan'} atrás y nadie más puede llegar a ${n === 1 ? 'ella' : 'ellas'}. Responde SÍ para continuar, cualquier otra cosa cancela.`,
    fr: (n) =>
      `Tu as ${n} ${n === 1 ? 'chose enregistrée' : 'choses enregistrées'} ici. Si tu rejoins une autre maison, ${n === 1 ? 'elle reste' : 'elles restent'} sur place et personne d'autre ne peut y accéder. Réponds OUI pour continuer, toute autre réponse annule.`,
  },
  joinLeaveCancelled: {
    en: "OK, you stay where you are. I didn't ask anyone.",
    ar: 'حسناً، بقيت في مكانك. لم أطلب من أحد شيئاً.',
    de: 'Okay, du bleibst, wo du bist. Ich habe niemanden gefragt.',
    es: 'De acuerdo, te quedas donde estás. No le pregunté a nadie.',
    fr: "D'accord, tu restes où tu es. Je n'ai demandé à personne.",
  },
  joinPending: {
    en: 'I already asked the owner of that home. Ask them for the 4-digit code and text it to me here. It works for 15 minutes.',
    ar: 'سبق أن سألت صاحب ذلك البيت. اطلب منه الرمز المكوّن من 4 أرقام وأرسله لي هنا. يعمل لمدة 15 دقيقة.',
    de: 'Ich habe die Person, der dieses Zuhause gehört, schon gefragt. Frag sie nach dem 4-stelligen Code und schick ihn mir hier. Er gilt 15 Minuten.',
    es: 'Ya se lo pregunté al dueño de ese hogar. Pídele el código de 4 dígitos y envíamelo aquí. Funciona durante 15 minutos.',
    fr: "J'ai déjà demandé au propriétaire de cette maison. Demande-lui le code à 4 chiffres et envoie-le-moi ici. Il est valable 15 minutes.",
  },
  // The person is named when they have told us their name ("Tom (***14)"), else only the masked contact ("Someone (***14)").
  joinOwnerAsk: {
    en: (hint, pin, name) =>
      `${name || 'Someone'} (${hint}) wants to join your home. If you know them, give them this code: ${pin}\nIt works for 15 minutes. If you don't know them, just ignore this message.`,
    ar: (hint, pin, name) =>
      `${name || 'شخص'} (${hint}) يريد الانضمام إلى بيتك. إذا كنت تعرفه، أعطه هذا الرمز: ${pin}\nيعمل لمدة 15 دقيقة. إذا كنت لا تعرفه، تجاهل هذه الرسالة.`,
    de: (hint, pin, name) =>
      `${name || 'Jemand'} (${hint}) möchte deinem Zuhause beitreten. Wenn du die Person kennst, gib ihr diesen Code: ${pin}\nEr gilt 15 Minuten. Wenn du die Person nicht kennst, ignoriere diese Nachricht einfach.`,
    es: (hint, pin, name) =>
      `${name || 'Alguien'} (${hint}) quiere unirse a tu hogar. Si lo conoces, dale este código: ${pin}\nFunciona durante 15 minutos. Si no lo conoces, ignora este mensaje.`,
    fr: (hint, pin, name) =>
      `${name || "Quelqu'un"} (${hint}) veut rejoindre ta maison. Si tu le connais, donne-lui ce code : ${pin}\nIl est valable 15 minutes. Si tu ne le connais pas, ignore simplement ce message.`,
  },
  joinOwnerJoined: {
    en: (hint, name) => `${name ? `${name} (${hint})` : hint} joined your home. What they may delete or erase can be changed in your dashboard.`,
    ar: (hint, name) => `${name ? `${name} (${hint})` : hint} انضم إلى بيتك. يمكنك تغيير ما يحق له حذفه أو مسحه من لوحة التحكم.`,
    de: (hint, name) => `${name ? `${name} (${hint})` : hint} ist deinem Zuhause beigetreten. Was die Person löschen darf, kannst du im Dashboard ändern.`,
    es: (hint, name) => `${name ? `${name} (${hint})` : hint} se unió a tu hogar. Lo que puede borrar lo cambias en tu panel.`,
    fr: (hint, name) => `${name ? `${name} (${hint})` : hint} a rejoint ta maison. Ce que la personne peut supprimer ou effacer se change dans ton tableau de bord.`,
  },
  joinWrongCode: {
    en: (left) => `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.`,
    ar: (left) => `هذا الرمز غير صحيح. ${left === 1 ? 'بقيت لك محاولة واحدة.' : left === 2 ? 'بقيت لك محاولتان.' : `بقيت لك ${left} محاولات.`}`,
    de: (left) => `Das ist nicht der richtige Code. Noch ${left} ${left === 1 ? 'Versuch' : 'Versuche'}.`,
    es: (left) => `Ese código no es correcto. ${left === 1 ? 'Te queda 1 intento' : `Te quedan ${left} intentos`}.`,
    fr: (left) => `Ce code n'est pas le bon. Il te reste ${left} ${left === 1 ? 'essai' : 'essais'}.`,
  },
  joinLocked: {
    en: 'Too many wrong codes. To keep everyone safe, you can ask to join that home again in an hour.',
    ar: 'رموز خاطئة كثيرة. حفاظاً على أمان الجميع، يمكنك طلب الانضمام إلى ذلك البيت مرة أخرى بعد ساعة.',
    de: 'Zu viele falsche Codes. Zur Sicherheit aller kannst du in einer Stunde noch einmal anfragen, ob du diesem Zuhause beitreten darfst.',
    es: 'Demasiados códigos incorrectos. Para la seguridad de todos, podrás volver a pedir unirte a ese hogar dentro de una hora.',
    fr: "Trop de codes incorrects. Pour la sécurité de tous, tu pourras redemander à rejoindre cette maison dans une heure.",
  },
  joinExpired: {
    en: "That code has expired. Send JOIN with the home's invite code again to ask for a new one.",
    ar: 'انتهت صلاحية هذا الرمز. أرسل JOIN مع رمز دعوة البيت مرة أخرى لطلب رمز جديد.',
    de: 'Dieser Code ist abgelaufen. Schick JOIN mit dem Einladungscode des Zuhauses noch einmal, um einen neuen anzufordern.',
    es: 'Ese código caducó. Envía JOIN con el código de invitación del hogar otra vez para pedir uno nuevo.',
    fr: "Ce code a expiré. Renvoie JOIN avec le code d'invitation de la maison pour en demander un nouveau.",
  },
  joinTryLater: {
    en: 'Too many tries. Please try again later.',
    ar: 'محاولات كثيرة. حاول مرة أخرى لاحقاً.',
    de: 'Zu viele Versuche. Bitte versuche es später noch einmal.',
    es: 'Demasiados intentos. Inténtalo de nuevo más tarde.',
    fr: 'Trop de tentatives. Réessaie plus tard.',
  },
  joinOwnerUnreachable: {
    en: "I can't reach the owner of that home right now, so I can't add you. Please try again later.",
    ar: 'لا أستطيع الوصول إلى صاحب ذلك البيت الآن، لذلك لا أستطيع إضافتك. حاول مرة أخرى لاحقاً.',
    de: 'Ich erreiche die Person, der dieses Zuhause gehört, gerade nicht und kann dich deshalb nicht hinzufügen. Bitte versuche es später noch einmal.',
    es: 'Ahora mismo no puedo contactar al dueño de ese hogar, así que no puedo añadirte. Inténtalo de nuevo más tarde.',
    fr: "Je n'arrive pas à joindre le propriétaire de cette maison pour le moment, je ne peux donc pas t'ajouter. Réessaie plus tard.",
  },
  joinDenied: {
    en: 'The owner of that home did not approve your request.',
    ar: 'لم يوافق صاحب ذلك البيت على طلبك.',
    de: 'Die Person, der dieses Zuhause gehört, hat deine Anfrage nicht bestätigt.',
    es: 'El dueño de ese hogar no aprobó tu solicitud.',
    fr: "Le propriétaire de cette maison n'a pas approuvé ta demande.",
  },
  // ---- names, and how to add people ----
  // One short extra line after a reply or a welcome, asked once per member. Nobody has to answer.
  nameAsk: {
    en: 'By the way, what should I call you? Just reply with your name, or ignore this.',
    ar: 'بالمناسبة، بماذا أناديك؟ أرسل لي اسمك فقط، أو تجاهل هذا السؤال.',
    de: 'Übrigens, wie soll ich dich nennen? Antworte einfach mit deinem Namen oder ignoriere das.',
    es: 'Por cierto, ¿cómo te llamo? Respóndeme solo con tu nombre, o ignora esto.',
    fr: 'Au fait, comment dois-je t\'appeler ? Réponds simplement avec ton prénom, ou ignore ceci.',
    ...MORE_LANGUAGES.nameAsk,
  },
  inviteHelpOwner: {
    en: (code) =>
      `To add someone, ask them to text me:\nJOIN ${code}\nI'll send you a 4-digit code to give them. Or add their number or e-mail in your dashboard (text DASHBOARD) and they're in as soon as they write to me.`,
    ar: (code) =>
      `لإضافة شخص، اطلب منه أن يرسل لي:\nJOIN ${code}\nسأرسل لك رمزاً من 4 أرقام لتعطيه إياه. أو أضف رقمه أو بريده الإلكتروني في لوحة التحكم (أرسل DASHBOARD) فيدخل بمجرد أن يراسلني.`,
    de: (code) =>
      `Um jemanden hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}\nDann schicke ich dir einen 4-stelligen Code, den du ihr gibst. Oder trage ihre Nummer oder E-Mail im Dashboard ein (schreib DASHBOARD), dann ist sie dabei, sobald sie mir schreibt.`,
    es: (code) =>
      `Para añadir a alguien, pídele que me escriba:\nJOIN ${code}\nTe envío un código de 4 dígitos para que se lo des. O añade su número o e-mail en tu panel (escribe DASHBOARD) y entra en cuanto me escriba.`,
    fr: (code) =>
      `Pour ajouter quelqu'un, demande-lui de m'écrire :\nJOIN ${code}\nJe t'envoie un code à 4 chiffres à lui donner. Ou ajoute son numéro ou son e-mail dans ton tableau de bord (écris DASHBOARD) et la personne est dedans dès qu'elle m'écrit.`,
  },
  inviteHelpMember: {
    en: (code) => `To add someone, ask them to text me:\nJOIN ${code}\nI'll ask the owner of the home, who gives them a 4-digit code to confirm.`,
    ar: (code) => `لإضافة شخص، اطلب منه أن يرسل لي:\nJOIN ${code}\nسأسأل صاحب البيت، وهو يعطيه رمزاً من 4 أرقام للتأكيد.`,
    de: (code) =>
      `Um jemanden hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}\nIch frage die Person, der das Zuhause gehört, und sie gibt einen 4-stelligen Code zur Bestätigung weiter.`,
    es: (code) => `Para añadir a alguien, pídele que me escriba:\nJOIN ${code}\nSe lo pregunto al dueño del hogar, que le da un código de 4 dígitos para confirmar.`,
    fr: (code) =>
      `Pour ajouter quelqu'un, demande-lui de m'écrire :\nJOIN ${code}\nJe demande au propriétaire de la maison, qui lui donne un code à 4 chiffres pour confirmer.`,
  },
  // What a member may do is the owner's choice (two rights per member: delete single things, erase the whole home). A
  // member without the right is told so, kindly, with the owner's name when it is known (`owner`, else '').
  eraseNotAllowed: {
    en: (owner) => `You're not allowed to erase the whole home, so nothing was changed. The owner of the home${ownerTag(owner)} can change that.`,
    ar: (owner) => `ليس لديك صلاحية مسح البيت كله، لذلك لم يتغير شيء. صاحب البيت${ownerTag(owner)} يستطيع تغيير ذلك.`,
    de: (owner) => `Du darfst nicht das ganze Zuhause löschen, deshalb wurde nichts geändert. Die Person, der das Zuhause gehört${ownerTag(owner)}, kann das ändern.`,
    es: (owner) => `No tienes permiso para borrar todo el hogar, así que no se cambió nada. El dueño del hogar${ownerTag(owner)} puede cambiarlo.`,
    fr: (owner) => `Tu n'as pas le droit d'effacer toute la maison, donc rien n'a été changé. Le propriétaire de la maison${ownerTag(owner)} peut changer ça.`,
  },
  deleteNotAllowed: {
    en: (owner) => `You're not allowed to delete things here, so nothing was changed. The owner of the home${ownerTag(owner)} can change that.`,
    ar: (owner) => `ليس لديك صلاحية حذف الأغراض هنا، لذلك لم يتغير شيء. صاحب البيت${ownerTag(owner)} يستطيع تغيير ذلك.`,
    de: (owner) => `Du darfst hier nichts löschen, deshalb wurde nichts geändert. Die Person, der das Zuhause gehört${ownerTag(owner)}, kann das ändern.`,
    es: (owner) => `No tienes permiso para borrar cosas aquí, así que no se cambió nada. El dueño del hogar${ownerTag(owner)} puede cambiarlo.`,
    fr: (owner) => `Tu n'as pas le droit de supprimer des choses ici, donc rien n'a été changé. Le propriétaire de la maison${ownerTag(owner)} peut changer ça.`,
  },
  // The same, when the other things the message asked for were done.
  deleteNotAllowedRest: {
    en: (owner) => `I did the rest, but I deleted nothing: you're not allowed to delete things here. The owner of the home${ownerTag(owner)} can change that.`,
    ar: (owner) => `نفّذت الباقي، لكنني لم أحذف شيئاً: ليس لديك صلاحية حذف الأغراض هنا. صاحب البيت${ownerTag(owner)} يستطيع تغيير ذلك.`,
    de: (owner) => `Das Übrige habe ich erledigt, aber nichts gelöscht: Du darfst hier nichts löschen. Die Person, der das Zuhause gehört${ownerTag(owner)}, kann das ändern.`,
    es: (owner) => `Hice el resto, pero no borré nada: no tienes permiso para borrar cosas aquí. El dueño del hogar${ownerTag(owner)} puede cambiarlo.`,
    fr: (owner) => `J'ai fait le reste, mais je n'ai rien supprimé : tu n'as pas le droit de supprimer des choses ici. Le propriétaire de la maison${ownerTag(owner)} peut changer ça.`,
  },
  // To the owner, when somebody else erased the home (an erase by the owner is not announced).
  erasedByMember: {
    en: (hint, name) => `${name || 'Someone'} (${hint}) erased your home's whole memory. You can choose who may do that in your dashboard (text DASHBOARD).`,
    ar: (hint, name) => `${name || 'شخص'} (${hint}) مسح كل ذاكرة بيتك. يمكنك تحديد من يملك هذه الصلاحية في لوحة التحكم (أرسل DASHBOARD).`,
    de: (hint, name) => `${name || 'Jemand'} (${hint}) hat das ganze Gedächtnis deines Zuhauses gelöscht. Wer das darf, legst du im Dashboard fest (schreib DASHBOARD).`,
    es: (hint, name) => `${name || 'Alguien'} (${hint}) borró toda la memoria de tu hogar. Puedes elegir quién puede hacerlo en tu panel (escribe DASHBOARD).`,
    fr: (hint, name) => `${name || "Quelqu'un"} (${hint}) a effacé toute la mémoire de ta maison. Tu peux choisir qui a le droit de le faire dans ton tableau de bord (écris DASHBOARD).`,
  },
  dashboardLink: {
    en: (url) => `Here is your dashboard link. It works once, for 15 minutes:\n${url}`,
    ar: (url) => `هذا رابط لوحة التحكم الخاصة ببيتك. يعمل مرة واحدة ولمدة 15 دقيقة:\n${url}`,
    de: (url) => `Hier ist dein Dashboard-Link. Er funktioniert einmal und gilt 15 Minuten:\n${url}`,
    es: (url) => `Aquí está el enlace de tu panel. Funciona una sola vez y durante 15 minutos:\n${url}`,
    fr: (url) => `Voici le lien de ton tableau de bord. Il ne fonctionne qu'une fois et reste valable 15 minutes :\n${url}`,
  },
  dashboardLinkRelative: {
    en: (path) =>
      `Your dashboard link is ready, but I don't know this app's web address. Open the app's website followed by this part (it works once, for 15 minutes):\n${path}`,
    ar: (path) =>
      `رابط لوحة التحكم جاهز، لكنني لا أعرف عنوان موقع التطبيق. افتح عنوان موقع التطبيق متبوعاً بهذا الجزء (يعمل مرة واحدة ولمدة 15 دقيقة):\n${path}`,
    de: (path) =>
      `Dein Dashboard-Link ist bereit, aber ich kenne die Webadresse dieser App nicht. Öffne die Website der App mit diesem Teil dahinter (er funktioniert einmal und gilt 15 Minuten):\n${path}`,
    es: (path) =>
      `El enlace de tu panel está listo, pero no conozco la dirección web de esta app. Abre el sitio de la app seguido de esta parte (funciona una sola vez y durante 15 minutos):\n${path}`,
    fr: (path) =>
      `Le lien de ton tableau de bord est prêt, mais je ne connais pas l'adresse web de cette appli. Ouvre le site de l'appli suivi de cette partie (valable une fois, 15 minutes) :\n${path}`,
  },
  dashboardOwnerOnly: {
    en: 'Only the owner of the home can open the dashboard.',
    ar: 'لوحة التحكم متاحة لصاحب البيت فقط.',
    de: 'Nur die Person, der das Zuhause gehört, kann das Dashboard öffnen.',
    es: 'Solo el dueño del hogar puede abrir el panel.',
    fr: 'Seul le propriétaire de la maison peut ouvrir le tableau de bord.',
  },
  // ---- the family's group chat (src/group.js, src/group-open.js) ----
  // The bot is called "Tag" there, in every language: that is the word people start their message with.
  // The how-to for a group: the name first, then the question. It never holds the invite code.
  groupHelp: {
    en: `I'm Tag, the shared memory of this home. Start with my name and ask me, like: "Tag, where is the charger?" People of this home can also tell me where things are, with a photo if they like.`,
    ar: `أنا Tag، ذاكرة هذا البيت المشتركة. ابدأ باسمي واسألني، مثلاً: "Tag، أين الشاحن؟" ويستطيع أهل البيت أيضاً أن يخبروني أين الأغراض، ولو بصورة.`,
    de: `Ich bin Tag, das gemeinsame Gedächtnis dieses Zuhauses. Fang mit meinem Namen an und frag mich, zum Beispiel: "Tag, wo ist das Ladegerät?" Wer zum Zuhause gehört, kann mir auch sagen, wo etwas liegt, gern mit einem Foto.`,
    es: `Soy Tag, la memoria compartida de este hogar. Empieza con mi nombre y pregúntame, por ejemplo: "Tag, ¿dónde está el cargador?" Quienes son del hogar también pueden decirme dónde están las cosas, incluso con una foto.`,
    fr: `Je suis Tag, la mémoire partagée de cette maison. Commence par mon nom et demande-moi, par exemple : "Tag, où est le chargeur ?" Les personnes de la maison peuvent aussi me dire où sont les choses, avec une photo si elles veulent.`,
  },
  // The first message of the group the bot opens itself: the same, with a hello. No link in it (Linq refuses one).
  groupFirst: {
    en: `Hi, I'm Tag, the shared memory of your home. Ask me here where things are: start with my name, like: Tag, where is the charger? People of this home can also tell me where they put things.`,
    ar: `أهلاً، أنا Tag، ذاكرة بيتكم المشتركة. اسألوني هنا أين الأغراض: ابدؤوا باسمي، مثلاً: Tag، أين الشاحن؟ ويستطيع أهل البيت أيضاً أن يخبروني أين وضعوا الأغراض.`,
    de: `Hallo, ich bin Tag, das gemeinsame Gedächtnis eures Zuhauses. Fragt mich hier, wo etwas ist: fangt mit meinem Namen an, zum Beispiel: Tag, wo ist das Ladegerät? Wer zum Zuhause gehört, kann mir auch sagen, wo etwas liegt.`,
    es: `Hola, soy Tag, la memoria compartida de vuestro hogar. Preguntadme aquí dónde están las cosas: empezad con mi nombre, por ejemplo: Tag, ¿dónde está el cargador? Quienes son del hogar también pueden decirme dónde dejan las cosas.`,
    fr: `Bonjour, je suis Tag, la mémoire partagée de votre maison. Demandez-moi ici où sont les choses : commencez par mon nom, par exemple : Tag, où est le chargeur ? Les personnes de la maison peuvent aussi me dire où elles rangent les choses.`,
  },
  // After the first answer in a group the owner called the bot in (the group is the home's from then on).
  groupLinked: {
    en: `From now on I answer here for your home. Everyone in this group can see my answers. Say "Tag, leave" and I stop.`,
    ar: `من الآن أجيب هنا باسم بيتك. يستطيع كل من في هذه المجموعة رؤية إجاباتي. قل "Tag، غادر" وسأتوقف.`,
    de: `Ab jetzt antworte ich hier für dein Zuhause. Alle in dieser Gruppe sehen meine Antworten. Sag "Tag, verlass die Gruppe" und ich höre auf.`,
    es: `Desde ahora respondo aquí por tu hogar. Todos en este grupo ven mis respuestas. Di "Tag, sal del grupo" y paro.`,
    fr: `Désormais je réponds ici pour ta maison. Tout le monde dans ce groupe voit mes réponses. Dis "Tag, quitte le groupe" et j'arrête.`,
  },
  groupNeedOwner: {
    en: `The owner of the home has to say "Tag, hi" here once, then I can answer in this group.`,
    ar: `على صاحب البيت أن يقول هنا مرة واحدة "Tag، مرحبا"، وبعدها أستطيع الإجابة في هذه المجموعة.`,
    de: `Die Person, der das Zuhause gehört, muss hier einmal "Tag, hallo" sagen, dann kann ich in dieser Gruppe antworten.`,
    es: `El dueño del hogar tiene que decir aquí una vez "Tag, hola", y entonces puedo responder en este grupo.`,
    fr: `Le propriétaire de la maison doit dire ici une fois "Tag, salut", et je pourrai répondre dans ce groupe.`,
  },
  groupStranger: {
    en: `I only know people who texted me privately first. Text me there, then ask me here.`,
    ar: `لا أعرف إلا من راسلني على انفراد أولاً. راسلني هناك ثم اسألني هنا.`,
    de: `Ich kenne nur Leute, die mir zuerst privat geschrieben haben. Schreib mir dort, dann kannst du mich hier fragen.`,
    es: `Solo conozco a quienes me escribieron antes en privado. Escríbeme allí y luego pregúntame aquí.`,
    fr: `Je ne connais que les personnes qui m'ont d'abord écrit en privé. Écris-moi là-bas, puis demande-moi ici.`,
  },
  groupLeft: {
    en: `OK, I'll stay quiet in this group. The owner of the home can bring me back with "Tag, hi".`,
    ar: `حسناً، سأبقى صامتاً في هذه المجموعة. يستطيع صاحب البيت إعادتي بقول "Tag، مرحبا".`,
    de: `Okay, ich bin in dieser Gruppe jetzt still. Die Person, der das Zuhause gehört, kann mich mit "Tag, hallo" zurückholen.`,
    es: `De acuerdo, me quedo en silencio en este grupo. El dueño del hogar puede volver a llamarme con "Tag, hola".`,
    fr: `D'accord, je reste silencieux dans ce groupe. Le propriétaire de la maison peut me rappeler avec "Tag, salut".`,
  },
  // Somebody who is not in the home may ask, nothing more. The code stays with the owner: it is never shown in a group.
  groupMembersOnly: {
    en: `Only people of this home can change things. Text me privately to join, the owner of the home has the code.`,
    ar: `يستطيع أهل هذا البيت فقط تغيير الأشياء. راسلني على انفراد للانضمام، وصاحب البيت لديه الرمز.`,
    de: `Nur Leute aus diesem Zuhause können etwas ändern. Schreib mir privat, um beizutreten, die Person, der das Zuhause gehört, hat den Code.`,
    es: `Solo las personas de este hogar pueden cambiar cosas. Escríbeme en privado para unirte, el dueño del hogar tiene el código.`,
    fr: `Seules les personnes de cette maison peuvent modifier les choses. Écris-moi en privé pour la rejoindre, le propriétaire de la maison a le code.`,
  },
  // The dashboard, JOIN and codes, invite help, erasing: never in a group.
  groupPrivate: {
    en: `That is for our private chat. Text me there.`,
    ar: `هذا للمحادثة الخاصة بيننا. راسلني هناك.`,
    de: `Das gehört in unseren privaten Chat. Schreib mir dort.`,
    es: `Eso es para nuestro chat privado. Escríbeme allí.`,
    fr: `Ça se règle dans notre discussion privée. Écris-moi là-bas.`,
  },
  // A thing kept secret from somebody at home (src/core/secret.js). These lines are written here and not by the model: they say
  // what the app really does. Who can see it, and until when. The day is the first one on which it is no secret any more.
  secretFromDate: {
    en: (who, many, day) => `🤫 ${who} won't see it here before ${day}.`,
    ar: (who, many, day) => `🤫 لن يراه ${who} هنا قبل ${day}.`,
    de: (who, many, day) => `🤫 ${who} ${many ? 'sehen' : 'sieht'} das hier nicht vor dem ${day}.`,
    es: (who, many, day) => `🤫 ${who} no ${many ? 'lo verán' : 'lo verá'} aquí antes del ${day}.`,
    fr: (who, many, day) => `🤫 ${who} ne ${many ? 'le verront' : 'le verra'} pas ici avant le ${day}.`,
  },
  secretFromOpen: {
    en: (who) => `🤫 ${who} won't see it here until you tell me.`,
    ar: (who) => `🤫 لن يراه ${who} هنا حتى تخبرني.`,
    de: (who, many) => `🤫 ${who} ${many ? 'sehen' : 'sieht'} das hier erst, wenn du es mir sagst.`,
    es: (who, many) => `🤫 ${who} no ${many ? 'lo verán' : 'lo verá'} aquí hasta que me lo digas.`,
    fr: (who, many) => `🤫 ${who} ne ${many ? 'le verront' : 'le verra'} pas ici tant que tu ne me le dis pas.`,
  },
  secretOnlyDate: {
    en: (day) => `🤫 Only you can see it before ${day}.`,
    ar: (day) => `🤫 أنت وحدك تستطيع رؤيته قبل ${day}.`,
    de: (day) => `🤫 Nur du kannst es vor dem ${day} sehen.`,
    es: (day) => `🤫 Solo tú puedes verlo antes del ${day}.`,
    fr: (day) => `🤫 Toi seul peux le voir avant le ${day}.`,
  },
  secretOnlyOpen: {
    en: `🤫 Only you can see it until you tell me.`,
    ar: `🤫 أنت وحدك تستطيع رؤيته حتى تخبرني.`,
    de: `🤫 Nur du kannst es sehen, bis du es mir sagst.`,
    es: `🤫 Solo tú puedes verlo hasta que me lo digas.`,
    fr: `🤫 Toi seul peux le voir tant que tu ne me le dis pas.`,
  },
  secretOpened: {
    en: `Not a secret any more: everybody at home can see it.`,
    ar: `لم يعد سراً: يستطيع الجميع في البيت رؤيته.`,
    de: `Kein Geheimnis mehr: Alle zu Hause können es sehen.`,
    es: `Ya no es un secreto: todos en casa pueden verlo.`,
    fr: `Ce n'est plus un secret : tout le monde à la maison peut le voir.`,
  },
  // Only the person who keeps a secret may open or change it. The name is theirs when they have one.
  secretNotYours: {
    en: (name) => (name ? `Only ${name} can change this secret.` : `Only the person who saved it can change this secret.`),
    ar: (name) => (name ? `فقط ${name} يستطيع تغيير هذا السر.` : `فقط من حفظه يستطيع تغيير هذا السر.`),
    de: (name) => (name ? `Nur ${name} kann dieses Geheimnis ändern.` : `Nur die Person, die es gespeichert hat, kann dieses Geheimnis ändern.`),
    es: (name) => (name ? `Solo ${name} puede cambiar este secreto.` : `Solo quien lo guardó puede cambiar este secreto.`),
    fr: (name) => (name ? `Seul(e) ${name} peut modifier ce secret.` : `Seule la personne qui l'a enregistré peut modifier ce secret.`),
  },
  // Hiding a thing from the others is for the one who saved it: nobody else may hide it (not even the owner), and nothing was changed.
  hideNotYours: {
    en: 'You can only hide things you saved yourself. Nothing was changed.',
    ar: 'يمكنك إخفاء الأغراض التي حفظتها بنفسك فقط. لم يتغير شيء.',
    de: 'Du kannst nur Dinge verstecken, die du selbst gespeichert hast. Es wurde nichts geändert.',
    es: 'Solo puedes ocultar cosas que guardaste tú. No cambié nada.',
    fr: "Tu ne peux cacher que les choses que tu as enregistrées toi-même. Je n'ai rien changé.",
  },
  // A secret is never kept in the family's group: everybody in it reads along.
  groupSecret: {
    en: `Everybody reads along here, so I can't keep a secret in this chat. Tell me in our private chat.`,
    ar: `الجميع يقرأ هنا، فلا أستطيع حفظ سر في هذه المحادثة. أخبرني في محادثتنا الخاصة.`,
    de: `Hier lesen alle mit, deshalb kann ich in diesem Chat kein Geheimnis bewahren. Sag es mir in unserem privaten Chat.`,
    es: `Aquí todos leen, así que no puedo guardar un secreto en este chat. Cuéntamelo en nuestro chat privado.`,
    fr: `Tout le monde lit ici, je ne peux donc pas garder de secret dans ce groupe. Dis-le-moi dans notre discussion privée.`,
  },
  // The one answer to a question about presents that finds none this person may know about: the same whether there is one or not.
  presentSilent: {
    en: `🎁 I never talk about presents or secrets, whether there is one or not. No peeking!`,
    ar: `🎁 لا أتحدث أبدًا عن الهدايا أو الأسرار، سواء وُجدت أم لا.`,
    de: `🎁 Über Geschenke und Geheimnisse verrate ich nie etwas, egal ob es welche gibt oder nicht.`,
    es: `🎁 Nunca hablo de regalos ni de secretos, los haya o no.`,
    fr: `🎁 Je ne parle jamais des cadeaux ni des secrets, qu'il y en ait ou non.`,
  },
  // "I moved the charger", and two saved things are a charger (src/core/alike.js): nothing is changed before the member says which one.
  whichOne: {
    en: (names) => `Which one do you mean: ${orList(names, 'or')}?`,
    ar: (names) => `أيّها تقصد: ${orList(names, 'أم')}؟`,
    de: (names) => `Welches davon meinst du: ${orList(names, 'oder')}?`,
    es: (names) => `¿Cuál de estos: ${orList(names, 'o')}?`,
    fr: (names) => `Lequel veux-tu dire : ${orList(names, 'ou')} ?`,
  },
  whichOfMany: {
    en: (n) => `I have ${n} things that fit. Which one do you mean?`,
    ar: (n) => `عندي ${n} أشياء تنطبق عليها كلماتك. أيّها تقصد؟`,
    de: (n) => `Dazu passen ${n} Dinge. Welches davon meinst du?`,
    es: (n) => `Tengo ${n} cosas que encajan. ¿Cuál de ellas?`,
    fr: (n) => `${n} choses correspondent. Laquelle veux-tu dire ?`,
  },
  // The question for the place of something the member wants kept secret, when the model's own question promised something.
  wherePut: {
    en: `Where did you put it?`,
    ar: `أين وضعته؟`,
    de: `Wo hast du es hingelegt?`,
    es: `¿Dónde lo pusiste?`,
    fr: `Où l'as-tu mis ?`,
  },
  // The owner asks the bot to open the group chat (private chat only).
  groupOpenAsk: {
    en: (n) => `I'll open one group chat with the ${n} people of your home. Everyone in it will see each other's number. Reply YES to open it.`,
    ar: (n) => `سأفتح مجموعة محادثة واحدة مع الأشخاص الـ ${n} من بيتك. سيرى كل من فيها أرقام الآخرين. أرسل نعم لفتحها.`,
    de: (n) => `Ich öffne einen Gruppenchat mit den ${n} Personen deines Zuhauses. Alle darin sehen gegenseitig ihre Nummer. Antworte mit JA, um ihn zu öffnen.`,
    es: (n) => `Voy a abrir un chat de grupo con las ${n} personas de tu hogar. Todos verán el número de los demás. Responde SÍ para abrirlo.`,
    fr: (n) => `J'ouvre une discussion de groupe avec les ${n} personnes de ta maison. Tout le monde y verra le numéro des autres. Réponds OUI pour l'ouvrir.`,
  },
  groupOpenCancelled: {
    en: `OK, I did not open a group chat.`,
    ar: `حسناً، لم أفتح مجموعة محادثة.`,
    de: `Okay, ich habe keinen Gruppenchat geöffnet.`,
    es: `De acuerdo, no abrí ningún chat de grupo.`,
    fr: `D'accord, je n'ai pas ouvert de discussion de groupe.`,
  },
  groupOpenNeedMore: {
    en: (code) => `To open a group chat, at least one more person of your home has to text me first. Ask them to text me:\nJOIN ${code}`,
    ar: (code) => `لفتح مجموعة محادثة، يجب أن يراسلني شخص آخر على الأقل من بيتك أولاً. اطلب منه أن يرسل لي:\nJOIN ${code}`,
    de: (code) => `Für einen Gruppenchat muss mir mindestens eine weitere Person aus deinem Zuhause zuerst schreiben. Sie soll mir schreiben:\nJOIN ${code}`,
    es: (code) => `Para abrir un chat de grupo, al menos otra persona de tu hogar tiene que escribirme antes. Pídele que me escriba:\nJOIN ${code}`,
    fr: (code) => `Pour ouvrir une discussion de groupe, au moins une autre personne de ta maison doit d'abord m'écrire. Demande-lui de m'écrire :\nJOIN ${code}`,
  },
  groupOpenOwnerOnly: {
    en: `Only the owner of the home can ask me to open a group chat.`,
    ar: `يستطيع صاحب البيت فقط أن يطلب مني فتح مجموعة محادثة.`,
    de: `Nur die Person, der das Zuhause gehört, kann mich bitten, einen Gruppenchat zu öffnen.`,
    es: `Solo el dueño del hogar puede pedirme que abra un chat de grupo.`,
    fr: `Seul le propriétaire de la maison peut me demander d'ouvrir une discussion de groupe.`,
  },
  groupOpenUnavailable: {
    en: `I can't open a group chat right now.`,
    ar: `لا أستطيع فتح مجموعة محادثة الآن.`,
    de: `Ich kann gerade keinen Gruppenchat öffnen.`,
    es: `Ahora mismo no puedo abrir un chat de grupo.`,
    fr: `Je ne peux pas ouvrir de discussion de groupe pour le moment.`,
  },
  groupOpenFailed: {
    en: `That didn't work: I couldn't reach enough people of your home to open the group. Please try again in a moment.`,
    ar: `لم تنجح العملية: لم أستطع الوصول إلى عدد كافٍ من أهل بيتك لفتح المجموعة. حاول مرة أخرى بعد قليل.`,
    de: `Das hat nicht geklappt: Ich habe nicht genug Leute aus deinem Zuhause erreicht, um die Gruppe zu öffnen. Bitte versuche es gleich noch einmal.`,
    es: `No funcionó: no pude contactar a suficientes personas de tu hogar para abrir el grupo. Inténtalo de nuevo en un momento.`,
    fr: `Ça n'a pas marché : je n'ai pas pu joindre assez de personnes de ta maison pour ouvrir le groupe. Réessaie dans un instant.`,
  },
  groupOpened: {
    en: (n) => `Done: I opened a group chat with the ${n} people of your home. Ask me there, starting with my name: Tag, where is the charger?`,
    ar: (n) => `تم: فتحت مجموعة محادثة مع الأشخاص الـ ${n} من بيتك. اسألني هناك وابدأ باسمي: Tag، أين الشاحن؟`,
    de: (n) => `Erledigt: Ich habe einen Gruppenchat mit den ${n} Personen deines Zuhauses geöffnet. Frag mich dort, mit meinem Namen am Anfang: Tag, wo ist das Ladegerät?`,
    es: (n) => `Listo: abrí un chat de grupo con las ${n} personas de tu hogar. Pregúntame allí, empezando con mi nombre: Tag, ¿dónde está el cargador?`,
    fr: (n) => `C'est fait : j'ai ouvert une discussion de groupe avec les ${n} personnes de ta maison. Demande-moi là-bas, en commençant par mon nom : Tag, où est le chargeur ?`,
  },
  // ---- the home list as a PDF (src/home-export.js, rendered in a Luxor sandbox, src/luxor.js) ----
  listAck: {
    en: 'Putting your home list together, about 30 seconds.',
    ar: 'أجهّز قائمة بيتك الآن، يستغرق ذلك حوالي 30 ثانية.',
    de: 'Ich stelle die Liste deines Zuhauses zusammen, das dauert etwa 30 Sekunden.',
    es: 'Estoy preparando la lista de tu hogar, tarda unos 30 segundos.',
    fr: 'Je prépare la liste de ta maison, ça prend environ 30 secondes.',
  },
  listEmpty: {
    en: "There's nothing saved in your home yet, so there's no list to make. Tell me where you put something and I'll start one.",
    ar: 'لا يوجد شيء محفوظ في بيتك بعد، لذلك لا توجد قائمة. أخبرني أين وضعت شيئاً وسأبدأ واحدة.',
    de: 'In deinem Zuhause ist noch nichts gespeichert, also gibt es keine Liste. Sag mir, wo du etwas hingelegt hast, dann fange ich eine an.',
    es: 'Todavía no hay nada guardado en tu hogar, así que no hay lista. Dime dónde pusiste algo y empiezo una.',
    fr: "Il n'y a encore rien d'enregistré dans ta maison, donc pas de liste. Dis-moi où tu as rangé quelque chose et j'en commence une.",
  },
  listUnavailable: {
    en: "I can't make the list right now, please try again later.",
    ar: 'لا أستطيع إعداد القائمة الآن، حاول مرة أخرى لاحقاً.',
    de: 'Ich kann die Liste gerade nicht erstellen, bitte versuche es später noch einmal.',
    es: 'No puedo preparar la lista ahora mismo, inténtalo de nuevo más tarde.',
    fr: 'Je ne peux pas préparer la liste pour le moment, réessaie plus tard.',
  },
  listLimit: {
    en: 'I already made a few lists for your home in the last hour. Please ask again a little later.',
    ar: 'أعددت عدة قوائم لبيتك خلال الساعة الأخيرة. اطلب مرة أخرى بعد قليل.',
    de: 'Ich habe in der letzten Stunde schon einige Listen für dein Zuhause erstellt. Bitte frag in einer Weile noch einmal.',
    es: 'Ya preparé varias listas de tu hogar en la última hora. Pídemela otra vez un poco más tarde.',
    fr: "J'ai déjà préparé plusieurs listes pour ta maison dans la dernière heure. Redemande un peu plus tard.",
  },
  listSendFailed: {
    en: "I made your list but couldn't send the file. Please ask me again in a moment.",
    ar: 'أعددت قائمتك لكن لم أستطع إرسال الملف. اطلبها مني مرة أخرى بعد قليل.',
    de: 'Ich habe deine Liste erstellt, konnte die Datei aber nicht senden. Bitte frag gleich noch einmal.',
    es: 'Preparé tu lista pero no pude enviar el archivo. Pídemela otra vez en un momento.',
    fr: "J'ai préparé ta liste mais je n'ai pas pu envoyer le fichier. Redemande-la dans un instant.",
  },
  // ---- the picture of the house (src/house-picture.js, drawn in a Luxor sandbox) ----
  houseAck: {
    en: 'Drawing your house, a few seconds.',
    ar: 'أرسم بيتك الآن، بضع ثوانٍ.',
    de: 'Ich zeichne dein Zuhause, das dauert ein paar Sekunden.',
    es: 'Estoy dibujando tu hogar, unos segundos.',
    fr: 'Je dessine ta maison, quelques secondes.',
  },
  houseEmpty: {
    en: "There's nothing saved in your home yet, so there's nothing to draw. Tell me where you put something and your house will start to fill.",
    ar: 'لا يوجد شيء محفوظ في بيتك بعد، لذلك لا يوجد ما أرسمه. أخبرني أين وضعت شيئاً وسيبدأ بيتك بالامتلاء.',
    de: 'In deinem Zuhause ist noch nichts gespeichert, also gibt es nichts zu zeichnen. Sag mir, wo du etwas hingelegt hast, dann füllt sich dein Haus.',
    es: 'Todavía no hay nada guardado en tu hogar, así que no hay nada que dibujar. Dime dónde pusiste algo y tu casa empezará a llenarse.',
    fr: "Il n'y a encore rien d'enregistré dans ta maison, donc rien à dessiner. Dis-moi où tu as rangé quelque chose et ta maison va se remplir.",
  },
  houseUnavailable: {
    en: "I can't draw the house right now, please try again later.",
    ar: 'لا أستطيع رسم البيت الآن، حاول مرة أخرى لاحقاً.',
    de: 'Ich kann das Haus gerade nicht zeichnen, bitte versuche es später noch einmal.',
    es: 'No puedo dibujar la casa ahora mismo, inténtalo de nuevo más tarde.',
    fr: 'Je ne peux pas dessiner la maison pour le moment, réessaie plus tard.',
  },
  houseLimit: {
    en: 'I already drew your house a few times in the last hour. Please ask again a little later.',
    ar: 'رسمت بيتك عدة مرات خلال الساعة الأخيرة. اطلب مرة أخرى بعد قليل.',
    de: 'Ich habe dein Haus in der letzten Stunde schon einige Male gezeichnet. Bitte frag in einer Weile noch einmal.',
    es: 'Ya dibujé tu casa varias veces en la última hora. Pídemelo otra vez un poco más tarde.',
    fr: "J'ai déjà dessiné ta maison plusieurs fois dans la dernière heure. Redemande un peu plus tard.",
  },
  houseSendFailed: {
    en: "I drew your house but couldn't send the picture. Please ask me again in a moment.",
    ar: 'رسمت بيتك لكن لم أستطع إرسال الصورة. اطلبها مني مرة أخرى بعد قليل.',
    de: 'Ich habe dein Haus gezeichnet, konnte das Bild aber nicht senden. Bitte frag gleich noch einmal.',
    es: 'Dibujé tu casa pero no pude enviar la imagen. Pídemela otra vez en un momento.',
    fr: "J'ai dessiné ta maison mais je n'ai pas pu envoyer l'image. Redemande-la dans un instant.",
  },
  // The words inside the PDF itself (src/home-list.js).
  listHeading: {
    en: 'Home inventory',
    ar: 'جرد البيت',
    de: 'Inventar des Zuhauses',
    es: 'Inventario del hogar',
    fr: 'Inventaire de la maison',
  },
  listHomeName: {
    en: 'Our home',
    ar: 'بيتنا',
    de: 'Unser Zuhause',
    es: 'Nuestro hogar',
    fr: 'Notre maison',
  },
  listCounts: {
    en: (items, places, photos) =>
      `${items} ${items === 1 ? 'thing' : 'things'} in ${places} ${places === 1 ? 'place' : 'places'}${photos ? `, ${photos} ${photos === 1 ? 'photo' : 'photos'}` : ''}`,
    ar: (items, places, photos) => `${items} من الأغراض في ${places} من الأماكن${photos ? `، ${photos} من الصور` : ''}`,
    de: (items, places, photos) =>
      `${items} ${items === 1 ? 'Eintrag' : 'Einträge'} an ${places} ${places === 1 ? 'Ort' : 'Orten'}${photos ? `, ${photos} ${photos === 1 ? 'Foto' : 'Fotos'}` : ''}`,
    es: (items, places, photos) =>
      `${items} ${items === 1 ? 'objeto' : 'objetos'} en ${places} ${places === 1 ? 'lugar' : 'lugares'}${photos ? `, ${photos} ${photos === 1 ? 'foto' : 'fotos'}` : ''}`,
    fr: (items, places, photos) =>
      `${items} ${items === 1 ? 'objet' : 'objets'} dans ${places} ${places === 1 ? 'endroit' : 'endroits'}${photos ? `, ${photos} ${photos === 1 ? 'photo' : 'photos'}` : ''}`,
  },
  listSavedBy: {
    en: (name, date) => `Saved by ${name}, ${date}`,
    ar: (name, date) => `حُفظ بواسطة ${name}، ${date}`,
    de: (name, date) => `Gespeichert von ${name}, ${date}`,
    es: (name, date) => `Guardado por ${name}, ${date}`,
    fr: (name, date) => `Enregistré par ${name}, ${date}`,
  },
  // "With Maria since 3 Dec" and "Count: 4" under a thing in the list
  listHeldBy: {
    en: (who, date) => `With ${who} since ${date}`,
    ar: (who, date) => `عند ${who} منذ ${date}`,
    de: (who, date) => `Bei ${who} seit ${date}`,
    es: (who, date) => `Con ${who} desde el ${date}`,
    fr: (who, date) => `Chez ${who} depuis le ${date}`,
  },
  listCount: {
    en: (n) => `Count: ${n}`,
    ar: (n) => `العدد: ${n}`,
    de: (n) => `Anzahl: ${n}`,
    es: (n) => `Cantidad: ${n}`,
    fr: (n) => `Quantité : ${n}`,
  },
  listSomeone: {
    en: 'Someone',
    ar: 'شخص ما',
    de: 'Jemand',
    es: 'Alguien',
    fr: "Quelqu'un",
  },
  listNoPlace: {
    en: 'No place given',
    ar: 'بدون مكان محدد',
    de: 'Kein Ort angegeben',
    es: 'Sin lugar indicado',
    fr: 'Aucun endroit indiqué',
  },
  listPhotosOmitted: {
    en: (n) => `${n} ${n === 1 ? 'photo is' : 'photos are'} left out to keep this file small.`,
    ar: (n) => `تم حذف ${n} من الصور للحفاظ على صغر حجم هذا الملف.`,
    de: (n) => `${n} ${n === 1 ? 'Foto fehlt' : 'Fotos fehlen'}, damit diese Datei klein bleibt.`,
    es: (n) => `${n} ${n === 1 ? 'foto se dejó fuera' : 'fotos se dejaron fuera'} para que este archivo sea pequeño.`,
    fr: (n) => `${n} ${n === 1 ? 'photo est omise' : 'photos sont omises'} pour garder ce fichier léger.`,
  },
  listFooter: {
    en: 'Rendered in an isolated Luxor sandbox',
    ar: 'تم إنشاء هذا الملف داخل بيئة Luxor معزولة',
    de: 'In einer isolierten Luxor-Sandbox erstellt',
    es: 'Generado en un sandbox aislado de Luxor',
    fr: 'Généré dans un bac à sable Luxor isolé',
  },
  listFooterProof: {
    en: (session, chrome, secs) => `Session ${session}, Chrome ${chrome}, sandbox ready in ${secs} s`,
    ar: (session, chrome, secs) => `الجلسة ${session}، Chrome ${chrome}، جاهزة خلال ${secs} ثانية`,
    de: (session, chrome, secs) => `Sitzung ${session}, Chrome ${chrome}, Sandbox bereit nach ${secs} s`,
    es: (session, chrome, secs) => `Sesión ${session}, Chrome ${chrome}, sandbox listo en ${secs} s`,
    fr: (session, chrome, secs) => `Session ${session}, Chrome ${chrome}, bac à sable prêt en ${secs} s`,
  },
  help: {
    en: (code) =>
      `Here's how I work:\n- Tell me where something is: "scissors are in the kitchen drawer", or send a photo of it. A voice message works too.\n- Ask me later: "where are the scissors?" or "what's in the garage?"\n- Number your boxes: "box 7 is in the garage, it has the Christmas lights". Then ask "what's in box 7?"\n- Lent something? "I lent the drill to Sam", and I'll tell whoever asks.\n- Send a photo of your fridge and one of your pantry. Then ask "do we have flour?", "what can I cook?" or "what do we need to buy?"\n- Fix a mistake: "move the scissors to the shed", or just say you want to undo it, in your own words and in any language.\n- To add someone from your home, they text me:\nJOIN ${code}\n- The owner of the home can send DASHBOARD to get a link to manage the home.\n- Ask for "the list of everything" and I'll send you a PDF of your whole home, for the insurance for example.\n- Say "show me the house" and I draw it with everything in its room.\n- Say "forget everything" to wipe the memory (I'll ask first).`,
    ar: (code) =>
      `هكذا أعمل:\n- أخبرني أين شيء ما: "المقص في درج المطبخ"، أو أرسل صورة له. الرسالة الصوتية تعمل أيضاً.\n- اسألني لاحقاً: "أين المقص؟" أو "ماذا يوجد في المرآب؟"\n- رقّم صناديقك: "الصندوق 7 في المرآب وفيه أضواء العيد"، ثم اسأل "ماذا يوجد في الصندوق 7؟"\n- أعرت شيئاً؟ "أعرت المثقاب لسامر"، وسأخبر من يسأل عنه.\n- أرسل صورة للبراد وصورة للمونة، ثم اسأل "هل عندنا طحين؟" أو "ماذا أطبخ؟" أو "ماذا نحتاج أن نشتري؟"\n- صحح خطأ: "انقل المقص إلى المخزن"، أو قل بكلماتك وبأي لغة أنك تريد التراجع.\n- لإضافة شخص من بيتك، يرسل لي:\nJOIN ${code}\n- يمكن لصاحب البيت إرسال DASHBOARD للحصول على رابط لإدارة البيت.\n- اطلب "قائمة بكل شيء" وسأرسل لك ملف PDF بكل ما في بيتك، مثلاً للتأمين.\n- قل "فرجيني البيت" وسأرسمه لك مع كل غرض في غرفته.\n- قل "انس كل شيء" لمسح الذاكرة (سأسألك أولاً).`,
    de: (code) =>
      `So funktioniere ich:\n- Sag mir, wo etwas ist: "Die Schere liegt in der Küchenschublade", oder schick ein Foto davon. Eine Sprachnachricht geht auch.\n- Frag mich später: "Wo ist die Schere?" oder "Was ist in der Garage?"\n- Nummeriere deine Kisten: "Kiste 7 ist in der Garage, darin ist die Weihnachtsbeleuchtung". Dann frag "Was ist in Kiste 7?"\n- Etwas verliehen? "Ich habe Sam die Bohrmaschine geliehen", und ich sage es allen, die danach fragen.\n- Schick ein Foto vom Kühlschrank und eins vom Vorratsschrank. Dann frag "Haben wir Mehl?", "Was kann ich kochen?" oder "Was müssen wir einkaufen?"\n- Fehler korrigieren: "Leg die Schere in den Schuppen", oder sag einfach mit deinen eigenen Worten und in jeder Sprache, dass du es rückgängig machen willst.\n- Um jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}\n- Die Person, der das Zuhause gehört, kann DASHBOARD schicken und bekommt einen Link, um das Zuhause zu verwalten.\n- Bitte um "die Liste von allem" und ich schicke dir ein PDF von deinem ganzen Zuhause, zum Beispiel für die Versicherung.\n- Sag "zeig mir das Haus" und ich zeichne es mit allem in seinem Zimmer.\n- Sag "vergiss alles", um die Erinnerung zu löschen (ich frage vorher nach).`,
    es: (code) =>
      `Así funciono:\n- Dime dónde está algo: "las tijeras están en el cajón de la cocina", o envía una foto. También vale un mensaje de voz.\n- Pregúntame después: "¿dónde están las tijeras?" o "¿qué hay en el garaje?"\n- Numera tus cajas: "la caja 7 está en el garaje, tiene las luces de Navidad". Luego pregunta "¿qué hay en la caja 7?"\n- ¿Prestaste algo? "Le presté el taladro a Sam", y se lo diré a quien pregunte.\n- Envía una foto de la nevera y otra de la despensa. Luego pregunta "¿tenemos harina?", "¿qué puedo cocinar?" o "¿qué hay que comprar?"\n- Corrige un error: "mueve las tijeras al cobertizo", o di con tus propias palabras y en cualquier idioma que quieres deshacerlo.\n- Para añadir a alguien de tu hogar, que me escriba:\nJOIN ${code}\n- El dueño del hogar puede enviar DASHBOARD para recibir un enlace con el que gestionar el hogar.\n- Pídeme "la lista de todo" y te envío un PDF de todo tu hogar, por ejemplo para el seguro.\n- Di "muéstrame la casa" y la dibujo con todo en su habitación.\n- Di "olvida todo" para borrar la memoria (te preguntaré antes).`,
    fr: (code) =>
      `Voici comment je fonctionne :\n- Dis-moi où se trouve quelque chose : "les ciseaux sont dans le tiroir de la cuisine", ou envoie une photo. Un message vocal marche aussi.\n- Demande-moi plus tard : "où sont les ciseaux ?" ou "qu'est-ce qu'il y a dans le garage ?"\n- Numérote tes cartons : "le carton 7 est dans le garage, il contient les guirlandes de Noël". Puis demande "qu'est-ce qu'il y a dans le carton 7 ?"\n- Tu as prêté quelque chose ? "J'ai prêté la perceuse à Sam", et je le dirai à qui demande.\n- Envoie une photo du frigo et une du placard à provisions. Puis demande "on a de la farine ?", "qu'est-ce que je peux cuisiner ?" ou "qu'est-ce qu'il faut acheter ?"\n- Corrige une erreur : "mets les ciseaux dans la remise", ou dis simplement que tu veux annuler, avec tes propres mots et dans n'importe quelle langue.\n- Pour ajouter quelqu'un de ta maison, la personne m'écrit :\nJOIN ${code}\n- Le propriétaire de la maison peut envoyer DASHBOARD pour recevoir un lien afin de gérer la maison.\n- Demande "la liste de tout" et je t'envoie un PDF de toute ta maison, par exemple pour l'assurance.\n- Dis "montre-moi la maison" et je la dessine avec chaque chose dans sa pièce.\n- Dis "oublie tout" pour effacer la mémoire (je te demanderai d'abord).`,
  },
  // The brain (or the actions) failed: nothing was saved, so the member knows to send it again.
  tryAgain: {
    en: "Sorry, I couldn't process that just now, so nothing was saved. Please send it again in a moment.",
    ar: 'عذراً، لم أستطع معالجة ذلك الآن، لذلك لم يُحفظ شيء. أرسله مرة أخرى بعد قليل.',
    de: 'Entschuldige, das konnte ich gerade nicht verarbeiten, deshalb wurde nichts gespeichert. Bitte schick es gleich noch einmal.',
    es: 'Lo siento, no pude procesar eso ahora mismo, así que no se guardó nada. Envíalo de nuevo en un momento.',
    fr: "Désolé, je n'ai pas pu traiter ça pour le moment, donc rien n'a été enregistré. Renvoie-le dans un instant.",
  },
  // Only photos in the HEIC format were sent and there are no words yet: they are kept, and the next words are saved with them.
  photoConvert: {
    en: `I saved your photo, but I can't read the HEIC format yet. Please tell me in words what it shows and where you put it, for example: "scissors, kitchen drawer". To send a regular photo, choose Most Compatible under Settings, Camera, Formats, or send a screenshot instead.`,
    ar: 'حفظت صورتك، لكني لا أستطيع قراءة صيغة HEIC بعد. أخبرني بالكلمات ماذا تُظهر وأين وضعته، مثلاً: "المقص، درج المطبخ". ولإرسال صورة عادية، اختر "الأكثر توافقاً" من الإعدادات ثم الكاميرا ثم التنسيقات، أو أرسل لقطة شاشة بدلاً من ذلك.',
    de: `Ich habe dein Foto gespeichert, kann das Format HEIC aber noch nicht lesen. Sag mir bitte in Worten, was darauf zu sehen ist und wo du es hingelegt hast, zum Beispiel: "Schere, Küchenschublade". Für ein normales Foto stell am iPhone unter Einstellungen, Kamera, Formate "Maximale Kompatibilität" ein, oder schick stattdessen einen Screenshot.`,
    es: `Guardé tu foto, pero todavía no puedo leer el formato HEIC. Cuéntame con palabras qué muestra y dónde lo pusiste, por ejemplo: "tijeras, cajón de la cocina". Para enviar una foto normal, elige "Más compatible" en Ajustes, Cámara, Formatos, o envía una captura de pantalla.`,
    fr: `J'ai enregistré ta photo, mais je ne sais pas encore lire le format HEIC. Dis-moi avec des mots ce qu'elle montre et où tu l'as rangé, par exemple : "ciseaux, tiroir de la cuisine". Pour envoyer une photo normale, choisis "Le plus compatible" dans Réglages, Appareil photo, Formats, ou envoie une capture d'écran.`,
  },
  // The photo arrived and is readable, but nothing in it can be recognised.
  nothingSeen: {
    en: "I can't make out what is in this photo. Tell me in words what it is and where you put it, or send a clearer one.",
    ar: 'لا أستطيع تمييز ما في هذه الصورة. أخبرني بالكلمات ما هو وأين وضعته، أو أرسل صورة أوضح.',
    de: 'Ich kann auf diesem Foto nichts erkennen. Sag mir in Worten, was es ist und wo du es hingelegt hast, oder schick ein deutlicheres Foto.',
    es: 'No distingo qué hay en esta foto. Cuéntame con palabras qué es y dónde lo pusiste, o envía una más clara.',
    fr: "Je n'arrive pas à voir ce qu'il y a sur cette photo. Dis-moi avec des mots ce que c'est et où tu l'as rangé, ou envoie une photo plus nette.",
  },
  // Every photo of a message was left out. When the message had words too, they were not saved either.
  textNotSaved: {
    en: "Your message wasn't saved either, so please send it all again.",
    ar: 'ولم تُحفظ رسالتك أيضاً، لذلك أرسل كل شيء مرة أخرى.',
    de: 'Deine Nachricht wurde auch nicht gespeichert, schick bitte alles noch einmal.',
    es: 'Tu mensaje tampoco se guardó, así que envíalo todo de nuevo.',
    fr: "Ton message n'a pas été enregistré non plus, renvoie donc le tout.",
  },
  // More photos than one message can use: the first `max` were used.
  extraPhotos: {
    en: (max) => `I used the first ${max} photos, please send the rest in a second message.`,
    ar: (max) => `استخدمت أول ${max} صور، أرسل الباقي في رسالة ثانية.`,
    de: (max) => `Ich habe die ersten ${max} Fotos verwendet, schick den Rest bitte in einer zweiten Nachricht.`,
    es: (max) => `Usé las primeras ${max} fotos, envía el resto en un segundo mensaje.`,
    fr: (max) => `J'ai utilisé les ${max} premières photos, envoie le reste dans un deuxième message.`,
  },
  // Photos (or files) of a message that were left out, each with its real reason: (entries, only). An entry is a photo
  // number (1 = the first one sent, read as "did not arrive") or {n, reason}; n null is a file that was no picture.
  // `only`: it was the only attachment, so the text says "That photo" and no number.
  photosUnreadable: {
    en: photoNotice('en'),
    ar: photoNotice('ar'),
    de: photoNotice('de'),
    es: photoNotice('es'),
    fr: photoNotice('fr'),
  },
  forgetAsk: {
    en: (n) =>
      `This will permanently delete everything in your home's memory, for everyone (${n} ${n === 1 ? 'item' : 'items'} and all photos). Reply YES to confirm or NO to cancel.`,
    ar: (n) =>
      `سيؤدي هذا إلى حذف كل ما في ذاكرة بيتك نهائياً، للجميع (${n} من الأغراض وكل الصور). أرسل نعم للتأكيد أو لا للإلغاء.`,
    de: (n) =>
      `Damit wird alles im Gedächtnis deines Zuhauses endgültig gelöscht, für alle (${n} ${n === 1 ? 'Eintrag' : 'Einträge'} und alle Fotos). Antworte mit JA zum Bestätigen oder NEIN zum Abbrechen.`,
    es: (n) =>
      `Esto borrará para siempre todo lo que hay en la memoria de tu hogar, para todos (${n} ${n === 1 ? 'objeto' : 'objetos'} y todas las fotos). Responde SÍ para confirmar o NO para cancelar.`,
    fr: (n) =>
      `Cela supprimera définitivement tout ce qui se trouve dans la mémoire de ta maison, pour tout le monde (${n} ${n === 1 ? 'objet' : 'objets'} et toutes les photos). Réponds OUI pour confirmer ou NON pour annuler.`,
  },
  forgotten: {
    en: "Done. Your home's memory is now empty.",
    ar: 'تم. ذاكرة بيتك فارغة الآن.',
    de: 'Erledigt. Das Gedächtnis deines Zuhauses ist jetzt leer.',
    es: 'Listo. La memoria de tu hogar está vacía ahora.',
    fr: "C'est fait. La mémoire de ta maison est maintenant vide.",
  },
  forgetCancelled: {
    en: 'OK, I kept everything.',
    ar: 'حسناً، أبقيت كل شيء.',
    de: 'Okay, ich habe alles behalten.',
    es: 'De acuerdo, lo dejé todo como estaba.',
    fr: "D'accord, j'ai tout gardé.",
  },
  nothingToUndo: {
    en: "There's nothing to undo.",
    ar: 'لا يوجد شيء للتراجع عنه.',
    de: 'Es gibt nichts rückgängig zu machen.',
    es: 'No hay nada que deshacer.',
    fr: "Il n'y a rien à annuler.",
  },
  // Somebody else (or the page) changed the thing after the step that "undo" would take back: nothing is undone, and the step is dropped.
  undoStale: {
    en: 'Someone changed that since, so I undid nothing.',
    ar: 'غيّر شخص آخر ذلك منذ ذلك الحين، لذلك لم أتراجع عن شيء.',
    de: 'Das hat seitdem jemand anderes geändert, deshalb habe ich nichts rückgängig gemacht.',
    es: 'Alguien lo cambió desde entonces, así que no deshice nada.',
    fr: "Quelqu'un l'a modifié depuis, donc je n'ai rien annulé.",
  },
  // The record of a change ("Moved tent from attic to garage") is in English, so the others name the things only.
  undone: {
    en: (what) => `Undone: ${what}.`,
    ar: (_, names) => `تم التراجع عن آخر تغيير: ${names}.`,
    de: (_, names) => `Letzte Änderung rückgängig gemacht: ${names}.`,
    es: (_, names) => `Deshice el último cambio: ${names}.`,
    fr: (_, names) => `Dernier changement annulé : ${names}.`,
  },
  notFound: {
    en: "I couldn't find that item. Please say it again with the item's name.",
    ar: 'لم أجد ذلك الغرض. أعد المحاولة مع ذكر اسمه.',
    de: 'Ich habe diesen Gegenstand nicht gefunden. Sag es bitte noch einmal mit dem Namen des Gegenstands.',
    es: 'No encontré ese objeto. Dímelo otra vez con el nombre del objeto.',
    fr: "Je n'ai pas trouvé cet objet. Redis-le avec le nom de l'objet.",
  },
  done: { en: 'Done.', ar: 'تم.', de: 'Erledigt.', es: 'Hecho.', fr: "C'est fait." },
  // ---- "I can't find it": written from the real history, the brain's own reply is not used (traceReply) ----
  trailKnown: {
    en: "Here's what I know:",
    ar: 'هذا ما أعرفه:',
    de: 'Das weiß ich darüber:',
    es: 'Esto es lo que sé:',
    fr: 'Voici ce que je sais :',
  },
  trailEnd: {
    // nothing was changed by the question, and how to change it
    en: "If it turns up somewhere else, tell me where and I'll update it.",
    ar: 'إذا وجدته في مكان آخر، أخبرني أين وسأحدّث المكان.',
    de: 'Falls es woanders auftaucht, sag mir wo, dann ändere ich den Platz.',
    es: 'Si aparece en otro sitio, dime dónde y lo actualizo.',
    fr: 'Si tu le retrouves ailleurs, dis-moi où et je change la place.',
  },
  trailPlace: {
    // worded so that it fits one thing and several ("Spare keys")
    en: (name, place) => `${name} should be in ${place}.`,
    ar: (name, place) => `مكان ${name} هو ${place}.`,
    de: (name, place) => `Platz für ${name}: ${place}.`,
    es: (name, place) => `Lugar de ${name}: ${place}.`,
    fr: (name, place) => `Place de ${name} : ${place}.`,
  },
  trailHeld: {
    en: (who, date) => `${who} has had it since ${date}.`,
    ar: (who, date) => `هو عند ${who} منذ ${date}.`,
    de: (who, date) => `${who} hat es seit ${date}.`,
    es: (who, date) => `${who} lo tiene desde el ${date}.`,
    fr: (who, date) => `${who} l'a depuis le ${date}.`,
  },
  trailNoPlace: {
    // a thing lent out before its place was known: nothing to say about where it belongs
    en: (name) => `I don't have a place saved for ${name} yet.`,
    ar: (name) => `ما عندي مكان محفوظ لـ ${name} بعد.`,
    de: (name) => `Für ${name} habe ich noch keinen Platz gespeichert.`,
    es: (name) => `Todavía no tengo un lugar guardado para ${name}.`,
    fr: (name) => `Je n'ai pas encore de place enregistrée pour ${name}.`,
  },
  whereHome: {
    // asked in code when a thing was saved as lent (or came back) and the reply did not ask where it belongs
    en: (names) => `Where is ${names} usually kept at home?`,
    ar: (names) => `وين مكان ${names} المعتاد بالبيت؟`,
    de: (names) => `Wo hast du ${names} zu Hause normalerweise?`,
    es: (names) => `¿Dónde suele guardarse ${names} en casa?`,
    fr: (names) => `Où range-t-on d'habitude ${names} à la maison ?`,
  },
  trailPut: {
    en: (who, date) => `${who} put it there on ${date}.`,
    ar: (who, date) => `${who} وضعه هناك في ${date}.`,
    de: (who, date) => `${who} hat es am ${date} dort hingelegt.`,
    es: (who, date) => `${who} lo puso allí el ${date}.`,
    fr: (who, date) => `${who} l'a rangé là le ${date}.`,
  },
  trailMoved: {
    en: (who, date, from) => `${who} moved it there on ${date}, from ${from}.`,
    ar: (who, date, from) => `${who} نقله إلى هناك في ${date}، من ${from}.`,
    de: (who, date, from) => `${who} hat es am ${date} von ${from} dorthin gelegt.`,
    es: (who, date, from) => `${who} lo movió allí el ${date}, desde ${from}.`,
    fr: (who, date, from) => `${who} l'a déplacé là le ${date}, depuis ${from}.`,
  },
  // the person asking did it themselves
  trailPutYou: {
    en: (date) => `You put it there on ${date}.`,
    ar: (date) => `أنت وضعته هناك في ${date}.`,
    de: (date) => `Du hast es am ${date} dort hingelegt.`,
    es: (date) => `Lo pusiste allí el ${date}.`,
    fr: (date) => `Tu l'as rangé là le ${date}.`,
  },
  trailMovedYou: {
    en: (date, from) => `You moved it there on ${date}, from ${from}.`,
    ar: (date, from) => `أنت نقلته إلى هناك في ${date}، من ${from}.`,
    de: (date, from) => `Du hast es am ${date} von ${from} dorthin gelegt.`,
    es: (date, from) => `Lo moviste allí el ${date}, desde ${from}.`,
    fr: (date, from) => `Tu l'as déplacé là le ${date}, depuis ${from}.`,
  },
  // nobody with a name: "Member 1" says nothing to a family
  trailPutUnnamed: {
    en: (date) => `It has been there since ${date}.`,
    ar: (date) => `هو هناك منذ ${date}.`,
    de: (date) => `Es liegt dort seit ${date}.`,
    es: (date) => `Está allí desde el ${date}.`,
    fr: (date) => `Il est là depuis le ${date}.`,
  },
  trailMovedUnnamed: {
    en: (date, from) => `It was moved there on ${date}, from ${from}.`,
    ar: (date, from) => `نُقل إلى هناك في ${date}، من ${from}.`,
    de: (date, from) => `Es wurde am ${date} von ${from} dorthin gelegt.`,
    es: (date, from) => `Se movió allí el ${date}, desde ${from}.`,
    fr: (date, from) => `Il a été déplacé là le ${date}, depuis ${from}.`,
  },
};

/** " (Sara)" after "the owner of the home" when the owner's name is known, else nothing. */
const ownerTag = (owner) => (owner ? ` (${owner})` : '');

const call = (entry, lang, ...args) => {
  const v = entry[lang] ?? entry.en;
  return typeof v === 'function' ? v(...args) : v;
};

// ---- secrets: the lines the app says about them (src/core/secret.js) ----

const DAY_LOCALES = { en: 'en-US', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ar: 'ar-u-nu-latn' };

/** "December 26", "26. Dezember": a YYYY-MM-DD day in the words of a language. */
function longDay(day, lang) {
  return new Intl.DateTimeFormat(DAY_LOCALES[lang] ?? DAY_LOCALES.en, { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

/**
 * What the app says after a thing was kept secret or opened: who cannot see it, and until when, in the member's language.
 * Names are joined the way the other lists of this file are. The place is never in these lines.
 * @param {{kind: string, from?: string[] | null, names?: string[], until?: string | null}[]} entries
 */
function secretLines(db, homeId, entries, lang) {
  const labels = memberNames(db, homeId);
  const lines = entries.map((e) => {
    if (e.kind === 'opened') return call(COPY.secretOpened, lang);
    const day = e.until ? longDay(dayAfter(e.until), lang) : null;
    const who = Array.isArray(e.from) ? e.from.map((id) => labels.get(id)).filter(Boolean) : [];
    if (who.length === 0) return day ? call(COPY.secretOnlyDate, lang, day) : call(COPY.secretOnlyOpen, lang);
    return day ? call(COPY.secretFromDate, lang, who.join(', '), who.length > 1, day) : call(COPY.secretFromOpen, lang, who.join(', '), who.length > 1);
  });
  return [...new Set(lines)].join('\n');
}

/** A question about presents whose answer does nothing and names no thing this person may see (`rows` is their own catalog). */
function foundNoPresent({ text, decision, value, rows }) {
  if (!asksAboutPresent(text)) return false;
  if ((Array.isArray(decision?.actions) ? decision.actions : []).some((a) => a?.type && a.type !== 'none')) return false;
  const said = foldName(value);
  return !rows.some((r) => !isGiftPart(r.name) && mentions(said, r.name));
}

/**
 * The decision with its secrets worked out, the part the code decides and not the model:
 *  - the names the model gave become members (only when every name is exactly one member, else it is kept from everyone but the member);
 *  - the last secret day: the model's, when the member said something about time and it is still to come, else 25 December for a present or Christmas between 15 November and 25 December;
 *  - the fail safe: when the member's words say "don't tell" (or what they said just before did) and a thing is saved without a secret, it is saved as one,
 *    kept from everyone but the member. Better too secret than a leak.
 * `keep` on an add_items or set_secret is what the core stores: {from: member ids | null, names, until}.
 */
function withSecrets(decision, { words, strict, members, memberId, now }) {
  const keepFrom = (names, until) => ({ ...resolveSecretFrom(names, members, memberId), until: (saysWhen(words) ? usableUntil(until, now) : null) ?? christmasUntil(words, now) });
  const actions = (Array.isArray(decision?.actions) ? decision.actions : []).map((a) => {
    if (a?.type === 'add_items' && (a.secret || strict)) return { ...a, keep: keepFrom(a.secret?.from ?? [], a.secret?.until ?? null) };
    if (a?.type === 'set_secret' && a.from !== null) return { ...a, keep: keepFrom(a.from ?? [], a.until ?? null) };
    return a;
  });
  return { ...decision, actions };
}

/** The sentences of a reply that do not talk about secrecy (the ones that do are the app's to say). */
function withoutPromises(value) {
  return value
    .split(/(?<=[.!?\u061F])\s+/)
    .filter((sentence) => !SECRET_PROMISE.test(sentence))
    .join(' ')
    .trim();
}

/** A word of a saved name or place that is in a text (letters and accents folded): the text names the thing. */
function mentions(said, thing) {
  const folded = foldName(thing);
  if (!folded) return false;
  return (folded.length >= 2 && said.includes(folded)) || folded.split(/[^\p{L}\p{N}]+/u).some((w) => w.length >= 4 && said.includes(w));
}

/**
 * Does this answer show something kept secret from the group or the person it is written to? `rows` are the catalog lines
 * that member was given: the ones kept secret carry a `secret` line. True when the reply names such a thing or its place, a photo of it is
 * sent, or the decision is about it. Used only to keep the turn off the public mirror, never to change the answer.
 */
function showsSecret({ decision, value, rows }) {
  const kept = rows.filter((r) => r?.secret);
  if (kept.length === 0) return false;
  const ids = new Set(kept.map((r) => r.id));
  if ((Array.isArray(decision?.show_photos) ? decision.show_photos : []).some((id) => ids.has(id))) return true;
  if ((Array.isArray(decision?.actions) ? decision.actions : []).some((a) => ids.has(a?.item_id))) return true;
  const said = foldName(value);
  return kept.some((r) => mentions(said, r.name) || mentions(said, r.place));
}

/** One fixed reply by name, in a language (English when it has no copy). Other modules send the same texts. */
export function fixedReply(name, lang, ...args) {
  return call(COPY[name], lang, ...args);
}

const JOIN_RE = /^(?:join|انضمام|انضم)(?:[\s:]+(.*))?$/is;
const CODE_SHAPE = /^[\p{L}]{2,20}(?:[\s_-]?\d{1,3})?$/u; // maple-42, maple 42, maple42, even a bare word
export const HELP_RE = /^(?:help|start|activate|menu|\?|hilfe|ayuda|aide|ajuda|مساعدة|ساعدني|ابدأ|ابدا)[\s.!؟?]*$/i;
// The owner asks for the dashboard link: one word per language (the command words, like HELP_RE), with the
// common spellings of the borrowed word (English "dash board", and the Arabic spellings with or without the
// article and the space). Any other wording is understood by the brain (the dashboard_link action), not here.
export const DASHBOARD_RE =
  /^(?:dashboard|dash board|(?:ال)?داش ?بورد|settings|einstellungen|ajustes|configuraci[oó]n|panel|param[eè]tres|r[eé]glages|tableau de bord|لوحة التحكم|لوحة|الاعدادات|الإعدادات|اعدادات|إعدادات)[\s.!؟?]*$/i;
// A language the dashboard word itself belongs to (English words are shared, so they say nothing).
const DASHBOARD_WORD_LANG = [
  ['de', /^einstellungen/i],
  ['es', /^(?:ajustes|configuraci[oó]n|panel)/i],
  ['fr', /^(?:param[eè]tres|r[eé]glages|tableau de bord)/i],
  ['ar', /^(?:(?:\u0627\u0644)?\u062F\u0627\u0634 ?\u0628\u0648\u0631\u062F|[\u0600-\u06FF])/],
];
// A one-time join code: 4 digits alone, or after JOIN. Arabic-Indic digits are read as digits.
const PIN_RE = /^(?:(?:join|انضمام|انضم)[\s:]+)?(\d{4})[\s.!]*$/i;

// ---- deterministic word lists: greetings and the YES/NO of "forget everything" ----
// No model is involved: the destructive confirmation and the first-contact welcome are plain word lists.

/** Lowercase words of a message: punctuation and emoji gone, Arabic marks removed, alef forms unified. */
function words(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}
const wordSet = (list) => new Set(list.flatMap((entry) => words(entry).length ? [words(entry).join(' ')] : []));

const GREETINGS = wordSet([
  'hi', 'hello', 'hey', 'hiya', 'howdy', 'yo', 'good morning', 'good afternoon', 'good evening',
  'hola', 'buenos dias', 'buenos días', 'buenas', 'buenas tardes', 'buenas noches',
  'hallo', 'servus', 'moin', 'guten morgen', 'guten tag', 'guten abend', 'grüß gott',
  'salut', 'bonjour', 'bonsoir', 'coucou', 'ciao', 'olá', 'ola', 'oi', 'bom dia', 'boa tarde', 'boa noite',
  'привет', 'здравствуйте', 'merhaba', 'selam',
  'مرحبا', 'مرحبتين', 'اهلا', 'اهلا وسهلا', 'اهلين', 'هلا', 'هلو', 'هاي', 'سلام',
  'السلام عليكم', 'السلام عليكم ورحمة الله', 'السلام عليكم ورحمة الله وبركاته', 'صباح الخير', 'مساء الخير',
]);
const GREETING_TAIL = new Set([
  'there', 'all', 'everyone', 'everybody', 'friend', 'alle', 'todos', 'todo', 'tout', 'le', 'monde', 'bot',
  'بك', 'جميعا', 'يا', 'جماعة', 'صديقي',
]);

const WAVES = /[\u{1F44B}\u{1F91A}\u{270B}\u{1F590}\u{1F64B}]/u;

/** True for a message that is only a greeting ("hi", "hola", "مرحبا", "hello there!", a wave emoji). */
export function isGreeting(text) {
  const w = words(text);
  if (w.length === 0) return WAVES.test(String(text ?? '')); // emoji only: a wave is a greeting, nothing else is
  if (w.length > 6) return false;
  for (let n = w.length; n >= 1; n--) {
    if (GREETINGS.has(w.slice(0, n).join(' ')) && w.slice(n).every((x) => GREETING_TAIL.has(x))) return true;
  }
  return false;
}

const YES_WORDS = wordSet([
  'yes', 'yeah', 'yep', 'yup', 'yea', 'ya', 'y', 'sure', 'confirm', 'confirmed', 'absolutely', 'definitely',
  'ja', 'jawohl', 'klar', 'gerne', 'sí', 'si', 'sì', 'claro', 'oui', 'ouais', 'sim', 'certo', 'да', 'ага',
  'evet', 'tak', 'نعم', 'ايوه', 'ايوا', 'اي', 'ايه', 'اه', 'اكيد', 'طبعا', 'موافق', 'تاكيد',
]);
const YES_FILLER = new Set([
  'please', 'pls', 'thanks', 'thank', 'you', 'do', 'it', 'delete', 'erase', 'wipe', 'everything', 'all', 'i', 'am', 'im',
  "i'm", 'go', 'ahead', 'of', 'course', 'bitte', 'danke', 'löschen', 'loschen', 'alles', 'por', 'favor', 'gracias',
  'borrar', 'todo', "s'il", 'vous', 'plait', 'plaît', 'merci', 'tout', 'supprimer', 'obrigado', 'obrigada', 'apagar',
  'tudo', 'пожалуйста', 'спасибо', 'удалить', 'всё', 'все', 'من', 'فضلك', 'لو', 'سمحت', 'امسح', 'احذف', 'كل', 'شي',
  'شيء', 'الكل', 'شكرا',
]);
const NO_WORDS = wordSet([
  'no', 'nope', 'nah', 'n', 'cancel', 'stop', 'never', 'nein', 'nee', 'non', 'nie', 'нет', 'não', 'nao',
  'hayır', 'hayir', 'yok', 'annuler', 'abbrechen', 'cancelar', 'cancela',
  'لا', 'كلا', 'الغاء', 'الغي', 'الغيها', 'لاء',
]);

/** A yes in many languages: a yes word, then at most polite filler ("yes please", "ja bitte", "sí, por favor"). */
export function isYes(text) {
  const w = words(text);
  if (w.length === 0 || w.length > 6 || !YES_WORDS.has(w[0])) return false;
  return w.slice(1).every((x) => YES_WORDS.has(x) || YES_FILLER.has(x));
}

// "undo" alone: the word, its common forms in the five languages, and at most a polite word. The language of the
// phrase is the language of the reply. Any other wording of an undo ("oops, take that back") goes to the brain.
const UNDO_PHRASES = new Map(
  Object.entries({
    en: ['undo', 'undo that', 'undo it', 'undo this'],
    de: ['rückgängig', 'rueckgaengig', 'mach das rückgängig', 'mach es rückgängig', 'mach rückgängig', 'rückgängig machen'],
    es: ['deshacer', 'deshacer eso', 'deshazlo', 'deshaz eso'],
    fr: ['annuler', 'annule', 'annuler ça', 'annule ça', 'annuler cela'],
    ar: ['تراجع', 'تراجع عن ذلك', 'تراجع عن هذا', 'تراجع عن ذلك الان'],
  }).flatMap(([lang, list]) => list.map((phrase) => [words(phrase).join(' '), lang])),
);
const UNDO_POLITE = new Set(['please', 'pls', 'bitte', 'por', 'favor', "s'il", 'vous', 'te', 'plait', 'plaît', 'من', 'فضلك', 'لو', 'سمحت']);

/** The language of an "undo" message when the whole message is just that word (with punctuation, "please", "bitte"), else null. */
export function undoCommandLang(text) {
  const w = words(text);
  if (w.length === 0 || w.length > 8) return null;
  const rest = w.filter((x) => !UNDO_POLITE.has(x)).join(' ');
  return UNDO_PHRASES.get(rest) ?? null;
}

/** A no in many languages: it starts with a no word ("no", "nein danke", "لا"). */
export function isNo(text) {
  const w = words(text);
  return w.length > 0 && w.length <= 8 && NO_WORDS.has(w[0]);
}

/**
 * Returns the typed code ('' if none) when the text is a JOIN command, else null.
 * Sentences such as "join the party" are not commands and go to the brain.
 */
export function parseJoin(text) {
  const m = JOIN_RE.exec(text);
  if (!m) return null;
  const code = (m[1] ?? '').trim();
  return code === '' || CODE_SHAPE.test(code) ? code : null;
}

/** The 4 digits of a join code message ("4821", "JOIN 4821"), or null. */
export function parsePin(text) {
  const ascii = String(text ?? '')
    .trim()
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  return PIN_RE.exec(ascii)?.[1] ?? null;
}

/**
 * The 4 digits inside a short sentence ("it's 4821", "the code is 4821"): exactly one separate group of four digits
 * (not part of a longer number, a word or a decimal), else null. Only used for a sender with an open join request.
 */
export function parsePinInText(text) {
  const ascii = String(text ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  if (ascii.length > 120) return null;
  const groups = ascii.match(/(?<![\p{L}\p{N}]|\d[.,:/-])\d{4}(?![\p{L}\p{N}]|[.,:/-]\d)/gu) ?? [];
  return groups.length === 1 ? groups[0] : null;
}

/** True for the dashboard command in any of the five languages. */
export const isDashboardCommand = (text) => DASHBOARD_RE.test(String(text ?? '').trim());

const reply = (value) => ({ parts: [{ type: 'text', value }], summary: value });

/**
 * The daily spend cap (src/spend-cap.js, `deps.spend`; without it nothing is capped, which is how most tests run). Asked right
 * before a turn goes on to the model (or to the photo download that comes before it). Not over: undefined. Over: `{answer}`,
 * one short line the first time that person is turned away in a UTC day, else null (no reply and no model call).
 */
function overSpendCap(deps, { sender, senderHash, kind, lang, now }) {
  const verdict = deps.spend?.check({ sender, senderHash, kind, now });
  if (!verdict || verdict.ok) return undefined;
  if (verdict.tell) console.warn(`[spend] a ${kind} turn was turned away: ${verdict.scope === 'app' ? 'the whole app is' : 'one sender is'} over the daily cap`);
  return { answer: verdict.tell ? reply(guardLine(verdict.scope === 'app' ? 'atCapacity' : 'overLimit', lang)) : null };
}

// ---- helpers ----

const tails = new Map();
/** One message at a time per sender, so a photo and the text right after it see each other's state. */
function serialize(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

const clock = (deps) => (typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now()));

/** Remove a file media.saveInbound stored but we will not use. Never throws; media may lack discardSaved. */
async function discardSaved(media, saved) {
  if (typeof media?.discardSaved !== 'function') return;
  try {
    await media.discardSaved(saved);
  } catch (err) {
    console.warn('[agent] could not discard a saved file:', err.code || err.message);
  }
}

/** Start uploading a photo to Linq in the background so a later "where is X?" reply is fast. */
function warmOutboundPhoto(deps, photoId) {
  Promise.resolve()
    .then(() => deps.media.toOutboundPart(photoId, { db: deps.db }))
    .catch((err) => console.warn('[agent] photo warm-up failed:', err.code || err.message));
}

/** Delete stored photo files, but only ones that really live under dataDir/photos. */
async function deletePhotoFiles(paths, dataDir) {
  if (!dataDir) return;
  const root = path.resolve(dataDir, 'photos') + path.sep;
  for (const p of paths) {
    try {
      const abs = path.resolve(dataDir, p);
      if (!abs.startsWith(root)) continue;
      await rm(abs, { force: true });
      await rmdir(path.dirname(abs)).catch(() => {});
    } catch (err) {
      console.warn('[agent] could not delete a photo file:', err.code || err.message);
    }
  }
}

// ---- the photos of one message ----

const isImagePart = (m) => !m?.mime || /^image\//i.test(m.mime);
// An attachment that is no picture and no voice message (a PDF, a text file, a video): named to the member, never stored.
const isOtherFile = (m) => !isImagePart(m) && !/^audio\//i.test(m.mime);

// The whole reply has to reach the member in 15 s (docs/ARCHITECTURE.md). inbound.js says how much of it went on
// waiting for the rest of the message and for the turn before it (msg.waitedMs); the photo step and the brain share the rest.
const REPLY_BUDGET_MS = 15_000;
const SEND_RESERVE_MS = 1500; // the send of the reply itself
const BRAIN_WITH_PHOTOS_MS = 4500; // a model call with photos takes about 4 s: the photo step leaves it this much
const PHOTO_STEP_MAX_MS = 6000;
const PHOTO_STEP_MIN_MS = 2000;

/** When the answer has to be ready, as a clock time, from the time already used. Durations, so a fake clock cannot upset it. */
function replyDeadline(deps, msg) {
  const total = Number.isFinite(deps.replyBudgetMs) ? deps.replyBudgetMs : REPLY_BUDGET_MS;
  const waited = Number.isFinite(msg.waitedMs) ? Math.min(Math.max(msg.waitedMs, 0), total) : 0;
  return Date.now() + Math.max(total - SEND_RESERVE_MS - waited, 0);
}

// Load and save errors (src/media.js) and what the member is told. Anything else is "did not arrive".
const PHOTO_REASONS = {
  TOO_LARGE: 'tooLarge',
  TOO_LARGE_FOR_MODEL: 'tooLarge',
  DAMAGED: 'damaged',
  NEEDS_CONVERSION: 'heic',
  UNSUPPORTED_TYPE: 'notPhoto',
};
const photoReason = (err) => PHOTO_REASONS[err?.code] ?? 'failed';
// The photo is stored, the model cannot look at it: it is kept, so the member's next words can still be linked to it.
const KEPT_UNREADABLE = new Set(['NEEDS_CONVERSION', 'TOO_LARGE_FOR_MODEL']);

/**
 * Download (in parallel), store and read the photos of one message. One entry per photo, in the order they came;
 * `n` is the number of the photo in the message (1 = the first one sent), which is also what the brain calls it.
 * `status`:
 *   ok        stored and readable; `image` is what the brain gets
 *   convert   stored, but the model cannot look at it (HEIC, over the request budget); it can still be linked
 *   failed    the download or the read failed, or time ran out; nothing is linked to it
 *   notimage  the file was not a picture; it was discarded
 * `reason` says why a photo is not `ok`: tooLarge, damaged, heic, notPhoto or failed (the member is told, see PHOTO_NOTICE).
 * One photo that fails never loses the others. The whole step ends after `stepMs` whatever the downloads and the
 * scaling are doing: what is not done by then counts as failed, and whatever it stores later is thrown away. The ids of
 * every row written go into `taken`, so converse can remove the ones nothing points to. Logs carry the photo number
 * and an error code only.
 */
async function takePhotos(deps, { home, parts, now, stepMs, taken }) {
  const { db } = deps;
  const photos = parts.map((_, i) => ({ n: i + 1, status: 'working', reason: 'failed', photoId: null, image: null }));
  let over = false; // the step has ended: a photo that finishes now is thrown away

  const one = async (part, photo) => {
    let saved;
    try {
      saved = await deps.media.saveInbound(part, { db, homeId: home.id, dataDir: deps.dataDir, timeoutMs: Math.max(stepMs - 300, 500) });
    } catch (err) {
      console.error(`[agent] photo ${photo.n} failed:`, err?.code || err?.message);
      if (!over) Object.assign(photo, { status: 'failed', reason: photoReason(err) });
      return;
    }
    if (over) return discardSaved(deps.media, saved); // too late: only the file exists, no row yet
    if (!saved || saved.isImage === false || !saved.photoId) {
      photo.status = 'notimage'; // downloaded, but not a picture: do not keep the file on disk
      photo.reason = 'notPhoto';
      if (saved) await discardSaved(deps.media, saved);
      return;
    }
    try {
      insertPhoto(db, { id: saved.photoId, homeId: home.id, path: saved.path, mime: saved.mime, size: saved.size, now });
    } catch (err) {
      console.error(`[agent] photo ${photo.n} failed:`, err.code || err.message);
      photo.status = 'failed';
      await discardSaved(deps.media, saved);
      return;
    }
    taken.push(saved.photoId);
    photo.photoId = saved.photoId;
    photo.status = 'stored';
    try {
      const image = await deps.media.loadForModel(saved.photoId, { db });
      if (!over) Object.assign(photo, { image, status: 'ok' });
    } catch (err) {
      if (over) return;
      photo.reason = photoReason(err);
      photo.status = KEPT_UNREADABLE.has(err?.code) ? 'convert' : 'failed';
      if (photo.status === 'failed') console.error(`[agent] photo ${photo.n} failed:`, err?.code || err?.message);
    }
  };

  let timer;
  const ended = new Promise((resolve) => {
    timer = setTimeout(resolve, stepMs);
  });
  await Promise.race([Promise.allSettled(parts.map((part, i) => one(part, photos[i]))), ended]);
  clearTimeout(timer);
  over = true;
  for (const photo of photos) {
    if (photo.status === 'working' || photo.status === 'stored') {
      console.error(`[agent] photo ${photo.n} failed: TIMEOUT`);
      Object.assign(photo, { status: 'failed', reason: 'failed', image: null });
    }
    if (photo.status === 'failed' || photo.status === 'notimage') photo.photoId = null; // its row, if any, is removed with the others nothing points to
  }

  // The request budget: base64 size of each image and of all of them together (src/model-limits.js). The photos
  // that do not fit are kept like the unreadable ones and reported by number.
  let total = 0;
  for (const photo of photos) {
    if (photo.status !== 'ok') continue;
    const size = b64Size(photo.image.data.length);
    if (size > MAX_IMAGE_B64 || total + size > MAX_IMAGES_B64_TOTAL) {
      photo.status = 'convert';
      photo.reason = 'tooLarge';
      photo.image = null;
    } else {
      total += size;
    }
  }
  return photos;
}

/** Let go of the photos a message stored when nothing points to them any more (an item, an undo step, an open question). */
async function releasePhotos(deps, ids, now) {
  if (ids.length === 0) return;
  try {
    const out = await sweepPhotos(deps.db, { dataDir: deps.dataDir, ids, now });
    if (out.photos > 0) console.warn(`[agent] ${out.photos} unused photo(s) removed`);
  } catch (err) {
    console.warn('[agent] could not remove unused photos:', err?.code || err?.message);
  }
}

/** The stored photos an open question carries, by photo number. Rows written before several photos had a single `photoId`. */
function carriedPhotos(pending) {
  const payload = pending?.payload;
  const map = new Map();
  for (const p of Array.isArray(payload?.photos) ? payload.photos : []) {
    if (Number.isInteger(p?.n) && p.n >= 1 && typeof p.photoId === 'string' && p.photoId) map.set(p.n, p.photoId);
  }
  if (map.size === 0 && typeof payload?.photoId === 'string' && payload.photoId) map.set(1, payload.photoId);
  return map;
}

/** The payload of a need_place question: the items, and the photos they were seen in (`photoId` stays for a single photo). */
function pendingPayload(items, photos, extra = {}) {
  const list = [...photos].map(([n, photoId]) => ({ n, photoId }));
  return { items, photoId: list.length === 1 ? list[0].photoId : null, ...(list.length > 0 ? { photos: list } : {}), ...extra };
}

/** The open question as the brain sees it: file ids stay out of the list of photos, only their numbers go in. */
function pendingView(kind, payload, photos) {
  const view = { ...payload };
  if (photos.size > 0) view.photos = [...photos.keys()];
  else delete view.photos;
  return { kind, payload: view };
}

/**
 * The stored photo an add_items action points at, or null. `photos` maps a photo number to its stored id: the
 * photos of this message, or, when the message has none, the ones the open question carries. A number that is not
 * in it (or not a whole number) never falls back to another photo. With no number the photo is the only one there is.
 */
function photoFor(action, photos) {
  if (!action.use_photo) return null;
  const n = action.photo;
  if (n !== undefined && n !== null) return Number.isInteger(n) ? (photos.get(n) ?? null) : null;
  return photos.size === 1 ? [...photos.values()][0] : null;
}

// ---- the entry point ----

/**
 * Handle one inbound message.
 * @param {{eventId?: string, chatId?: string, isGroup?: boolean, sender: string, service?: string,
 *          text?: string, media?: {id?: string, url?: string, mime?: string, size?: number, filename?: string}[]}} msg
 *   output of linq.parseInbound
 * @param {{db: object, brain: {think: Function}, media: object, hash?: (sender: string) => string,
 *          dataDir?: string, now?: number | (() => number), uploadsEnabled?: boolean}} deps
 *   uploadsEnabled: photos stored on items are uploaded to Linq in the background (server.js sets it
 *   when LINQ_API_KEY is set).
 * @returns {Promise<{parts: object[], summary: string, notify?: {chatId: string, parts: object[], summary: string}[],
 *          savedPhoto?: true, pollOptions?: string[]} | null>}
 *   `savedPhoto`: the message had a photo and items were saved (the bot puts a heart on it). `pollOptions`: the reply asks
 *   which of these saved things is meant (src/core/poll-options.js); both are for src/native.js and ignored elsewhere.
 *   null for group chats, and for a message that is only an acknowledgement ("ok", "thanks", a thumbs up) when
 *   nothing is waiting for an answer: no reply at all (src/core/ack.js). `notify` lists messages for other chats (for example the home owner's);
 *   the caller sends them after the reply. `summary` is the safe text for logs: it never holds a
 *   one-time code or a link token.
 */
export async function handleInbound(msg, deps) {
  if (!msg || msg.isGroup || !msg.sender) return null;
  return serialize(String(msg.sender), () => processMessage(msg, deps));
}

async function processMessage(msg, deps) {
  const { db } = deps;
  const now = clock(deps);
  const hash = deps.hash ?? senderHasher(db);
  const sender = String(msg.sender);
  const key = senderKey(sender); // the normalized contact: members and invites are hashed from it
  const senderHash = hash(key);
  const text = String(msg.text || '').trim();
  const mediaParts = Array.isArray(msg.media) ? msg.media : [];

  // 1. A known member. Members stored before contacts were normalized (an e-mail with capital letters)
  //    were hashed from the raw handle, so that hash is tried too.
  const known = getMemberBySender(db, senderHash) ?? (key !== sender ? getMemberBySender(db, hash(sender)) : null);

  // 0. The operator asks for the stats link ("admin" or "stats" from a contact in ADMIN_NUMBERS). It never
  //    reaches the brain and works without a home too (nothing is created). From anyone else these words are
  //    ordinary messages, handled below like any other.
  if (mediaParts.length === 0 && isAdminCommand(text) && adminHashes(db, { numbers: adminNumbersOf(deps), hash }).has(senderHash)) {
    if (known && getPending(db, known.id, now)?.kind === 'confirm_forget') clearPending(db, known.id); // like any other message, it cancels the question
    return adminReply(deps, { now });
  }

  if (known) return withNameAsk(deps, await converse(msg, deps, { member: known, text, mediaParts, now }), known, now);

  // 2. A contact the owner added in advance: they join that home, no new home and no JOIN code.
  const invited = claimInvite(db, senderHash, { chatId: msg.chatId, lang: detectLang(text), now });
  if (invited) return onInvited(msg, deps, { ...invited, text, mediaParts, now });

  // 3. Unknown sender. START, HELP, an empty message or JOIN get the fixed welcome (or join straight
  //    away). Anything else gets a new home and is then answered like a message from a known member.
  const started = onboard(db, { msg, senderHash, hint: contactHint(key), text, hasMedia: mediaParts.length > 0, now });
  if (started.reply) return started.reply;
  const answer = await converse(msg, deps, { member: started.member, text, mediaParts, now, firstContact: true });
  return withNameAsk(deps, withWelcomeLine(answer, started.home.invite_code, answeredLang(db, started.member, text), COPY.welcomeLine), started.member, now);
}

/**
 * First message of an invited contact (they are already a member of the invite's home). START, HELP,
 * a greeting or an empty message (no text and no attachment) get the full invited welcome; JOIN with
 * their own home's code too. Anything else, a photo with no text included, is answered like a message
 * from any member (the photo is saved, the brain answers) with a one-line invited welcome after it.
 * Every reply uses the message language, else the invite language (their preferred language).
 */
async function onInvited(msg, deps, { home, member, text, mediaParts, now }) {
  const lang = resolveLang(text, member);
  const code = parseJoin(text);
  const ownCode = code !== null && normalizeCode(code) === home.invite_code;
  const plain = ownCode || (mediaParts.length === 0 && (!text || HELP_RE.test(text) || isGreeting(text)));
  // An invited person with no name yet is asked for it in the welcome (an invite that carried a name needs no question).
  if (plain) return appendNameAsk(deps, reply(call(COPY.invitedWelcome, lang, home.invite_code)), member, lang, now);
  const answer = await converse(msg, deps, { member, text, mediaParts, now, firstContact: true });
  return withNameAsk(deps, withWelcomeLine(answer, home.invite_code, lang, COPY.invitedWelcomeLine), member, now);
}

/**
 * The normal path for a member (known, or just created by onboard): commands first, then one brain call.
 * Whatever happens, the photos this message stored are let go afterwards when nothing points to them (an item, an
 * undo step, an open question): a reply that says sorry must not leave the pictures on the disk.
 */
async function converse(msg, deps, ctx) {
  const taken = []; // the ids of the photo rows this message wrote
  const turn = { secret: false }; // set by converseWith when this turn has to do with a secret: the answer then stays off the public mirror
  try {
    const answer = await converseWith(msg, deps, { ...ctx, taken, turn });
    return answer && (turn.secret || answer.secret === true) ? { ...answer, secret: true, mirror: false } : answer;
  } finally {
    await releasePhotos(deps, taken, ctx.now);
  }
}

/**
 * A member's message in the home's group chat (src/group.js). The same conversation as a private one, with these
 * differences: the questions the bot asks live under the group's own key (a question asked in the group is never
 * answered by a private message, and the other way round), the member's private chat is never touched (one-time codes
 * go there), there is no name question, no voice and nothing that is private (the dashboard, JOIN and codes, how to add
 * somebody, the home list, erasing everything).
 * @param {{member: object, text: string, scope: string}} ctx text: the message without the call; scope: groupScope(db, chatId)
 */
export function converseInGroup(msg, deps, { member, text, scope }) {
  const mediaParts = Array.isArray(msg.media) ? msg.media : [];
  return serialize(String(msg.sender), () => converse(msg, deps, { member, text, mediaParts, now: clock(deps), group: { scope } }));
}

async function converseWith(msg, deps, { member, text, mediaParts, now, firstContact = false, taken, group = null, turn = { secret: false } }) {
  const { db } = deps;
  // The key of this member's open questions (a photo waiting for its place, what the bot asked last): in a group chat they
  // are the group's own, so they never mix with the ones of the private chat. Ids of members are 36 characters long,
  // which is how a home that goes away takes both kinds with it (src/core/homes.js).
  const pkey = group ? `${member.id}|${group.scope}` : member.id;

  // A message in a group never sets the member's chat: that is their private chat, where one-time codes are sent.
  if (!group && msg.chatId && msg.chatId !== member.chat_id) {
    setMemberChat(db, member.id, msg.chatId);
    member = { ...member, chat_id: msg.chatId };
  }
  const hint = member.hint || contactHint(senderKey(msg.sender)); // a short display hint, never the contact
  if (!member.hint) {
    setMemberHint(db, member.id, hint);
    member = { ...member, hint };
  }
  const home = getHome(db, member.home_id);
  const lang = resolveLang(text, member);

  // The question for this member's name is over with this message, whatever the message is: it is never asked twice.
  // Only a message that arrives while it is open can answer it (the brain is told below).
  // The name question belongs to the private chat: a group message neither answers it nor ends it.
  const nameOpen = !group && nameQuestionOpen(member, now);
  if (!group && member.name_ask > 0) closeNameQuestion(db, member.id);

  // 2. Commands that never reach the AI.
  let pending = getPending(db, pkey, now);
  // Reminders about lent things only exist for a real private chat (src/reminders.js): not the web sandbox, not a group chat, not a message with no chat.
  const remindable = !group && msg.service !== 'web' && !msg.isGroup && Boolean(msg.chatId);
  // What the bot asked last ("which one?"); it counts for this message only. A reminder that went out in the last 48 hours
  // stays open until the thing is back ("yes" hours later), so it comes from the database when there is no newer question.
  const question = takeQuestion(pkey, now) ?? (remindable ? openReminderQuestion(db, member.id, now) : null);
  const questionOpen = pending !== null || question !== null || (!group && hasOpenJoinRequest(db, member, now)); // the app waits for this member's answer

  // Who is asking, for every read of the things: the member in the private chat, nobody in particular in the group (where no
  // secret is ever shown, not even to the member who keeps it).
  const viewer = group ? null : member.id;
  // What the member said before this message that still counts: the words of an open "where does it go?" and of the last question.
  const earlier = [pending?.kind === 'need_place' ? pending.payload?.said : null, question?.said].filter((s) => typeof s === 'string' && s);
  const words = [text, ...earlier].join(' ');
  // "Don't tell Mia", said now or just before: the thing is a secret even when the model forgot to write it, and the turn stays off the public mirror.
  const strict = NARROW_SECRET_WORDS.test(words);
  if (strict) turn.secret = true;

  // The owner said YES to "open the group chat?" (the same question state as "forget everything", marked by its payload).
  // NO or anything else cancels it and the message is answered normally.
  if (!group && pending?.kind === 'confirm_forget' && pending.payload?.openGroup) {
    clearPending(db, pkey);
    pending = null;
    if (isYes(text)) return openGroupReply(deps, { member, home, lang, now });
    if (isNo(text)) return reply(call(COPY.groupOpenCancelled, lang));
  }

  // The person who is alone in a home with saved things was asked "join another home and leave them behind?" (again the same
  // question state, marked by the code in its payload). YES sends the request to the other owner; NO or anything else cancels it,
  // and anything else is answered normally.
  if (!group && pending?.kind === 'confirm_forget' && typeof pending.payload?.joinCode === 'string') {
    const code = pending.payload.joinCode;
    clearPending(db, pkey);
    pending = null;
    if (isYes(text)) return joinReply(requestJoin(db, { member, code, hint, chatId: msg.chatId, now, leaveBehindOk: true }), lang);
    if (isNo(text)) return reply(call(COPY.joinLeaveCancelled, lang));
  }

  if (pending?.kind === 'confirm_forget') {
    if (isYes(text)) {
      // Who may erase the home is the owner's choice. The right is read again from the database now, not taken from the
      // question that was stored earlier (it may have been taken away since) or from anything the model said.
      const asker = getMember(db, member.id);
      clearPending(db, pkey);
      if (!asker || !canErase(asker)) return reply(call(COPY.eraseNotAllowed, lang, ownerNameOf(db, asker?.home_id ?? home.id)));
      const owner = getOwner(db, asker.home_id);
      const paths = forgetAll(db, asker.home_id);
      await deletePhotoFiles(paths, deps.dataDir);
      const done = reply(call(COPY.forgotten, lang));
      // The owner is told when somebody else erased the home, with the person's name; an erase by the owner is not announced.
      if (owner && owner.id !== asker.id && owner.chat_id) {
        const ownerLang = resolveLang('', owner);
        const value = call(COPY.erasedByMember, ownerLang, asker.hint || '', asker.display_name || null);
        done.notify = [{ chatId: owner.chat_id, parts: [{ type: 'text', value }], summary: value }];
      }
      return done;
    }
    clearPending(db, pkey); // NO, or any other message, cancels the question
    pending = null;
    if (isNo(text)) return reply(call(COPY.forgetCancelled, lang));
  }

  // The owner asks for the dashboard link. Only an owner gets one. (Never in a group: src/group.js answers those first, this is the second lock.)
  if (!group && isDashboardCommand(text)) return dashboardReply(deps, { member, text, lang, now });

  // The owner asks the bot to open the family's group chat (src/group-open.js). Only in the private chat.
  if (!group && isOpenGroupCommand(text)) return groupCommandReply(deps, { member, home, lang, now });

  // Four digits (or JOIN 1234) answer a join request, but only for a sender who has one. A short sentence with one
  // group of four digits ("it's 4821") counts too while the request is open. Wrong tries count for the lockout.
  const pin = group ? null : (parsePin(text) ?? (hasOpenJoinRequest(db, member, now) ? parsePinInText(text) : null));
  if (pin !== null) {
    const outcome = verifyJoinPin(db, { member, pin, now });
    if (outcome) return pinReply(db, outcome, { lang, text, now, askNames: deps.askNames });
  }

  // JOIN <CODE> never joins by itself: it asks the home's owner.
  const joinCode = group ? null : parseJoin(text);
  if (joinCode !== null) {
    if (!joinCode) return reply(call(COPY.badCode, lang));
    const asked = requestJoin(db, { member, code: joinCode, hint, chatId: msg.chatId, now });
    if (asked.status === 'confirm_leave') {
      // Alone in a home with saved things: they are told what stays behind, and the owner of the other home is asked only after a YES.
      setPending(db, pkey, 'confirm_forget', { joinCode: asked.home.invite_code }, now);
      return reply(call(COPY.joinLeaveAsk, lang, asked.left));
    }
    return joinReply(asked, lang);
  }

  // "undo" alone is run here, before the model, so it can never come back as a move (see undoCommandLang).
  const undoLang = mediaParts.length === 0 ? undoCommandLang(text) : null;
  if (undoLang) {
    const undone = undoLast(db, { home: home.id, member: member.id, viewer, now });
    if (undone.secret) turn.secret = true;
    return reply(undone.ok ? call(COPY.undone, undoLang, undone.summary.slice(0, 200), undone.names) : call(undone.stale ? COPY.undoStale : COPY.nothingToUndo, undoLang));
  }

  // "remind me in 3 days", "no reminder", "remind me again": about a thing that is lent out, answered here (src/reminders.js).
  // When the sentence does not fit a thing that is lent, the message goes on to the model as before.
  const remindAnswer = remindable && pending === null && mediaParts.length === 0 ? reminderCommand(db, { home, member, text, now }) : null;
  if (remindAnswer) return reply(remindAnswer);

  // "box 3 arrived", "which boxes are missing?": the boxes of a move, answered here (src/move.js). Only in a home that has a move,
  // for a sentence that is exactly that, and when nothing waits for an answer; anything else goes on to the model.
  const moveAnswer = !questionOpen && mediaParts.length === 0 ? moveCommand(db, { home, member, text, now }) : null;
  if (moveAnswer) return reply(moveAnswer.text);

  // "show me the house": the drawn home as a picture, answered here and never by the model (src/house-picture.js). Not with
  // photos and not while a question is open (the words may answer it). A saved thing named in the sentence ("House map")
  // keeps it with the model. In the family group it is a private thing, like the list: everybody reads along there.
  if (mediaParts.length === 0 && (group || !questionOpen) && asksForHouseIn(db, home.id, viewer, text, now)) {
    if (group) return reply(call(COPY.groupPrivate, lang));
    return houseReply(msg, deps, { home, lang });
  }

  // "ok", "thanks", a thumbs up: nothing to do and nothing to say, and no model call. Only when nothing is waiting
  // for an answer (a place for a photo, a yes to "forget everything", the join code), and never for a first message,
  // which gets its welcome. A question for the member's name is over by now, and "thanks" is no name: no reply either. The whole message must be the acknowledgement: "ok the keys are in the drawer" goes on.
  if (!firstContact && !questionOpen && mediaParts.length === 0 && isAcknowledgement(text)) return null;

  const candidates = mediaParts.filter(isImagePart);
  const files = mediaParts.filter(isOtherFile); // a PDF, a text file, a video: the member is told it was left out
  if (HELP_RE.test(text) || (!text && candidates.length === 0 && files.length === 0)) {
    return reply(call(group ? COPY.groupHelp : COPY.help, lang, home.invite_code)); // the group's help never shows the invite code
  }

  // 2b. The turn needs the model: the daily spend cap decides first, before a photo is downloaded or a model call is paid for.
  // A photo turn is counted apart from a text turn (it costs far more). The commands above never get here.
  if (text || candidates.length > 0) {
    const capped = overSpendCap(deps, { sender: msg.sender, senderHash: member.sender_hash, kind: candidates.length > 0 ? 'photo' : 'text', lang, now });
    if (capped) return capped.answer;
  }

  // 3. Photos: up to 6 are stored together and read for the model. Photo numbers (1 = the first sent) are how the
  // brain names a photo; a photo that fails keeps its number, so the numbers the reply mentions stay true.
  const used = candidates.slice(0, MAX_PHOTOS_PER_MESSAGE);
  const extraPhotos = candidates.length - used.length;
  const deadline = replyDeadline(deps, msg); // the reply is due here; the photos and the brain share the time
  // deps.photoStepMs: tests shorten the step instead of waiting seconds.
  const stepMs = Number.isFinite(deps.photoStepMs)
    ? deps.photoStepMs
    : Math.min(PHOTO_STEP_MAX_MS, Math.max(deadline - Date.now() - BRAIN_WITH_PHOTOS_MS, PHOTO_STEP_MIN_MS));
  const intake = used.length > 0 ? await takePhotos(deps, { home, parts: used, now, stepMs, taken }) : [];
  const readable = intake.filter((p) => p.status === 'ok');
  const kept = intake.filter((p) => p.status === 'ok' || p.status === 'convert'); // stored, so they can be linked
  const unreadable = readable.length > 0 ? intake.filter((p) => p.status !== 'ok').map((p) => p.n) : [];

  // What was left out and why: the photos that are not ok, and the files that are no picture. `kept` ones are linked later
  // by the member's words, so they are only named when other photos were read.
  const problems = [
    ...intake.filter((p) => p.status !== 'ok').map((p) => ({ n: p.n, reason: p.reason, kept: p.status === 'convert' })),
    ...files.map(() => ({ n: null, reason: 'notPhoto', kept: false })),
  ];
  const sayProblems = (list) => call(COPY.photosUnreadable, lang, list.map(({ n, reason }) => ({ n, reason })), used.length + files.length === 1);

  // Not one photo was kept: each is named with its reason. A photo that did not arrive means the words were not saved
  // either (they were meant for that photo); a file that is no picture does not stop the words (below).
  if (used.length > 0 && kept.length === 0 && (intake.some((p) => p.status === 'failed') || !text)) {
    const why = sayProblems(problems);
    return reply(text ? `${why} ${call(COPY.textNotSaved, lang)}` : why);
  }
  if (used.length === 0 && files.length > 0 && !text) return reply(sayProblems(problems));

  // photo number -> stored photo id: this message's photos, else the ones the open question carries
  const stored = new Map(kept.map((p) => [p.n, p.photoId]));
  const active = stored.size > 0 ? stored : carriedPhotos(pending);

  if (kept.length > 0 && readable.length === 0 && !text) {
    // Keep the photos and wait for a description in words; the next text is saved together with them.
    setPending(db, pkey, 'need_place', pendingPayload(pending?.payload?.items ?? [], stored, { photo_unreadable: true }), now);
    return reply(problems.every((p) => p.reason === 'heic') ? call(COPY.photoConvert, lang) : sayProblems(problems));
  }

  // 4. One brain call.
  // The model is told who the member is: the name (or "Member N"), whether it is a real name, and the role. The catalog
  // lines the member saved themselves are marked: the names in a home are all different, so the label tells them apart.
  const mine = memberNames(db, home.id).get(member.id);
  const input = {
    text,
    catalog: catalog(db, home.id, viewer, undefined, now).map((r) => (r.added_by_name === mine ? { ...r, mine: true } : r)),
    places: places(db, home.id, viewer, now),
    people: listMembers(db, home.id).map((m) => m.display_name).filter(Boolean), // the names a secret may be kept from
    defaultLang: resolveLang('', member),
    memberName: mine,
    memberNamed: Boolean(member.display_name),
    memberRole: member.role,
    voiceOn: deps.voiceOn === true && !group,
  };
  if (msg.service === 'web') input.channel = 'web';
  if (readable.length > 0) input.images = readable.map((p) => ({ n: p.n, data: p.image.data, mime: p.image.mime }));
  if (unreadable.length > 0) input.unreadablePhotos = unreadable;
  if (kept.length > 0 && readable.length === 0) {
    input.pending = pendingView('need_place', pendingPayload(pending?.payload?.items ?? [], stored, { photo_unreadable: true }), stored);
  } else if (pending) {
    input.pending = pendingView(pending.kind, pending.payload, carriedPhotos(pending));
  }
  if (nameOpen && !input.pending) input.pending = { kind: 'ask_name', payload: {} };
  if (question && !input.pending) input.pending = { kind: 'question', payload: question };
  const last = lastAction(db, member.id, home.id, viewer, now);
  if (last) input.lastAction = last;
  // What is left of the 15 s once the waiting and the photos took theirs (the brain never takes more than its own 10 s).
  if (Number.isFinite(msg.waitedMs) || used.length > 0) input.budgetMs = Math.max(deadline - Date.now(), 0);

  let decision;
  try {
    decision = await deps.brain.think(input);
  } catch (err) {
    // Only the kind of failure: the message can quote a name or a place.
    console.error('[agent] brain failed:', err.code || err.name || 'Error', err.status ?? '');
    if (err.nothingSeen && stored.size > 0) {
      // The model sees nothing it knows in the photo, twice. The photo is kept for the member's own words.
      setPending(db, pkey, 'need_place', pendingPayload([], stored, { photo_unreadable: true }), now);
      return reply(call(COPY.nothingSeen, lang));
    }
    return reply(call(COPY.tryAgain, lang));
  }

  // 4a. In a group chat a decision that touches something private is not run: the dashboard, how to add somebody (it shows
  // the code), the home list, erasing everything. One line, and nothing else of the decision happens.
  if (group && Array.isArray(decision?.actions) && decision.actions.some((a) => GROUP_PRIVATE_ACTIONS.has(a?.type))) {
    rememberBrainLang(db, member, decision);
    return reply(call(COPY.groupPrivate, lang));
  }

  // 4a2. A secret is never kept in a group chat: everybody reads along. Nothing of the decision is run and nothing is stored (no
  // question either: the words would wait for an answer in a chat where everybody sees them).
  const secretAsked = (a) => a?.type === 'set_secret' || (a?.type === 'add_items' && (a.secret || strict)) || (a?.type === 'need_place' && strict);
  if (group && Array.isArray(decision?.actions) && decision.actions.some(secretAsked)) {
    rememberBrainLang(db, member, decision);
    turn.secret = true;
    return reply(call(COPY.groupSecret, lang));
  }
  // The code works out who the secret is kept from and until when (the model only named people), and applies the fail safe.
  if (!group) decision = withSecrets(decision, { words, strict, members: listMembers(db, home.id), memberId: member.id, now });

  // 4b. The brain recognised a request for the dashboard in free wording (any language, any phrasing):
  // the answer is the same as for the command word, and the brain's own reply text is never sent.
  // The action stands alone: nothing else the decision lists is run.
  if (Array.isArray(decision?.actions) && decision.actions.some((a) => a?.type === 'dashboard_link')) {
    rememberBrainLang(db, member, decision);
    const brainLang = baseLang(decision.lang);
    return dashboardReply(deps, { member, text, lang, now, brainLang: SUPPORTED_LANGS.includes(brainLang) ? brainLang : undefined });
  }

  // 4c. The brain recognised a request for the whole home list (a PDF, an inventory, an export) in free
  // wording: the answer is a short note now and the PDF later (see exportReply). It stands alone too.
  if (Array.isArray(decision?.actions) && decision.actions.some((a) => a?.type === 'export_list')) {
    rememberBrainLang(db, member, decision);
    const brainLang = baseLang(decision.lang);
    return exportReply(msg, deps, { home, text, lang, brainLang: SUPPORTED_LANGS.includes(brainLang) ? brainLang : undefined });
  }

  // 4d. "I can't find it": nothing is changed. The answer is written here from the item's real history (who put it
  // there, when, where it was before, who has it), in the member's language, and the brain's own text is not sent.
  // Whatever else the decision lists is not run.
  if (Array.isArray(decision?.actions) && decision.actions.some((a) => a?.type === 'trace_item')) {
    rememberBrainLang(db, member, decision);
    const brainLang = baseLang(decision.lang);
    return traceReply(db, { home, member, viewer, ids: decision.actions.filter((a) => a?.type === 'trace_item').map((a) => a.item_id), text, lang, now, brainLang: SUPPORTED_LANGS.includes(brainLang) ? brainLang : undefined });
  }

  // 4e. How to add somebody: the real answer depends on who asks (the owner has the code and the dashboard), so the
  // app writes it, not the model. It stands alone too.
  if (Array.isArray(decision?.actions) && decision.actions.some((a) => a?.type === 'invite_help')) {
    rememberBrainLang(db, member, decision);
    const brainLang = baseLang(decision.lang);
    const useLang = SUPPORTED_LANGS.includes(brainLang) ? brainLang : (detectLang(text) ?? lang);
    const owner = getMember(db, member.id)?.role === 'owner';
    return reply(call(owner ? COPY.inviteHelpOwner : COPY.inviteHelpMember, useLang, home.invite_code));
  }

  // 4f. "I moved the charger", and the words fit another saved thing just as well: the model's guess is not run, the app asks. Not for an
  // answer to a question (it was asked once), nor with a photo (it may show which one).
  const alike = question === null && pending === null && mediaParts.length === 0
    ? alikeThings({ text, actions: decision?.actions, catalog: input.catalog, memberName: member.display_name })
    : null;
  if (alike) {
    const brainLang = baseLang(decision?.lang);
    const askLang = SUPPORTED_LANGS.includes(brainLang) ? brainLang : lang;
    const ask = alike.length > MAX_ASKED
      ? call(COPY.whichOfMany, askLang, alike.length)
      : call(COPY.whichOne, askLang, alike.map((r) => (r.place ? `${r.name} (${r.place})` : r.name)));
    decision = { ...decision, reply: ask, actions: [{ type: 'none' }], show_photos: [] };
  }

  // 5. Run the actions in order, all or nothing.
  let outcome;
  try {
    // `said`: what the member said that may be a secret, kept with an open question so that the answer ("in the attic") knows it
    const joined = [pending?.kind === 'need_place' ? pending.payload?.said : null, text].filter(Boolean).join(' / ').slice(-400);
    const said = SECRET_WORDS.test(joined) ? joined : '';
    outcome = transaction(db, () => runActions(db, { decision, home, member, photos: active, now, pendingKey: pkey, viewer, said }));
  } catch (err) {
    console.error('[agent] actions failed:', err.message);
    return reply(call(COPY.tryAgain, lang));
  }

  if (outcome.secretUndone) turn.secret = true;

  // A photo that now belongs to saved items is uploaded ahead of time (not awaited, errors only warn).
  if (deps.uploadsEnabled) for (const id of outcome.storedPhotos) warmOutboundPhoto(deps, id);

  // A thing lent out in this message gets a reminder in two weeks (src/reminders.js). Never worth a failed reply.
  let lentNow = 0;
  if (remindable) {
    try {
      lentNow = scheduleLoans(db, { homeId: home.id, member, actions: decision?.actions, itemIds: outcome.lent, now });
    } catch (err) {
      console.error('[agent] could not set a reminder:', err?.code || err?.name || 'Error');
    }
  }

  rememberBrainLang(db, member, decision);

  // 6. Build the parts: one text part first, then up to 3 photos.
  if (outcome.eraseDenied) return reply(call(COPY.eraseNotAllowed, lang, ownerNameOf(db, home.id)));
  if (outcome.deleteDenied) {
    // Not what the model wrote (it says things were removed): what was not done, and that the rest was.
    return reply(call(outcome.applied > 0 ? COPY.deleteNotAllowedRest : COPY.deleteNotAllowed, lang, ownerNameOf(db, home.id)));
  }
  if (outcome.askForget) {
    return reply(call(COPY.forgetAsk, lang, countItems(db, home.id, viewer, now)));
  }
  // A secret that somebody else keeps is not theirs to open: the model's words ("done") are not sent, the code says what is true.
  if (outcome.secretDenied && outcome.applied === 0) {
    turn.secret = true;
    // "You can tell Mia now", said by Mia: who keeps a secret is only told to somebody who names the thing. Anything else gets the
    // answer every question about presents gets, or "only Tom can open this" would tell that there is one.
    if (!mentions(foldName(words), outcome.secretDenied.item)) return reply(call(COPY.presentSilent, lang));
    return reply(call(COPY.secretNotYours, lang, outcome.secretDenied.name));
  }
  // Hiding something somebody else saved: the model's words ("done, hidden") are not sent when nothing else happened.
  if (outcome.hideDenied && outcome.applied === 0) {
    turn.secret = true;
    return reply(call(COPY.hideNotYours, SUPPORTED_LANGS.includes(baseLang(decision?.lang)) ? baseLang(decision.lang) : lang)); // the language of the reply, like the other secret lines
  }
  if (outcome.applied === 0 && outcome.failure) {
    return reply(call(COPY[outcome.failure], lang));
  }

  let value = typeof decision?.reply === 'string' ? decision.reply.trim().slice(0, MAX_REPLY_CHARS) : '';
  if (!value) value = call(COPY.done, lang);
  // A thing was kept secret or opened: the app says what is true, below. A reply of the model that talks about it ("your secret is
  // safe with me", "nobody will see it") is a promise the app does not make, so it is not sent.
  const secretLang = SUPPORTED_LANGS.includes(baseLang(decision?.lang)) ? baseLang(decision.lang) : lang;
  if (outcome.secrets.length > 0 || outcome.secretDenied || outcome.hideDenied) {
    turn.secret = true;
    if (SECRET_PROMISE.test(value)) value = call(COPY.done, secretLang);
  }
  // An answer about a thing somebody keeps secret ("where is Mia's present?") may say where it is, not who sees it or until when: the model
  // gets that wrong (it said Christmas Eve for the 26th). Those sentences are left out; what is left is the answer.
  if (outcome.secrets.length === 0 && !outcome.secretDenied && SECRET_PROMISE.test(value) && showsSecret({ decision, value, rows: input.catalog })) {
    value = withoutPromises(value) || call(COPY.done, secretLang);
  }
  // A question about presents that was answered with nothing this person may see: the model says "I have none saved" now and then, which
  // is no true answer and not the same one every time. So the app says its own.
  if (outcome.applied === 0 && foundNoPresent({ text, decision, value, rows: input.catalog })) value = call(COPY.presentSilent, secretLang);
  // The question "where is it?" for something that is to be kept secret: nothing is kept yet, so it promises nothing either.
  if (strict && outcome.secrets.length === 0 && SECRET_PROMISE.test(value) && (decision?.actions ?? []).some((a) => a?.type === 'need_place')) {
    value = call(COPY.wherePut, secretLang);
  }
  // Lent out (or back) with no place at home known: the one question is where it belongs, unless the reply asks already.
  if (outcome.unplaced.length > 0 && !asksSomething(value)) {
    const said = baseLang(decision?.lang);
    value += ` ${call(COPY.whereHome, SUPPORTED_LANGS.includes(said) ? said : lang, [...new Set(outcome.unplaced)].slice(0, 3).join(', '))}`;
  }
  if (lentNow > 0) {
    const said = baseLang(decision?.lang);
    value += `\n\n${remindText('set', SUPPORTED_LANGS.includes(said) ? said : lang, lentNow, FIRST_AFTER_MS)}`;
  }
  if (outcome.secrets.length > 0) value += `\n\n${secretLines(db, home.id, outcome.secrets, secretLang)}`;
  if (outcome.secretDenied) value += `\n\n${call(COPY.secretNotYours, secretLang, outcome.secretDenied.name)}`;
  if (outcome.hideDenied) value += `\n\n${call(COPY.hideNotYours, secretLang)}`;
  // A photo that could be kept but not read is only left out of the notes when it ended up on something.
  const linked = (p) => p.kept && (outcome.storedPhotos.has(stored.get(p.n)) || getPending(db, pkey, now) !== null);
  const notices = readable.length > 0 || kept.length === 0 ? problems : problems.filter((p) => !linked(p));
  if (notices.length > 0) value += `\n\n${sayProblems(notices)}`;
  if (extraPhotos > 0) value += `\n\n${call(COPY.extraPhotos, lang, MAX_PHOTOS_PER_MESSAGE)}`;

  const parts = [{ type: 'text', value }];
  for (const photo of photosForItems(db, home.id, decision?.show_photos, viewer, MAX_PHOTOS_BACK, now)) {
    try {
      const part = await deps.media.toOutboundPart(photo.photoId, { db });
      if (part && part.type === 'media') parts.push(part);
    } catch (err) {
      console.warn('[agent] could not prepare a photo to send:', err.code || err.message);
    }
  }
  // A turn that shows a secret thing (its name or place in the reply, its photo, a change to it) or that a person who keeps one
  // wrote about presents is never public: it is told to the mirror (src/inbound.js).
  if (showsSecret({ decision, value, rows: input.catalog }) || (input.catalog.some((r) => r.secret) && (SECRET_WORDS.test(text) || PRESENT_WORDS.test(text)))) turn.secret = true;
  const answer = { parts, summary: value };
  // Nothing was done and the reply asks something: the next message may be the answer to it.
  if (text && outcome.applied === 0 && asksSomething(decision?.reply)) {
    rememberQuestion(pkey, { said: text, asked: value, before: question }, now);
    // A "which one?" that names several saved things: the choices for a poll under the question (src/native.js sends it).
    const options = alike ? (alike.length <= MAX_POLL_OPTIONS ? alikeOptions(alike) : null) : pollOptions(value, input.catalog);
    const choices = msg.service === 'web' ? null : options;
    if (choices) answer.pollOptions = choices;
  }
  // A photo of this message was saved with items: the bot puts a heart on it (src/native.js).
  if (outcome.saved && stored.size > 0) answer.savedPhoto = true;
  // After a save, with no question left open, a member without a name is asked for it (once): see withNameAsk.
  if (outcome.saved && !group && !getPending(db, pkey, now) && outcome.unplaced.length === 0) {
    const brainLang = baseLang(decision?.lang);
    answer.wantsName = brainLang ?? lang;
  }
  return answer;
}

/**
 * First message of an unknown sender: always a new home with this sender as owner.
 * @returns {{reply: object} | {home: object, member: object}}
 *   reply: START, HELP, an empty message or JOIN <CODE> (straight into that home) are answered here.
 *   home and member: any other first message, which the caller answers through the normal path.
 */
function onboard(db, { msg, senderHash, hint, text, hasMedia, now }) {
  const lang = resolveLang(text, null);
  try {
    return onboardNew(db, { msg, senderHash, hint, text, hasMedia, now, lang });
  } catch (err) {
    if (err instanceof JoinRefused) return { reply: err.reply }; // the home that was just made is rolled back
    throw err;
  }
}

/** A JOIN from a new sender that was refused (too many tries, owner not reachable ...): thrown to undo the new home. */
class JoinRefused extends Error {
  constructor(reply) {
    super('join refused');
    this.reply = reply;
  }
}

function onboardNew(db, { msg, senderHash, hint, text, hasMedia, now, lang }) {
  return transaction(db, () => {
    const { home, member } = createHomeFor(db, { senderHash, chatId: msg.chatId, lang, hint, now });
    const code = parseJoin(text);
    // START, HELP, an empty message or a plain greeting (any language) get the full welcome. With a photo
    // attached the message is never "plain": it is answered, and the photo is saved or asked about.
    const plainWelcome = !hasMedia && (!text || HELP_RE.test(text) || isGreeting(text));
    if (code === null && !plainWelcome) return { home, member };

    let intro = '';
    if (code !== null) {
      // Asking to join never joins: the owner is asked. A code that does not exist keeps the old welcome
      // with the bad-code note; any other refusal (too many tries, owner not reachable) is said first.
      const result = code ? requestJoin(db, { member, code, hint, chatId: msg.chatId, now }) : { status: 'not_found' };
      if (result.status === 'created') return { reply: joinReply(result, lang) };
      // A refused or throttled request never leaves a home of its own behind and never gets the full welcome: the
      // person is only told why, and the next message they write starts a home. Only a wrong code keeps the old
      // answer (the code was not found, so a home was started, and they are told so).
      if (result.status !== 'not_found') throw new JoinRefused(joinReply(result, lang));
      intro = `${call(COPY.welcomeBadCode, lang)}\n\n`;
    }
    return { reply: reply(intro + call(COPY.welcome, lang, home.invite_code)) };
  });
}

// ---- joining a home (src/core/joins.js) and the dashboard link ----

/** The text for the owner: someone asks to join, with the one-time code. The summary hides the code. */
function ownerAskNotice(created) {
  const lang = resolveLang('', created.owner);
  const hint = created.request.hint;
  const name = created.requester?.display_name || null; // named when they told us, else only the masked contact
  return {
    chatId: created.owner.chat_id,
    parts: [{ type: 'text', value: call(COPY.joinOwnerAsk, lang, hint, created.pin, name) }],
    summary: call(COPY.joinOwnerAsk, lang, hint, '****'),
  };
}

/** The answer to `JOIN <CODE>` for the requester (and, when a request was made, the message for the owner). */
function joinReply(result, lang) {
  switch (result.status) {
    case 'created':
      return { ...reply(call(COPY.joinAsked, lang)), notify: [ownerAskNotice(result)] };
    case 'pending':
      return reply(call(COPY.joinPending, lang));
    case 'already':
      return reply(call(COPY.alreadyIn, lang));
    case 'not_found':
      return reply(call(COPY.badCode, lang));
    case 'owner_unreachable':
      return reply(call(COPY.joinOwnerUnreachable, lang));
    case 'cooldown':
      return reply(call(result.reason === 'locked' ? COPY.joinLocked : COPY.joinTryLater, lang));
    default: // throttled, requester_busy, owner_busy
      return reply(call(COPY.joinTryLater, lang));
  }
}

/**
 * The welcome of a person who was let into a home, in the language of their own message, else the home's: the text
 * of COPY.joined, and for a member with no name who was never asked, the one question for it (marked as asked).
 */
export function joinedWelcome(db, member, { text = '', now = Date.now(), lang, askNames } = {}) {
  const useLang = lang ?? detectLang(text) ?? baseLang(member?.preferred_lang) ?? homeLang(db, member.home_id);
  const answer = appendNameAsk({ db, askNames }, reply(call(COPY.joined, useLang)), member, useLang, now);
  return answer.summary;
}

/** The answer to a 4-digit message that belonged to a join request. */
function pinReply(db, outcome, { lang, text, now, askNames }) {
  switch (outcome.status) {
    case 'joined': {
      const answer = reply(joinedWelcome(db, outcome.member, { text, now, askNames }));
      if (outcome.owner?.chat_id) {
        const ownerLang = resolveLang('', outcome.owner);
        const value = call(COPY.joinOwnerJoined, ownerLang, outcome.hint, outcome.name);
        answer.notify = [{ chatId: outcome.owner.chat_id, parts: [{ type: 'text', value }], summary: value }];
      }
      return answer;
    }
    case 'wrong':
      return reply(call(COPY.joinWrongCode, lang, outcome.left));
    case 'locked':
      return reply(call(COPY.joinLocked, lang));
    default: // expired
      return reply(call(COPY.joinExpired, lang));
  }
}

/**
 * The magic link for the owner's dashboard: `<PUBLIC_URL>/home#t=<token>`. The token is after the #, so it
 * never reaches a server log or a referrer. The `summary` (logs, public mirror) has no token in it.
 */
function dashboardReply(deps, { member, text, lang, now, brainLang }) {
  const wordLang = DASHBOARD_WORD_LANG.find(([, re]) => re.test(text.trim()))?.[0];
  const useLang = brainLang ?? detectLang(text) ?? wordLang ?? lang; // brainLang: the brain's own read of a free wording
  const made = createDashboardToken(deps.db, member, { now });
  if (!made.ok) return reply(call(COPY.dashboardOwnerOnly, useLang));
  const base = safeBaseUrl(deps.publicUrl ?? process.env.PUBLIC_URL);
  const copy = base ? COPY.dashboardLink : COPY.dashboardLinkRelative;
  const link = `${base}/home#t=${made.token}`;
  return { parts: [{ type: 'text', value: call(copy, useLang, link) }], summary: call(copy, useLang, '[link]') };
}

/** The ADMIN_NUMBERS value to use: `deps.adminNumbers` when a caller sets it (tests), else the environment. */
const adminNumbersOf = (deps) => (deps.adminNumbers !== undefined ? deps.adminNumbers : process.env.ADMIN_NUMBERS);

/**
 * The magic link for the operator's stats page: `<PUBLIC_URL>/admin#t=<token>`, English only. The token is
 * after the #, so it never reaches a server log or a referrer. The `summary` (logs, public mirror) is just
 * `[link]`: no token, and nothing that says what the link is for.
 */
function adminReply(deps, { now }) {
  const made = createAdminToken(deps.db, { now });
  const base = safeBaseUrl(deps.publicUrl ?? process.env.PUBLIC_URL);
  const link = `${base}/admin#t=${made.token}`;
  const value = base
    ? `Here is your admin link. It works once, for 15 minutes:\n${link}`
    : `Your admin link is ready, but I don't know this app's web address. Open the app's website followed by this part (it works once, for 15 minutes):\n${link}`;
  return { parts: [{ type: 'text', value }], summary: '[link]', mirror: false };
}

/**
 * The home list as a PDF. The asker gets a short note at once (the `parts`), and `followUp` is the job that
 * makes the PDF in a Luxor sandbox and gives back the message to send when it is done: the PDF alone, or
 * an honest short text when it could not be made. inbound.js runs the job after the note is delivered and
 * sends its result to the same chat, behind whatever that chat is still sending. No exporter, no chat to
 * answer later, an empty home or a used up limit: one short text, no job.
 */
function exportReply(msg, deps, { home, text, lang, brainLang }) {
  const useLang = brainLang ?? detectLang(text) ?? lang;
  const exporter = deps.exporter;
  if (!exporter || !msg.chatId || typeof deps.media?.documentToOutboundPart !== 'function') {
    return reply(call(COPY.listUnavailable, useLang));
  }
  const started = exporter.start(deps.db, { homeId: home.id, lang: useLang, dataDir: deps.dataDir, keys: { home: home.id } });
  if (!started.ok) {
    if (started.reason === 'empty') return reply(call(COPY.listEmpty, useLang));
    if (started.reason === 'limit' && started.scope === 'home') return reply(call(COPY.listLimit, useLang));
    return reply(call(COPY.listUnavailable, useLang)); // not configured, or the daily budget of the whole app is used up
  }
  const job = async () => {
    try {
      const out = await started.run();
      const part = await deps.media.documentToOutboundPart({ filename: out.filename, contentType: 'application/pdf', data: out.pdf });
      return { parts: [part], summary: `[home list PDF, ${out.counts.items} items]`, ifSendFails: reply(call(COPY.listSendFailed, useLang)) };
    } catch (err) {
      console.error('[agent] home list failed:', err?.code || err?.name || 'Error'); // never the message: it can quote what we sent
      return reply(call(COPY.listUnavailable, useLang));
    }
  };
  return { ...reply(call(COPY.listAck, useLang)), followUp: { chatId: msg.chatId, job, cancel: () => started.cancel() } };
}

/**
 * The picture of the house. The asker gets a short note at once (the `parts`), and `followUp` is the job that has the
 * picture drawn in a Luxor sandbox and gives back the message to send when it is done: the picture alone (no text under it),
 * or an honest short text when it could not be made. Like the home list, inbound.js runs the job after the note is delivered.
 * No maker, no chat to answer later, an empty home or a used up limit: one short text, no job. A new person with no home yet
 * has an empty one, so is told so.
 */
function houseReply(msg, deps, { home, lang }) {
  const maker = deps.house;
  if (!maker || !msg.chatId || typeof deps.media?.documentToOutboundPart !== 'function') {
    return reply(call(COPY.houseUnavailable, lang));
  }
  const started = maker.start(deps.db, { homeId: home.id, lang, keys: { home: home.id } });
  if (!started.ok) {
    if (started.reason === 'empty') return reply(call(COPY.houseEmpty, lang));
    if (started.reason === 'limit' && started.scope === 'home') return reply(call(COPY.houseLimit, lang));
    return reply(call(COPY.houseUnavailable, lang)); // not configured, or the daily budget of the whole app is used up
  }
  const job = async () => {
    try {
      const out = await started.run();
      // A picture goes the way the PDF does: uploaded with its own type, sent as one media part and no text next to it.
      const part = await deps.media.documentToOutboundPart({ filename: out.mime === 'image/png' ? 'house.png' : 'house.jpg', contentType: out.mime, data: out.image });
      return { parts: [part], summary: '[picture of the house]', ifSendFails: reply(call(COPY.houseSendFailed, lang)) };
    } catch (err) {
      console.error('[agent] house picture failed:', err?.code || err?.name || 'Error'); // never the message: it can quote what we sent
      return reply(call(COPY.houseUnavailable, lang));
    }
  };
  return { ...reply(call(COPY.houseAck, lang)), followUp: { chatId: msg.chatId, job, cancel: () => started.cancel() } };
}

// ---- the family's group chat (src/group.js) ----

/**
 * Somebody who is not in the home asks something in the home's group chat. Asking is all they may do: the brain gets the
 * home's catalog and no name, no role and no history, a decision that holds anything but an answer is not run (the reply
 * says that only people of the home can change things), and nothing about the asker is stored. The question the bot asks
 * back is remembered in memory only, under `asker`, so the next message of that person can answer it.
 * @param {{home: object, text: string, asker: string}} ctx text: the message without the call; asker: a key of this person in this group
 */
export async function askInGroup(msg, deps, { home, text, asker }) {
  const { db } = deps;
  const now = clock(deps);
  const lang = detectLang(text) ?? homeLang(db, home.id);
  const question = takeQuestion(asker, now);
  // "which boxes are missing?" and "is box 3 here?" in the moving-day list: anybody may ask (names of boxes and rooms only), changing a box is for the people of the home.
  const moved = question ? null : moveCommand(db, { home, member: null, text, now, canChange: false });
  if (moved) return reply(moved.refused ? call(COPY.groupMembersOnly, moved.lang) : moved.text);
  const capped = overSpendCap(deps, { sender: msg.sender, senderHash: (deps.hash ?? senderHasher(db))(senderKey(msg.sender)), kind: 'text', lang, now });
  if (capped) return capped.answer;
  // Nobody in the group is told apart from the others, so no secret is shown here (viewer null).
  const input = { text, catalog: catalog(db, home.id, null, undefined, now), places: places(db, home.id, null, now), defaultLang: lang };
  if (question) input.pending = { kind: 'question', payload: question };
  if (Number.isFinite(msg.waitedMs)) input.budgetMs = Math.max(replyDeadline(deps, msg) - Date.now(), 0);

  let decision;
  try {
    decision = await deps.brain.think(input);
  } catch (err) {
    console.error('[agent] brain failed:', err.code || err.name || 'Error', err.status ?? '');
    return reply(call(COPY.tryAgain, lang));
  }
  const actions = Array.isArray(decision?.actions) ? decision.actions : [];
  const traces = actions.filter((a) => a?.type === 'trace_item');
  if (traces.length > 0) return traceReply(db, { home, member: { id: null }, viewer: null, ids: traces.map((a) => a.item_id), text, lang, now });
  if (actions.some((a) => a?.type && a.type !== 'none')) return reply(call(COPY.groupMembersOnly, lang));

  const said = (typeof decision?.reply === 'string' ? decision.reply.trim().slice(0, MAX_REPLY_CHARS) : '') || call(COPY.done, lang);
  // "Is there a present for Mia?" in the family group: the same one answer as in a private chat.
  if (foundNoPresent({ text, decision, value: said, rows: input.catalog })) return reply(call(COPY.presentSilent, lang));
  const value = said;
  const parts = [{ type: 'text', value }];
  for (const photo of photosForItems(db, home.id, decision?.show_photos, null, MAX_PHOTOS_BACK, now)) {
    try {
      const part = await deps.media.toOutboundPart(photo.photoId, { db });
      if (part && part.type === 'media') parts.push(part);
    } catch (err) {
      console.warn('[agent] could not prepare a photo to send:', err.code || err.message);
    }
  }
  if (asksSomething(decision?.reply)) rememberQuestion(asker, { said: text, asked: value, before: question }, now);
  return { parts, summary: value };
}

/** "group": the owner asks the bot to open the family's group chat. Asks for a YES first (the numbers become visible to each other). */
function groupCommandReply(deps, { member, home, lang, now }) {
  const { db } = deps;
  if (getMember(db, member.id)?.role !== 'owner') return reply(call(COPY.groupOpenOwnerOnly, lang));
  if (!groupOpenAvailable(deps.linq)) return reply(call(COPY.groupOpenUnavailable, lang));
  const people = peopleWithChat(db, home.id).length;
  if (people < 2) return reply(call(COPY.groupOpenNeedMore, lang, home.invite_code)); // a group needs the bot and two people
  setPending(db, member.id, 'confirm_forget', { openGroup: true }, now); // the pending table only knows two kinds: this one is told apart by its payload
  return reply(call(COPY.groupOpenAsk, lang, people));
}

/** The owner said YES: read the numbers from Linq, open the group, link it and name it. Says honestly when it did not work. */
async function openGroupReply(deps, { member, home, lang, now }) {
  const owner = getMember(deps.db, member.id);
  if (owner?.role !== 'owner' || !groupOpenAvailable(deps.linq)) return reply(call(COPY.groupOpenUnavailable, lang));
  const base = safeBaseUrl(deps.publicUrl ?? process.env.PUBLIC_URL);
  const opened = await openGroup({
    db: deps.db,
    linq: deps.linq,
    home,
    owner,
    text: call(COPY.groupFirst, lang),
    name: call(COPY.listHomeName, lang),
    iconUrl: base ? `${base}/brand/${GROUP_ICON}` : null,
    now,
  });
  return reply(opened.ok ? call(COPY.groupOpened, lang, opened.count) : call(COPY.groupOpenFailed, lang));
}

/**
 * The answer to "I can't find the drill": where it belongs, who has it (when someone does), and the last time its place
 * was set (who, when, and where it was before). "You" for the person asking, no name at all for somebody who never gave
 * one or is gone. Every fact is read from the item and its history rows. An id that is
 * not an item of this home is left out; when none is left the reply is the usual "couldn't find that item".
 */
function traceReply(db, { home, member, viewer, ids, text, lang, now, brainLang }) {
  const useLang = brainLang ?? detectLang(text) ?? lang;
  let secret = false; // one of the things is kept secret from others: the answer stays off the public mirror
  const blocks = [...new Set(ids)].slice(0, 3).flatMap((id) => {
    const trail = itemTrail(db, home.id, id, viewer, now);
    if (!trail) return [];
    const { item, last } = trail;
    if (isSecretNow(item, now)) secret = true;
    const lines = [item.place ? call(COPY.trailPlace, useLang, item.name, item.place) : item.held_by ? '' : call(COPY.trailNoPlace, useLang, item.name)].filter(Boolean);
    if (item.held_by) lines.push(call(COPY.trailHeld, useLang, item.held_by, shortDate(item.held_since ?? item.updated_at, useLang, now)));
    if (last) {
      const when = shortDate(last.at, useLang, now);
      const moved = last.action === 'move' && last.from ? 'trailMoved' : 'trailPut';
      const facts = moved === 'trailMoved' ? [when, last.from] : [when];
      if (!last.by || !getMember(db, last.by_member)?.display_name) lines.push(call(COPY[`${moved}Unnamed`], useLang, ...facts));
      else if (last.by_member === member.id) lines.push(call(COPY[`${moved}You`], useLang, ...facts));
      else lines.push(call(COPY[moved], useLang, last.by, ...facts));
    }
    return [lines.join(' ')];
  });
  if (blocks.length === 0) return reply(call(COPY.notFound, useLang));
  return { ...reply([call(COPY.trailKnown, useLang), ...blocks, call(COPY.trailEnd, useLang)].join('\n\n')), ...(secret ? { secret: true } : {}) };
}

/** The name of the home's owner when they gave one, else ''. */
function ownerNameOf(db, homeId) {
  return getOwner(db, homeId)?.display_name || '';
}

/** The language the brain answered in becomes the member's last detected language. */
function rememberBrainLang(db, member, decision) {
  if (typeof decision?.lang === 'string' && decision.lang && decision.lang !== member.lang) {
    setMemberLang(db, member.id, decision.lang.slice(0, 12));
  }
}

/**
 * Add the one question for the member's name after an answer, in the same text part, and remember it was asked. Only a
 * member with no name who was never asked gets it (read again from the database, so a name given in this very
 * message, or a question asked before, means no question).
 */
function appendNameAsk({ db, askNames }, answer, member, lang, now) {
  if (askNames === false) return answer; // a switch for tests that are about something else (deps.askNames)
  const fresh = getMember(db, member.id);
  const first = answer?.parts?.[0];
  if (!fresh || !canAskName(fresh) || first?.type !== 'text') return answer;
  if (!COPY.nameAsk[lang]) return answer; // an English question under a Greek answer: better not asked, and not marked as asked
  markNameAsked(db, fresh.id, now);
  const value = `${first.value}\n\n${call(COPY.nameAsk, lang)}`;
  return { ...answer, parts: [{ ...first, value }, ...answer.parts.slice(1)], summary: value };
}

/** An answer that asked for it (`wantsName`: the language) gets the name question; the marker never leaves this module. */
function withNameAsk(deps, answer, member, now) {
  if (!answer || !answer.wantsName) return answer;
  const { wantsName, ...rest } = answer;
  return appendNameAsk(deps, rest, member, wantsName, now);
}

/** The language of the line that is added to the first answer: the one the brain just answered in, when it is none of the five. */
function answeredLang(db, member, text) {
  const fresh = getMember(db, member.id) ?? member;
  const spoken = baseLang(fresh.lang);
  return spoken && !SUPPORTED_LANGS.includes(spoken) ? spoken : resolveLang(text, fresh);
}

/** Add the one-line welcome (with the JOIN code) after the answer, in the same text part. */
function withWelcomeLine(answer, code, lang, line) {
  const first = answer?.parts?.[0];
  if (first?.type !== 'text' || first.value.includes(`JOIN ${code}`)) return answer; // HELP already shows the code
  const value = `${first.value}\n\n${call(line, lang, code)}`;
  return { ...answer, parts: [{ ...first, value }, ...answer.parts.slice(1)], summary: value };
}

/**
 * Execute Decision.actions in order. Only items of this home are ever touched; unknown ids are ignored.
 * @returns {{applied: number, failure: string | null, askForget: boolean, storedPhotos: Set<string>}}
 */
/** Whose secret it is, for the reply: the name of the thing and of the member who keeps it ('' when they have none or left). */
function keptBy(db, homeId, { item, by }) {
  const keeper = getMember(db, by);
  return { item, name: keeper?.home_id === homeId ? keeper.display_name || '' : '' };
}

function runActions(db, { decision, home, member, photos, now, pendingKey = member.id, viewer, said = '' }) {
  if (viewer === undefined) throw new TypeError('runActions needs a viewer: the member id, or null in the group chat');
  const actions = Array.isArray(decision?.actions) ? decision.actions : [];
  // Never cut a list: the reply was written for all of it and would claim more than was done. The caller's
  // transaction is rolled back and the member gets the "try again" reply.
  if (actions.length > MAX_ACTIONS) throw new Error(`a decision holds at most ${MAX_ACTIONS} actions, got ${actions.length}`);
  const undo = undoGroup();
  const ctx = { db, home: home.id, member: member.id, viewer, undo, now };
  const out = { applied: 0, failure: null, askForget: false, eraseDenied: false, deleteDenied: false, hideDenied: false, saved: false, storedPhotos: new Set(), lent: [], unplaced: [], secrets: [], secretDenied: null };
  const noPlace = new Set(); // things lent out before their place was known (or back with none): the reply asks where they belong
  let added = false;
  let askedPlace = false;
  const waiting = []; // the items of every need_place action: one question, one pending row

  for (const action of actions) {
    switch (action?.type) {
      case 'add_items': {
        // saved as lent: "with person: Sam" became a holder in the brain (src/core/loan.js); the member's own name when they have it
        const holder = action.held ? (action.held.by_me ? memberName(db, member) : action.held.holder) : null;
        const result = addItems(db, {
          ...ctx,
          place: action.place,
          items: action.items,
          photoId: photoFor(action, photos),
          holder,
          secret: action.keep ?? null,
        });
        if (result.items.length > 0) {
          out.applied++;
          added = true;
          out.saved = true;
          if (action.keep) out.secrets.push({ kind: 'kept', from: action.keep.from, until: action.keep.until });
          for (const item of result.items) {
            if (item.photo_id) out.storedPhotos.add(item.photo_id);
            if (holder) noPlace.add(item.id);
            if (holder && !action.held.by_me) out.lent.push(item.id);
          }
        } else {
          out.failure ??= 'tryAgain';
        }
        break;
      }
      case 'need_place': {
        // Items seen in a named photo carry its number, so the answer can link each one to its own photo.
        const items = Array.isArray(action.items) ? action.items : [];
        const n = Number.isInteger(action.photo) && photos.has(action.photo) ? action.photo : null;
        waiting.push(...(n ? items.map((item) => ({ ...item, photo: n })) : items));
        askedPlace = true;
        out.applied++;
        break;
      }
      case 'move_item':
        step(out, moveItem(db, { ...ctx, itemId: action.item_id, newPlace: action.new_place }));
        break;
      case 'set_secret': {
        // keep: who it is kept from and until when (null: open it). Only the member who keeps an active secret may change it.
        const result = setSecret(db, { ...ctx, itemId: action.item_id, secret: action.keep ?? null, newPlace: action.new_place ?? null });
        if (result.ok) {
          out.applied++;
          out.secrets.push(result.opened ? { kind: 'opened' } : { kind: 'kept', from: action.keep.from, until: action.keep.until });
        } else if (result.reason === 'not_yours') {
          out.secretDenied ??= keptBy(db, home.id, result);
        } else if (result.reason === 'not_saved_by_you') {
          out.hideDenied = true; // somebody else saved it: nothing was changed
        } else {
          out.failure ??= 'notFound';
        }
        break;
      }
      case 'move_place': {
        const result = movePlace(db, { ...ctx, place: action.place, newPlace: action.new_place });
        if (result.moved > 0) out.applied++;
        else out.failure ??= 'notFound';
        break;
      }
      case 'rename_item':
        step(out, renameItem(db, { ...ctx, itemId: action.item_id, newName: action.new_name }));
        break;
      case 'set_holder': {
        // by_me: the member's own name, the same one the catalog shows as "added by"; a null holder ends the mark
        const result = setHolder(db, { ...ctx, itemId: action.item_id, holder: action.by_me ? memberName(db, member) : action.holder });
        step(out, result);
        if (result) noPlace.add(result.id);
        break;
      }
      case 'set_count':
        step(out, setCount(db, { ...ctx, itemId: action.item_id, count: action.count }));
        break;
      case 'add_note':
        step(out, addNote(db, { ...ctx, itemId: action.item_id, note: action.note }));
        break;
      case 'delete_item':
        // May this member remove things? Read from the database at this moment (the owner always may). The other actions
        // of the same message still run; the reply says what was not done.
        if (!canDelete(getMember(db, member.id))) {
          out.deleteDenied = true;
          break;
        }
        {
          // "Delete the gift", said by somebody who may see it: a secret thing is only removed by the member who keeps it.
          const kept = getItem(db, home.id, action.item_id, viewer, now);
          if (kept && !mayChange(db, kept, member.id, now)) out.secretDenied ??= keptBy(db, home.id, { item: kept.name, by: kept.secret.by });
          else step(out, deleteItem(db, { ...ctx, itemId: action.item_id }));
        }
        break;
      case 'undo': {
        const result = undoLast(db, { home: home.id, member: member.id, viewer, now });
        if (result.ok) out.applied++;
        else out.failure ??= result.stale ? 'undoStale' : 'nothingToUndo';
        if (result.secret) out.secretUndone = true;
        break;
      }
      case 'forget_all_request':
        // Only a member who may erase the home can ask for it to be erased: from the database, not from the model.
        if (!canErase(getMember(db, member.id))) {
          out.eraseDenied = true;
          break;
        }
        setPending(db, pendingKey, 'confirm_forget', {}, now);
        out.askForget = true;
        out.applied++;
        break;
      case 'set_my_name': {
        const named = setMemberName(db, member.id, action.name);
        if (named.ok) out.applied++;
        else out.failure ??= 'tryAgain';
        break;
      }
      default:
        break; // 'none' and anything unknown
    }
  }

  if (askedPlace) setPending(db, pendingKey, 'need_place', pendingPayload(waiting, photos, said ? { said } : {}), now);
  if (added && !askedPlace) {
    const pending = getPending(db, pendingKey, now);
    if (pending?.kind === 'need_place') clearPending(db, pendingKey);
  }
  commitUndo(db, { home: home.id, member: member.id, group: undo, now });
  // what still has no place at home after all of it (a later move_item of the same decision gives one)
  out.unplaced = [...noPlace].map((id) => getItem(db, home.id, id, viewer, now)).filter((item) => item && !item.place).map((item) => item.name);
  return out;
}

function step(out, result) {
  if (result) out.applied++;
  else out.failure ??= 'notFound';
}
