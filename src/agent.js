// Orchestrator (docs/ARCHITECTURE.md, "Flow"): one inbound message in, one reply out.
// Fixed commands (welcome, JOIN, HELP, YES/NO) never reach the AI. Everything else goes to
// deps.brain.think() once, and the Decision it returns is executed here, in order.
// A new sender whose first message is not a command or a plain greeting gets a home and the brain
// answers that very message, with a one-line welcome (and the JOIN code) added after the answer.
// No special first word is needed: START only exists because the companion page pre-fills it.
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { transaction } from './store.js';
import {
  createHomeFor,
  getHome,
  getMemberBySender,
  joinHome,
  normalizeCode,
  setMemberChat,
  setMemberLang,
} from './core/homes.js';
import { claimInvite, senderHasher, senderKey } from './core/invites.js';
import { detectLang, resolveLang } from './lang.js';
import {
  addItems,
  catalog,
  clearPending,
  commitUndo,
  countItems,
  deleteItem,
  forgetAll,
  getPending,
  insertPhoto,
  lastAction,
  moveItem,
  photosForItems,
  places,
  renameItem,
  setPending,
  undoGroup,
  undoLast,
} from './core/items.js';

const MAX_ACTIONS = 20;
const MAX_PHOTOS_BACK = 3;
const MAX_REPLY_CHARS = 2000;

// ---- fixed replies (English, Arabic, German, Spanish, French) ----
// Every entry has all five languages, with the same meaning. The command word stays "JOIN" in all of them.

