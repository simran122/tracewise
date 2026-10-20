/** For comparing sentences written by different agents: case and spacing don't make them different. */
export const normaliseText = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Words of a question, order and punctuation aside: "Is the VPN on?" and "is the vpn on" are one question. */
const questionWords = (question: string): Set<string> =>
  new Set(normaliseText(question).match(/[\p{L}\p{N}_]{2,}/gu) ?? []);

/** Share of the shorter question's words the other one also has, from which two questions ask the same thing. */
const SAME_QUESTION = 0.8;

/**
 * Two questions ask the same thing when nearly all the shorter one's words are in the other (run 97dbc07c asked
 * "Was SSH … closed on purpose" three times in three wordings).
 */
export const sameQuestion = (a: string, b: string): boolean => {
  const wordsA = questionWords(a);
  const wordsB = questionWords(b);
  const fewer = Math.min(wordsA.size, wordsB.size);
  if (fewer === 0) return false;
  const shared = [...wordsA].filter((word) => wordsB.has(word)).length;
  return shared / fewer >= SAME_QUESTION;
};

/** Questions with near-duplicates merged, in first-seen order; of two, the fuller wording (more words) is kept. */
export const uniqueQuestions = (questions: readonly string[]): string[] => {
  const kept: string[] = [];
  for (const question of questions) {
    const index = kept.findIndex((existing) => sameQuestion(existing, question));
    if (index === -1) kept.push(question);
    else if (questionWords(question).size > questionWords(kept[index] ?? "").size) kept[index] = question;
  }
  return kept;
};

/** "06:30 UTC" from an ISO instant: how prompts give times (agents read UTC; the UI shows your zone). */
export const utcClock = (iso: string): string => `${iso.slice(11, 16)} UTC`;
