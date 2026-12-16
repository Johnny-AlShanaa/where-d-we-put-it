// The app's fixed texts exist in five languages (src/agent.js, COPY). The model answers in any language, and these two
// or three lines are added to its answer: a home that writes in Chinese got a Chinese answer with an English question
// under it. So these lines exist in more languages. JOIN stays the command word everywhere.

export const MORE_LANGUAGES = {
  nameAsk: {
    it: 'A proposito, come posso chiamarti? Rispondi solo con il tuo nome, oppure ignora questa domanda.',
    pt: 'A propósito, como devo te chamar? Responda só com o seu nome, ou ignore esta pergunta.',
    nl: 'Trouwens, hoe mag ik je noemen? Antwoord gewoon met je naam, of negeer dit.',
    sv: 'Förresten, vad ska jag kalla dig? Svara bara med ditt namn, eller strunta i frågan.',
    tr: 'Bu arada, sana nasıl hitap edeyim? Sadece adını yaz ya da bu soruyu görmezden gel.',
    pl: 'A tak przy okazji, jak mam się do Ciebie zwracać? Odpisz samym imieniem albo zignoruj to pytanie.',
    ru: 'Кстати, как мне к тебе обращаться? Просто напиши своё имя или не отвечай на этот вопрос.',
    uk: "До речі, як мені до тебе звертатися? Просто напиши своє ім'я або не відповідай на це запитання.",
    zh: '对了，我该怎么称呼你？直接回复你的名字就行，不想说也可以忽略。',
    ja: 'ところで、何とお呼びすればいいですか？お名前だけ返信してください。無視しても大丈夫です。',
    ko: '그런데 뭐라고 불러 드릴까요? 이름만 답장해 주세요. 그냥 넘어가셔도 됩니다.',
    hi: 'वैसे, मैं आपको किस नाम से बुलाऊँ? बस अपना नाम भेज दें, या इसे अनदेखा कर दें।',
  },
  welcomeLine: {
    it: (code) => `Ecco fatto! Ho creato la memoria condivisa di casa tua. Gli altri di casa possono unirsi scrivendomi: JOIN ${code}`,
    pt: (code) => `Pronto! Criei a memória compartilhada da sua casa. As outras pessoas da casa podem entrar me escrevendo: JOIN ${code}`,
    nl: (code) => `Welkom! Ik heb het gedeelde geheugen van je huis aangemaakt. Huisgenoten kunnen meedoen door mij dit te sturen: JOIN ${code}`,
    sv: (code) => `Välkommen! Jag har skapat ert gemensamma hemminne. Andra i hemmet kan gå med genom att skriva till mig: JOIN ${code}`,
    tr: (code) => `Hoş geldin! Evinin ortak hafızasını oluşturdum. Evdeki diğer kişiler bana şunu yazarak katılabilir: JOIN ${code}`,
    pl: (code) => `Witaj! Wspólna pamięć Twojego domu jest gotowa. Inni domownicy mogą dołączyć, pisząc do mnie: JOIN ${code}`,
    ru: (code) => `Добро пожаловать! Общая память вашего дома готова. Остальные домашние могут присоединиться, написав мне: JOIN ${code}`,
    uk: (code) => `Вітаю! Спільна пам'ять вашого дому готова. Інші домашні можуть приєднатися, написавши мені: JOIN ${code}`,
    zh: (code) => `欢迎！我已经为你家建好了共享记忆。家里其他人给我发这条消息就能加入：JOIN ${code}`,
    ja: (code) => `ようこそ！ご自宅の共有メモリーを作りました。ご家族は、次のメッセージを送ると参加できます：JOIN ${code}`,
    ko: (code) => `환영합니다! 우리 집 공유 기억을 만들었어요. 다른 가족은 저에게 이렇게 보내면 참여할 수 있어요: JOIN ${code}`,
    hi: (code) => `स्वागत है! आपके घर की साझा याददाश्त तैयार है। घर के बाकी लोग मुझे यह भेजकर जुड़ सकते हैं: JOIN ${code}`,
  },
};
