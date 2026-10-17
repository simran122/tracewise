import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** Long enough to catch a burst of events, short enough to feel live. */
const BATCH_MS = 150;

/**
 * Collects stale query keys for a moment, then refreshes each once. The server pushes every change over SSE;
 * a burst (Auto mode asks and approves in the same millisecond, agents run tools in parallel) would otherwise
 * refetch the same list once per event, each request cancelling the one before it.
 */
export class InvalidationBatch {
  private readonly pending = new Map<string, QueryKey>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly client: QueryClient) {}

  add(keys: readonly QueryKey[]): void {
    for (const key of keys) this.pending.set(JSON.stringify(key), key);
    if (this.pending.size > 0) this.timer ??= setTimeout(this.flush, BATCH_MS);
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  private readonly flush = (): void => {
    this.timer = null;
    const keys = [...this.pending.values()];
    this.pending.clear();
    for (const queryKey of keys) void this.client.invalidateQueries({ queryKey });
  };
}
