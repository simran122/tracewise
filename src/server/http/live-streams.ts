import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { RunEventDto, StoredRunEvent, TextDraft } from "../../shared/schemas/events.js";
import type { ClaudeStatus } from "../../shared/schemas/claude.js";
import type { JiraConnection } from "../../shared/schemas/jira.js";
import { NotFoundError } from "../core/errors.js";
import type { StoredEventListener } from "../persistence/stores.js";
import { type EventStream, openEventStream } from "./sse.js";

/** Where a live stream's events come from (the facade, live drafts, Claude's sign-in). */
export interface LiveStreamSources {
  eventsSince(runId: string, afterSeq: number): StoredRunEvent[];
  subscribeEvents(listener: StoredEventListener): () => void;
  subscribeDrafts(listener: (draft: TextDraft) => void): () => void;
  subscribeClaude(listener: (status: ClaudeStatus) => void): () => void;
  subscribeJiraConnection(listener: (status: JiraConnection) => void): () => void;
}

/** Event types that change what the run lists, overview and approvals inbox show. */
const LIST_CHANGES: ReadonlySet<RunEventDto["type"]> = new Set([
  "status",
  "rcaReady",
  "runFailed",
  "approvalRequested",
  "approvalResolved",
  "jiraActionFinished",
  "investigationStarted",
  "investigationCompleted",
  "investigationFailed",
  "fixStarted",
  "fixFinished",
  "titled",
]);

interface OpenStream {
  /** The session that opened it: only that session may change what it carries. */
  readonly owner: string | null;
  /** Runs it carries → the last sequence number sent for each. */
  readonly runs: Map<string, number>;
  readonly stream: EventStream;
}

/**
 * One live SSE stream per browser (its tabs share it), so tabs never use up the browser's six connections per
 * host. Every stream carries app-wide changes; runs are added and removed while it stays open. Run event
 * sequence numbers are per run, so resume is per run too: the browser sends each run's last seen `after` when it
 * adds the run (again after a reconnect), and the stored events after it are replayed first.
 */
export class LiveStreams {
  private readonly streams = new Map<string, OpenStream>();

  constructor(
    private readonly sources: LiveStreamSources,
    private readonly heartbeatMs = 15_000,
  ) {}

  open(request: FastifyRequest, reply: FastifyReply, owner: string | null): void {
    const streamId = randomUUID();
    let stop = (): void => undefined;
    const stream = openEventStream(request, reply, this.heartbeatMs, () => {
      stop();
      this.streams.delete(streamId);
    });
    const open: OpenStream = { owner, runs: new Map(), stream };
    this.streams.set(streamId, open);
    stream.send("ready", { streamId });
    const stops = [
      this.sources.subscribeEvents((stored) => {
        if (LIST_CHANGES.has(stored.event.type))
          stream.send("change", { runId: stored.event.runId, type: stored.event.type });
        this.sendRunEvent(open, stored);
      }),
      // No sequence number: a draft is never replayed, the finished message is.
      this.sources.subscribeDrafts((draft) => {
        if (open.runs.has(draft.runId)) stream.send("draft", draft);
      }),
      this.sources.subscribeClaude((status) => {
        stream.send("claude", status);
      }),
      this.sources.subscribeJiraConnection((status) => {
        stream.send("jira", status);
      }),
    ];
    stop = () => {
      for (const unsubscribe of stops) unsubscribe();
    };
  }

  /** Adds a run (or rewinds it, for a tab that has less of it): replays what's stored after `after`, then live. */
  watch(streamId: string, owner: string | null, runId: string, after: number): void {
    const open = this.find(streamId, owner);
    const backlog = this.sources.eventsSince(runId, after);
    open.runs.set(runId, after);
    for (const stored of backlog) this.sendRunEvent(open, stored);
  }

  unwatch(streamId: string, owner: string | null, runId: string): void {
    this.find(streamId, owner).runs.delete(runId);
  }

  private find(streamId: string, owner: string | null): OpenStream {
    const open = this.streams.get(streamId);
    if (open?.owner !== owner) throw new NotFoundError(`No live stream ${streamId}`);
    return open;
  }

  private sendRunEvent(open: OpenStream, stored: StoredRunEvent): void {
    const last = open.runs.get(stored.event.runId);
    if (last === undefined || stored.seq <= last) return;
    open.runs.set(stored.event.runId, stored.seq);
    open.stream.send("run-event", { seq: stored.seq, event: stored.event });
  }
}
