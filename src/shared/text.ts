/** For comparing sentences written by different agents: case and spacing don't make them different. */
export const normaliseText = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** "06:30 UTC" from an ISO instant: how prompts give times (agents read UTC; the UI shows your zone). */
export const utcClock = (iso: string): string => `${iso.slice(11, 16)} UTC`;
