/** For comparing sentences written by different agents: case and spacing don't make them different. */
export const normaliseText = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();
