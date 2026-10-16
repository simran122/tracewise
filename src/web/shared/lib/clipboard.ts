/**
 * Copies text that is still being fetched. ClipboardItem takes a promise, so the copy stays tied to the click
 * (Safari requires that); browsers without it fall back to writeText after the fetch.
 */
export const copyFetchedText = async (load: () => Promise<string>): Promise<void> => {
  if (typeof ClipboardItem !== "undefined" && "write" in navigator.clipboard) {
    const blob = load().then((text) => new Blob([text], { type: "text/plain" }));
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    return;
  }
  await navigator.clipboard.writeText(await load());
};
