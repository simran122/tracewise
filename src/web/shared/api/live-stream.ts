import { type QueryClient, type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { RunEventDto, StoredRunEvent, TextDraft } from "../../../shared/schemas/events.js";
import { type EnvelopeHandlers, dispatch } from "../lib/envelope.js";
import { InvalidationBatch } from "./invalidation-batch.js";
import { queryKeys } from "./keys.js";
import { LiveConnection, type LiveMessage, type LivePayloads } from "./live-connection.js";
import { LIVE_CHANNEL, StreamCoordinator } from "./stream-coordinator.js";

type ChangeType = RunEventDto["type"];

/** What each kind of change makes stale (lookup map), whether it came as a list change or a run's own event. */
const STALE: Readonly<Partial<Record<ChangeType, (runId: string) => readonly QueryKey[]>>> = {
  approvalRequested: () => [queryKeys.approvals()],
  approvalResolved: (runId) => [queryKeys.approvals(), queryKeys.run(runId)],
  jiraActionFinished: () => [queryKeys.approvals()],
  status: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
  rcaReady: (runId) => [queryKeys.runs(), queryKeys.run(runId), queryKeys.memory()],
  runFailed: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
  investigationStarted: (runId) => [queryKeys.run(runId)],
  investigationCompleted: (runId) => [queryKeys.run(runId)],
  investigationFailed: (runId) => [queryKeys.run(runId)],
  fixStarted: (runId) => [queryKeys.run(runId)],
  fixFinished: (runId) => [queryKeys.run(runId)],
  titled: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
};

const staleFor = (runId: string, type: string): readonly QueryKey[] =>
  STALE[type as ChangeType]?.(runId) ?? [];

/**
 * Observer: the single writer of live messages into one tab's query cache. Lists refresh the moment something
 * changes, with no polling; a run's events are appended once each, in order, whatever replays arrive.
 */
export class LiveCache {
  private readonly stale: InvalidationBatch;

  constructor(private readonly client: QueryClient) {
    this.stale = new InvalidationBatch(client);
  }

  apply(message: LiveMessage): void {
    dispatch(this.handlers, message);
  }

  /** The last event this tab has of a run: a (re)connect resumes after it. */
  lastSeq(runId: string): number {
    return this.events(runId).at(-1)?.seq ?? 0;
  }

  dispose(): void {
    this.stale.dispose();
  }

  private readonly handlers: EnvelopeHandlers<LivePayloads> = {
    // After a gap (laptop woke, server restarted, another tab's connection taken over) refresh once, so nothing
    // missed stays stale. The first connect skips it: the page fetched those lists a moment ago.
    ready: ({ resumed }) => {
      if (resumed)
        this.stale.add([queryKeys.runs(), queryKeys.approvals(), queryKeys.claude, queryKeys.jiraConnection]);
    },
    change: ({ runId, type }) => {
      this.stale.add(staleFor(runId, type));
    },
    "run-event": ({ seq, event }) => {
      const current = this.events(event.runId);
      if (seq <= (current.at(-1)?.seq ?? 0)) return;
      this.client.setQueryData<StoredRunEvent[]>(queryKeys.runEvents(event.runId), [
        ...current,
        { seq, event },
      ]);
      this.stale.add(staleFor(event.runId, event.type));
    },
    // Text still being written, one per lane; an empty text means it's finished (the stored message follows).
    draft: (draft) => {
      const key = `${draft.phase}/${draft.repoId ?? ""}`;
      this.client.setQueryData<Readonly<Record<string, TextDraft>>>(
        queryKeys.runDrafts(draft.runId),
        (current = {}) =>
          draft.text === ""
            ? Object.fromEntries(Object.entries(current).filter(([lane]) => lane !== key))
            : { ...current, [key]: draft },
      );
    },
    // Claude Code signed in or out: the new status arrives whole, no refetch needed.
    claude: (status) => {
      this.client.setQueryData(queryKeys.claude, status);
    },
    // Jira connected (consent finished in another tab), failed, or disconnected: the status arrives whole.
    jira: (status) => {
      this.client.setQueryData(queryKeys.jiraConnection, status);
    },
  };

  private events(runId: string): StoredRunEvent[] {
    return this.client.getQueryData<StoredRunEvent[]>(queryKeys.runEvents(runId)) ?? [];
  }
}

interface Tab {
  readonly coordinator: StreamCoordinator;
  readonly cache: LiveCache;
  users: number;
}

/** Web Locks and BroadcastChannel (Chrome 69+, Safari 15.4+); without them the tab keeps its own connection. */
const sharing = (): ConstructorParameters<typeof StreamCoordinator>[0]["shared"] =>
  "locks" in navigator && "BroadcastChannel" in globalThis
    ? { locks: navigator.locks, channel: new BroadcastChannel(LIVE_CHANNEL) }
    : null;

const tabs = new Map<QueryClient, Tab>();

/** This tab's live stream: opened by its first user, closed after its last. */
const acquire = (client: QueryClient): { readonly tab: Tab; readonly release: () => void } => {
  let tab = tabs.get(client);
  if (!tab) {
    const cache = new LiveCache(client);
    const coordinator = new StreamCoordinator({
      tabId: crypto.randomUUID(),
      shared: sharing(),
      connect: (deliver, takeover) => new LiveConnection(deliver, takeover),
      after: (runId) => cache.lastSeq(runId),
      receive: (message) => {
        cache.apply(message);
      },
    });
    tab = { coordinator, cache, users: 0 };
    tabs.set(client, tab);
  }
  const held = tab;
  held.users += 1;
  return {
    tab: held,
    release: () => {
      held.users -= 1;
      if (held.users > 0) return;
      held.coordinator.close();
      held.cache.dispose();
      tabs.delete(client);
    },
  };
};

/** Mounted once in the signed-in shell: app-wide changes, live. */
export const useLiveStream = (): void => {
  const client = useQueryClient();
  useEffect(() => acquire(client).release, [client]);
};

const useWatchedRun = (runId: string): void => {
  const client = useQueryClient();
  useEffect(() => {
    const { tab, release } = acquire(client);
    const unwatch = tab.coordinator.watch(runId);
    return () => {
      unwatch();
      release();
    };
  }, [client, runId]);
};

/** Live, replayed events of one run. */
export const useRunEvents = (runId: string): readonly StoredRunEvent[] => {
  const client = useQueryClient();
  useWatchedRun(runId);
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
  useWatchedRun(runId);
  const { data } = useQuery<Readonly<Record<string, TextDraft>>>({
    queryKey: queryKeys.runDrafts(runId),
    queryFn: () =>
      client.getQueryData<Readonly<Record<string, TextDraft>>>(queryKeys.runDrafts(runId)) ?? NO_DRAFTS,
    staleTime: Infinity,
  });
  return Object.values(data ?? NO_DRAFTS);
};