export const COPY = {
  welcome: {
    en: (code) =>
      `Hi! I'm your home's shared memory. Just text me, in any language: tell me where you put things, in a sentence or with a photo, and anyone in your home can ask me later, like "where are the scissors?" Made a mistake? Say so in your own words and I'll undo it.\n\nTo add someone from your home, ask them to text me:\nJOIN ${code}`,
    ar: (code) =>
      `أهلاً! أنا ذاكرة البيت المشتركة. راسلني بأي لغة: أخبرني أين وضعت أغراضك، بجملة أو بصورة، ويستطيع أي شخص من بيتك أن يسألني لاحقاً: "أين المقص؟" وإذا أخطأت، قل ذلك بكلماتك وسأتراجع عن التعديل.\n\nلإضافة شخص من بيتك، اطلب منه أن يرسل لي:\nJOIN ${code}`,
    de: (code) =>
      `Hallo! Ich bin das gemeinsame Gedächtnis deines Zuhauses. Schreib mir einfach, in jeder Sprache: Sag mir, wo du etwas hingelegt hast, in einem Satz oder mit einem Foto, und alle in deinem Zuhause können mich später fragen, zum Beispiel "Wo ist die Schere?" Falsch gespeichert? Sag es mir mit deinen eigenen Worten und ich mache es rückgängig.\n\nUm jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}`,
    es: (code) =>
      `¡Hola! Soy la memoria compartida de tu hogar. Escríbeme en cualquier idioma: cuéntame dónde guardaste las cosas, con una frase o con una foto, y cualquiera de tu hogar podrá preguntarme después, por ejemplo "¿dónde están las tijeras?". ¿Te equivocaste? Dímelo con tus propias palabras y lo deshago.\n\nPara añadir a alguien de tu hogar, pídele que me escriba:\nJOIN ${code}`,
    fr: (code) =>
      `Bonjour ! Je suis la mémoire partagée de ta maison. Écris-moi dans n'importe quelle langue : dis-moi où tu as rangé les choses, en une phrase ou avec une photo, et toute personne de ta maison pourra me demander plus tard, par exemple "où sont les ciseaux ?". Une erreur ? Dis-le avec tes propres mots et j'annule.\n\nPour ajouter quelqu'un de ta maison, demande-lui de m'écrire :\nJOIN ${code}`,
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
  },
  invitedWelcome: {
    en: (code) =>
      `Hi! You've been added to your home's shared memory, so you can already find what everyone saved. I'm here to remember where things are: just text me, in any language, where you put something, in a sentence or with a photo, and anyone in your home can ask me later, like "where are the scissors?" Made a mistake? Say so in your own words and I'll undo it.\n\nTo add someone else from your home, ask them to text me:\nJOIN ${code}`,
    ar: (code) =>
      `أهلاً! تمت إضافتك إلى ذاكرة بيتك المشتركة، فيمكنك من الآن العثور على ما حفظه الجميع. أنا هنا لأتذكر أين توجد الأغراض: راسلني بأي لغة وأخبرني أين وضعت شيئاً، بجملة أو بصورة، ويستطيع أي شخص من بيتك أن يسألني لاحقاً: "أين المقص؟" وإذا أخطأت، قل ذلك بكلماتك وسأتراجع عن التعديل.\n\nلإضافة شخص آخر من بيتك، اطلب منه أن يرسل لي:\nJOIN ${code}`,
    de: (code) =>
      `Hallo! Du wurdest zum gemeinsamen Gedächtnis deines Zuhauses hinzugefügt und kannst schon jetzt finden, was alle gespeichert haben. Ich merke mir, wo Dinge liegen: Schreib mir einfach, in jeder Sprache, wo du etwas hingelegt hast, in einem Satz oder mit einem Foto, und alle in deinem Zuhause können mich später fragen, zum Beispiel "Wo ist die Schere?" Falsch gespeichert? Sag es mit deinen eigenen Worten und ich mache es rückgängig.\n\nUm noch jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}`,
    es: (code) =>
      `¡Hola! Te añadieron a la memoria compartida de tu hogar, así que ya puedes encontrar lo que guardó cada uno. Yo recuerdo dónde están las cosas: escríbeme en cualquier idioma dónde guardaste algo, con una frase o con una foto, y cualquiera de tu hogar podrá preguntarme después, por ejemplo "¿dónde están las tijeras?". ¿Te equivocaste? Dímelo con tus propias palabras y lo deshago.\n\nPara añadir a otra persona de tu hogar, pídele que me escriba:\nJOIN ${code}`,
    fr: (code) =>
      `Bonjour ! Te voilà dans la mémoire partagée de ta maison, tu peux donc déjà retrouver ce que chacun a enregistré. Je me souviens d'où sont les choses : écris-moi dans n'importe quelle langue où tu as rangé quelque chose, en une phrase ou avec une photo, et toute personne de ta maison pourra me demander plus tard, par exemple "où sont les ciseaux ?". Une erreur ? Dis-le avec tes propres mots et j'annule.\n\nPour ajouter quelqu'un d'autre de ta maison, demande-lui de m'écrire :\nJOIN ${code}`,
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
  help: {
    en: (code) =>
      `Here's how I work:\n- Tell me where something is: "scissors are in the kitchen drawer", or send a photo of it.\n- Ask me later: "where are the scissors?" or "what's in the garage?"\n- Fix a mistake: "move the scissors to the shed", or just say you want to undo it, in your own words and in any language.\n- To add someone from your home, they text me:\nJOIN ${code}\n- Say "forget everything" to wipe the memory (I'll ask first).`,
    ar: (code) =>
      `هكذا أعمل:\n- أخبرني أين شيء ما: "المقص في درج المطبخ"، أو أرسل صورة له.\n- اسألني لاحقاً: "أين المقص؟" أو "ماذا يوجد في المرآب؟"\n- صحح خطأ: "انقل المقص إلى المخزن"، أو قل بكلماتك وبأي لغة أنك تريد التراجع.\n- لإضافة شخص من بيتك، يرسل لي:\nJOIN ${code}\n- قل "انس كل شيء" لمسح الذاكرة (سأسألك أولاً).`,
    de: (code) =>
      `So funktioniere ich:\n- Sag mir, wo etwas ist: "Die Schere liegt in der Küchenschublade", oder schick ein Foto davon.\n- Frag mich später: "Wo ist die Schere?" oder "Was ist in der Garage?"\n- Fehler korrigieren: "Leg die Schere in den Schuppen", oder sag einfach mit deinen eigenen Worten und in jeder Sprache, dass du es rückgängig machen willst.\n- Um jemanden aus deinem Zuhause hinzuzufügen, soll die Person mir schreiben:\nJOIN ${code}\n- Sag "vergiss alles", um die Erinnerung zu löschen (ich frage vorher nach).`,
    es: (code) =>
      `Así funciono:\n- Dime dónde está algo: "las tijeras están en el cajón de la cocina", o envía una foto.\n- Pregúntame después: "¿dónde están las tijeras?" o "¿qué hay en el garaje?"\n- Corrige un error: "mueve las tijeras al cobertizo", o di con tus propias palabras y en cualquier idioma que quieres deshacerlo.\n- Para añadir a alguien de tu hogar, que me escriba:\nJOIN ${code}\n- Di "olvida todo" para borrar la memoria (te preguntaré antes).`,
    fr: (code) =>
      `Voici comment je fonctionne :\n- Dis-moi où se trouve quelque chose : "les ciseaux sont dans le tiroir de la cuisine", ou envoie une photo.\n- Demande-moi plus tard : "où sont les ciseaux ?" ou "qu'est-ce qu'il y a dans le garage ?"\n- Corrige une erreur : "mets les ciseaux dans la remise", ou dis simplement que tu veux annuler, avec tes propres mots et dans n'importe quelle langue.\n- Pour ajouter quelqu'un de ta maison, la personne m'écrit :\nJOIN ${code}\n- Dis "oublie tout" pour effacer la mémoire (je te demanderai d'abord).`,
  },
  tryAgain: {
    en: "Sorry, I couldn't process that just now. Please try again in a moment.",
    ar: 'عذراً، لم أستطع معالجة ذلك الآن. حاول مرة أخرى بعد قليل.',
    de: 'Entschuldige, das konnte ich gerade nicht verarbeiten. Bitte versuche es gleich noch einmal.',
    es: 'Lo siento, no pude procesar eso ahora mismo. Inténtalo de nuevo en un momento.',
    fr: "Désolé, je n'ai pas pu traiter ça pour le moment. Réessaie dans un instant.",
  },
  photoConvert: {
    en: `I saved your photo but I can't read this photo format yet. Please tell me in words what it shows and where you put it, for example: "scissors, kitchen drawer".`,
    ar: 'حفظت صورتك لكني لا أستطيع قراءة صيغتها بعد. أخبرني بالكلمات ماذا تُظهر وأين وضعته، مثلاً: "المقص، درج المطبخ".',
    de: `Ich habe dein Foto gespeichert, kann dieses Fotoformat aber noch nicht lesen. Sag mir bitte in Worten, was darauf zu sehen ist und wo du es hingelegt hast, zum Beispiel: "Schere, Küchenschublade".`,
    es: `Guardé tu foto, pero todavía no puedo leer este formato de foto. Cuéntame con palabras qué muestra y dónde lo pusiste, por ejemplo: "tijeras, cajón de la cocina".`,
    fr: `J'ai enregistré ta photo, mais je ne sais pas encore lire ce format de photo. Dis-moi avec des mots ce qu'elle montre et où tu l'as rangé, par exemple : "ciseaux, tiroir de la cuisine".`,
  },
  photoFailed: {
    en: "Sorry, I couldn't get that photo. Please send it again.",
    ar: 'عذراً، لم أستطع تحميل الصورة. أرسلها مرة أخرى.',
    de: 'Entschuldige, ich konnte das Foto nicht abrufen. Bitte schick es noch einmal.',
    es: 'Lo siento, no pude obtener esa foto. Envíala de nuevo, por favor.',
    fr: "Désolé, je n'ai pas pu récupérer cette photo. Envoie-la encore une fois.",
  },
  extraPhotos: {
    en: 'I can only look at one photo per message, so please send the others one at a time.',
    ar: 'أستطيع النظر إلى صورة واحدة فقط في كل رسالة، لذا أرسل الباقي واحدة تلو الأخرى.',
    de: 'Ich kann pro Nachricht nur ein Foto ansehen, schick die anderen bitte einzeln.',
    es: 'Solo puedo mirar una foto por mensaje, así que envía las demás de una en una.',
    fr: "Je ne peux regarder qu'une photo par message, envoie donc les autres une par une.",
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
  notFound: {
    en: "I couldn't find that item. Please say it again with the item's name.",
    ar: 'لم أجد ذلك الغرض. أعد المحاولة مع ذكر اسمه.',
    de: 'Ich habe diesen Gegenstand nicht gefunden. Sag es bitte noch einmal mit dem Namen des Gegenstands.',
    es: 'No encontré ese objeto. Dímelo otra vez con el nombre del objeto.',
    fr: "Je n'ai pas trouvé cet objet. Redis-le avec le nom de l'objet.",
  },
  done: { en: 'Done.', ar: 'تم.', de: 'Erledigt.', es: 'Hecho.', fr: "C'est fait." },
};

const call = (entry, lang, arg) => {
  const v = entry[lang] ?? entry.en;
  return typeof v === 'function' ? v(arg) : v;
};

const JOIN_RE = /^(?:join|انضمام|انضم)(?:[\s:]+(.*))?$/is;
const CODE_SHAPE = /^[\p{L}]{2,20}(?:[\s_-]?\d{1,3})?$/u; // maple-42, maple 42, maple42, even a bare word
export const HELP_RE = /^(?:help|start|activate|menu|\?|hilfe|ayuda|aide|ajuda|مساعدة|ساعدني|ابدأ|ابدا)[\s.!؟?]*$/i;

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

const reply = (value) => ({ parts: [{ type: 'text', value }], summary: value });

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
 * @returns {Promise<{parts: object[], summary: string} | null>} null for group chats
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
  if (known) return converse(msg, deps, { member: known, text, mediaParts, now });

  // 2. A contact the owner added in advance: they join that home, no new home and no JOIN code.
  const invited = claimInvite(db, senderHash, { chatId: msg.chatId, lang: detectLang(text), now });
  if (invited) return onInvited(msg, deps, { ...invited, text, mediaParts, now });

  // 3. Unknown sender. START, HELP, an empty message or JOIN get the fixed welcome (or join straight
  //    away). Anything else gets a new home and is then answered like a message from a known member.
  const started = onboard(db, { msg, senderHash, text, hasMedia: mediaParts.length > 0, now });
  if (started.reply) return started.reply;
  const answer = await converse(msg, deps, { member: started.member, text, mediaParts, now });
  return withWelcomeLine(answer, started.home.invite_code, resolveLang(text, started.member), COPY.welcomeLine);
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
  if (plain) return reply(call(COPY.invitedWelcome, lang, home.invite_code));
  const answer = await converse(msg, deps, { member, text, mediaParts, now });
  return withWelcomeLine(answer, home.invite_code, lang, COPY.invitedWelcomeLine);
}

/** The normal path for a member (known, or just created by onboard): commands first, then one brain call. */
async function converse(msg, deps, { member, text, mediaParts, now }) {
  const { db } = deps;

  if (msg.chatId && msg.chatId !== member.chat_id) {
    setMemberChat(db, member.id, msg.chatId);
    member = { ...member, chat_id: msg.chatId };
  }
  const home = getHome(db, member.home_id);
  const lang = resolveLang(text, member);

  // 2. Commands that never reach the AI.
  let pending = getPending(db, member.id, now);

  if (pending?.kind === 'confirm_forget') {
    if (isYes(text)) {
      const paths = forgetAll(db, home.id);
      await deletePhotoFiles(paths, deps.dataDir);
      return reply(call(COPY.forgotten, lang));
    }
    clearPending(db, member.id); // NO, or any other message, cancels the question
    pending = null;
    if (isNo(text)) return reply(call(COPY.forgetCancelled, lang));
  }

  const joinCode = parseJoin(text);
  if (joinCode !== null) {
    const result = joinCode ? joinHome(db, member, joinCode, { now }) : { ok: false };
    if (!result.ok) return reply(call(COPY.badCode, lang));
    return reply(call(result.already ? COPY.alreadyIn : COPY.joined, lang));
  }

  const candidates = mediaParts.filter((m) => !m?.mime || /^image\//i.test(m.mime));
  if (HELP_RE.test(text) || (!text && candidates.length === 0)) {
    return reply(call(COPY.help, lang, home.invite_code));
  }

  // 3. A photo: store it, then make it readable for the model.
  let photoId = null;
  let image;
  let unreadable = false;
  let extraPhotos = 0;
  if (candidates.length > 0) {
    extraPhotos = candidates.length - 1;
    try {
      const saved = await deps.media.saveInbound(candidates[0], { db, homeId: home.id, dataDir: deps.dataDir });
      if (saved && saved.isImage !== false && saved.photoId) {
        insertPhoto(db, { id: saved.photoId, homeId: home.id, path: saved.path, mime: saved.mime, size: saved.size, now });
        photoId = saved.photoId;
        try {
          image = await deps.media.loadForModel(photoId, { db });
        } catch (err) {
          if (err?.code !== 'NEEDS_CONVERSION') throw err;
          unreadable = true;
        }
      } else if (saved) {
        // Downloaded, but not a picture: do not keep the file on disk.
        await discardSaved(deps.media, saved);
      }
    } catch (err) {
      console.error('[agent] photo failed:', err.code || err.message);
      return reply(call(COPY.photoFailed, lang));
    }
  }

  if (!text && !photoId) return reply(call(COPY.help, lang, home.invite_code)); // an attachment we cannot use

  if (unreadable && !text) {
    // Keep the photo and wait for a description in words; the next text is saved together with it.
    setPending(db, member.id, 'need_place', { items: pending?.payload?.items ?? [], photoId, photo_unreadable: true }, now);
    return reply(call(COPY.photoConvert, lang));
  }

  // 4. One brain call.
  const input = { text, catalog: catalog(db, home.id), places: places(db, home.id), defaultLang: resolveLang('', member) };
  if (image) input.image = image;
  if (unreadable) {
    input.pending = { kind: 'need_place', payload: { items: pending?.payload?.items ?? [], photoId, photo_unreadable: true } };
  } else if (pending) {
    input.pending = { kind: pending.kind, payload: pending.payload };
  }
  const last = lastAction(db, member.id, home.id);
  if (last) input.lastAction = last;
  if (member.display_name) input.memberName = member.display_name;

  let decision;
  try {
    decision = await deps.brain.think(input);
  } catch (err) {
    console.error('[agent] brain failed:', err.message);
    return reply(call(COPY.tryAgain, lang));
  }

  // 5. Run the actions in order, all or nothing.
  const carriedPhotoId = photoId ?? (typeof pending?.payload?.photoId === 'string' ? pending.payload.photoId : null);
  let outcome;
  try {
    outcome = transaction(db, () => runActions(db, { decision, home, member, photoId: carriedPhotoId, now }));
  } catch (err) {
    console.error('[agent] actions failed:', err.message);
    return reply(call(COPY.tryAgain, lang));
  }

  // A photo that now belongs to saved items is uploaded ahead of time (not awaited, errors only warn).
  if (deps.uploadsEnabled) for (const id of outcome.storedPhotos) warmOutboundPhoto(deps, id);

  if (typeof decision?.lang === 'string' && decision.lang && decision.lang !== member.lang) {
    setMemberLang(db, member.id, decision.lang.slice(0, 12));
  }

  // 6. Build the parts: one text part first, then up to 3 photos.
  if (outcome.askForget) {
    return reply(call(COPY.forgetAsk, lang, countItems(db, home.id)));
  }
  if (outcome.applied === 0 && outcome.failure) {
    return reply(call(COPY[outcome.failure], lang));
  }

  let value = typeof decision?.reply === 'string' ? decision.reply.trim().slice(0, MAX_REPLY_CHARS) : '';
  if (!value) value = call(COPY.done, lang);
  if (extraPhotos > 0) value += `\n\n${call(COPY.extraPhotos, lang)}`;

  const parts = [{ type: 'text', value }];
  for (const photo of photosForItems(db, home.id, decision?.show_photos, MAX_PHOTOS_BACK)) {
    try {
      const part = await deps.media.toOutboundPart(photo.photoId, { db });
      if (part && part.type === 'media') parts.push(part);
    } catch (err) {
      console.warn('[agent] could not prepare a photo to send:', err.code || err.message);
    }
  }
  return { parts, summary: value };
}

/**
 * First message of an unknown sender: always a new home with this sender as owner.
 * @returns {{reply: object} | {home: object, member: object}}
 *   reply: START, HELP, an empty message or JOIN <CODE> (straight into that home) are answered here.
 *   home and member: any other first message, which the caller answers through the normal path.
 */
function onboard(db, { msg, senderHash, text, hasMedia, now }) {
  const lang = resolveLang(text, null);
  return transaction(db, () => {
    const { home, member } = createHomeFor(db, { senderHash, chatId: msg.chatId, lang, now });
    const code = parseJoin(text);
    // START, HELP, an empty message or a plain greeting (any language) get the full welcome. With a photo
    // attached the message is never "plain": it is answered, and the photo is saved or asked about.
    const plainWelcome = !hasMedia && (!text || HELP_RE.test(text) || isGreeting(text));
    if (code === null && !plainWelcome) return { home, member };

    let intro = '';
    if (code !== null) {
      const result = code ? joinHome(db, member, code, { now }) : { ok: false };
      if (result.ok) return { reply: reply(call(COPY.joined, lang)) };
      intro = `${call(COPY.welcomeBadCode, lang)}\n\n`;
    }
    return { reply: reply(intro + call(COPY.welcome, lang, home.invite_code)) };
  });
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
function runActions(db, { decision, home, member, photoId, now }) {
  const actions = Array.isArray(decision?.actions) ? decision.actions.slice(0, MAX_ACTIONS) : [];
  const undo = undoGroup();
  const ctx = { db, home: home.id, member: member.id, undo, now };
  const out = { applied: 0, failure: null, askForget: false, storedPhotos: new Set() };
  let added = false;
  let askedPlace = false;

  for (const action of actions) {
    switch (action?.type) {
      case 'add_items': {
        const result = addItems(db, {
          ...ctx,
          place: action.place,
          items: action.items,
          photoId: action.use_photo ? photoId : null,
        });
        if (result.items.length > 0) {
          out.applied++;
          added = true;
          for (const item of result.items) if (item.photo_id) out.storedPhotos.add(item.photo_id);
        } else {
          out.failure ??= 'tryAgain';
        }
        break;
      }
      case 'need_place':
        setPending(db, member.id, 'need_place', { items: Array.isArray(action.items) ? action.items : [], photoId }, now);
        askedPlace = true;
        out.applied++;
        break;
      case 'move_item':
        step(out, moveItem(db, { ...ctx, itemId: action.item_id, newPlace: action.new_place }));
        break;
      case 'rename_item':
        step(out, renameItem(db, { ...ctx, itemId: action.item_id, newName: action.new_name }));
        break;
      case 'delete_item':
        step(out, deleteItem(db, { ...ctx, itemId: action.item_id }));
        break;
      case 'undo': {
        const result = undoLast(db, { home: home.id, member: member.id, now });
        if (result.ok) out.applied++;
        else out.failure ??= 'nothingToUndo';
        break;
      }
      case 'forget_all_request':
        setPending(db, member.id, 'confirm_forget', {}, now);
        out.askForget = true;
        out.applied++;
        break;
      default:
        break; // 'none' and anything unknown
    }
  }

  if (added && !askedPlace) {
    const pending = getPending(db, member.id, now);
    if (pending?.kind === 'need_place') clearPending(db, member.id);
  }
  commitUndo(db, { home: home.id, member: member.id, group: undo, now });
  return out;
}

function step(out, result) {
  if (result) out.applied++;
  else out.failure ??= 'notFound';
}
