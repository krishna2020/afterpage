// Languages a reader can choose for takeaways, stories, quizzes and narration.
export const LANGUAGES = {
  'en-IN': { name: 'English', speaker: 'simran_en_narration', script: /\p{Script=Latin}/u },
  'hi-IN': { name: 'Hindi', speaker: 'simran_hi_narration', script: /\p{Script=Devanagari}/u },
  'te-IN': { name: 'Telugu', speaker: 'kavitha_te_narration', script: /\p{Script=Telugu}/u },
} as const;

export type Language = keyof typeof LANGUAGES;
export const isLanguage = (v: unknown): v is Language => typeof v === 'string' && Object.hasOwn(LANGUAGES, v);

export const writeIn = (l: Language) =>
  l === 'en-IN' ? '' : ` in ${LANGUAGES[l].name}, using its own script and everyday words`;

// False for placeholder text such as "..." and for text in the wrong script.
export const isWritten = (text: string, l: Language) => LANGUAGES[l].script.test(text);
