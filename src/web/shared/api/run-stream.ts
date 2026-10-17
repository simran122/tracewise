import { type QueryClient, type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { type RunEventDto, type StoredRunEvent, runEventDtoSchema } from "../../../shared/schemas/events.js";
import { queryKeys } from "./keys.js";

type EventType = RunEventDto["type"];

/** Which cached queries an event makes stale (lookup map, no switch). */
const INVALIDATES: Readonly<Partial<Record<EventType, (runId: string) => readonly QueryKey[]>>> = {
  status: (runId) => [queryKeys.run(runId), queryKeys.runs()],
  investigationStarted: (runId) => [queryKeys.run(runId)],
  investigationCompleted: (runId) => [queryKeys.run(runId)],
  investigationFailed: (runId) => [queryKeys.run(runId)],
  fixStarted: (runId) => [queryKeys.run(runId)],
  fixFinished: (runId) => [queryKeys.run(runId)],
  rcaReady: (runId) => [queryKeys.run(runId), queryKeys.runs()],
  runFailed: (runId) => [queryKeys.run(runId), queryKeys.runs()],
  approvalRequested: () => [queryKeys.approvals()],
  approvalResolved: () => [queryKeys.approvals()],
};

/**
 * Observer: the single writer of run events into the query cache. The browser's EventSource reconnects by itself
 * and sends Last-Event-ID, so the server resumes after the last event we saw.
 */
export class RunStreamObserver {
  private readonly source: EventSource;

  constructor(
    private readonly client: QueryClient,
    private readonly runId: string,
  ) {
    const after = this.events().at(-1)?.seq ?? 0;
    this.source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events?after=${after}`);
    this.source.addEventListener("run-event", this.onEvent);
  }

  close(): void {
    this.source.removeEventListener("run-event", this.onEvent);
    this.source.close();
  }

  /** Wire format: `id:` carries the sequence number, `data:` the event. */
  private readonly onEvent = (message: MessageEvent<string>): void => {
    const seq = Number(message.lastEventId);
    const parsed = runEventDtoSchema.safeParse(JSON.parse(message.data));
    if (!Number.isInteger(seq) || !parsed.success) {
      console.error("Ignored a malformed run event", { runId: this.runId, id: message.lastEventId });
      return;
    }
    const current = this.events();
    if (seq <= (current.at(-1)?.seq ?? 0)) return;
    this.client.setQueryData<StoredRunEvent[]>(queryKeys.runEvents(this.runId), [
      ...current,
      { seq, event: parsed.data },
    ]);
    for (const key of INVALIDATES[parsed.data.type]?.(this.runId) ?? []) {
      void this.client.invalidateQueries({ queryKey: key });
    }
  };

  private events(): StoredRunEvent[] {
    return this.client.getQueryData<StoredRunEvent[]>(queryKeys.runEvents(this.runId)) ?? [];
  }
}

/** One stream per run, shared by every component that shows that run's events. */
const streams = new Map<string, { readonly observer: RunStreamObserver; users: number }>();

const acquire = (client: QueryClient, runId: string): (() => void) => {
  const existing = streams.get(runId);
  const entry = existing ?? { observer: new RunStreamObserver(client, runId), users: 0 };
  entry.users += 1;
  streams.set(runId, entry);
  return () => {
    entry.users -= 1;
    if (entry.users > 0) return;
    entry.observer.close();
    streams.delete(runId);
  };
};

/** Live, replayed events of one run. */
export const useRunEvents = (runId: string): readonly StoredRunEvent[] => {
  const client = useQueryClient();
  useEffect(() => acquire(client, runId), [client, runId]);
  const { data } = useQuery<StoredRunEvent[]>({
    queryKey: queryKeys.runEvents(runId),
    queryFn: () => client.getQueryData<StoredRunEvent[]>(queryKeys.runEvents(runId)) ?? [],
    staleTime: Infinity,
    gcTime: 5 * 60_000,
  });
  return data ?? [];
};
