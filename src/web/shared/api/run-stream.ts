import { type QueryClient, type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  type RunEventDto,
  type StoredRunEvent,
  type TextDraft,
  runEventDtoSchema,
  textDraftSchema,
} from "../../../shared/schemas/events.js";
import { InvalidationBatch } from "./invalidation-batch.js";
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
  private readonly stale: InvalidationBatch;

  constructor(
    private readonly client: QueryClient,
    private readonly runId: string,
  ) {
    this.stale = new InvalidationBatch(client);
    const after = this.events().at(-1)?.seq ?? 0;
    this.source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events?after=${after}`);
    this.source.addEventListener("run-event", this.onEvent);
    this.source.addEventListener("draft", this.onDraft);
  }

  close(): void {
    this.source.removeEventListener("run-event", this.onEvent);
    this.source.removeEventListener("draft", this.onDraft);
    this.source.close();
    this.stale.dispose();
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
    this.stale.add(INVALIDATES[parsed.data.type]?.(this.runId) ?? []);
  };

  /** Text still being written, one per lane; an empty text means it's finished (the stored message follows). */
  private readonly onDraft = (message: MessageEvent<string>): void => {
    const parsed = textDraftSchema.safeParse(JSON.parse(message.data));
    if (!parsed.success) return;
    const draft = parsed.data;
    const key = `${draft.phase}/${draft.repoId ?? ""}`;
    this.client.setQueryData<Readonly<Record<string, TextDraft>>>(
      queryKeys.runDrafts(this.runId),
      (current = {}) =>
        draft.text === ""
          ? Object.fromEntries(Object.entries(current).filter(([lane]) => lane !== key))
          : { ...current, [key]: draft },
    );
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

const NO_DRAFTS: Readonly<Record<string, TextDraft>> = {};

/** Text the run's agents are writing right now (live; empty when nobody is mid-message). */
export const useRunDrafts = (runId: string): readonly TextDraft[] => {
  const client = useQueryClient();
  useEffect(() => acquire(client, runId), [client, runId]);
  const { data } = useQuery<Readonly<Record<string, TextDraft>>>({
    queryKey: queryKeys.runDrafts(runId),
    queryFn: () =>
      client.getQueryData<Readonly<Record<string, TextDraft>>>(queryKeys.runDrafts(runId)) ?? NO_DRAFTS,
    staleTime: Infinity,
  });
  return Object.values(data ?? NO_DRAFTS);
};
