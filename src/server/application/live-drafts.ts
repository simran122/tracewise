import type { TextDraft } from "../../shared/schemas/events.js";

export type DraftListener = (draft: TextDraft) => void;

/** At most this often per lane: smooth enough to read, light on the browser. */
const FLUSH_MS = 80;

const laneKey = (draft: TextDraft): string => `${draft.runId}\u0000${draft.phase}\u0000${draft.repoId ?? ""}`;

/**
 * Observer for messages still being written (partial messages): only the latest text per lane is kept and sent at
 * most every {@link FLUSH_MS}. Nothing is stored; the finished message is a normal stored `agentText` event.
 */
export class LiveDrafts {
  private readonly listeners = new Set<DraftListener>();
  private readonly pending = new Map<string, TextDraft>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  publish(draft: TextDraft): void {
    this.pending.set(laneKey(draft), draft);
    // A cleared draft goes out at once, so it never outlives the stored message that replaced it.
    if (draft.text === "") this.flush();
    else this.timer ??= setTimeout(this.flush, FLUSH_MS);
  }

  subscribe(listener: DraftListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private readonly flush = (): void => {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const drafts = [...this.pending.values()];
    this.pending.clear();
    for (const draft of drafts) for (const listener of this.listeners) listener(draft);
  };
}
