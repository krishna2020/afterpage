// The questions the add-a-book steps ask, shown and read aloud. English only for now.
export const PROMPTS = {
  title: 'Which book are you reading?',
  confirm: 'Is this the one?',
  position: 'Where are you in it?',
  reason: 'What made you choose this book?',
  recap: 'Tell me what has stayed with you so far.',
} as const;

export type PromptKey = keyof typeof PROMPTS;
export const isPromptKey = (v: unknown): v is PromptKey => typeof v === 'string' && Object.hasOwn(PROMPTS, v);
