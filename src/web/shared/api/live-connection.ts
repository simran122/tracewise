import { z } from "zod";
import {
  type ListChange,
  type StoredRunEvent,
  type TextDraft,
  listChangeSchema,
  liveStreamReadySchema,
  storedRunEventSchema,
  textDraftSchema,
} from "../../../shared/schemas/events.js";
import { type ClaudeStatus, claudeStatusSchema } from "../../../shared/schemas/claude.js";
import { type JiraConnection, jiraConnectionSchema } from "../../../shared/schemas/jira.js";
import type { Envelope } from "../lib/envelope.js";
import { requestVoid } from "./http.js";

/** What the live stream delivers to every tab, by kind (the SSE event names). */
export interface LivePayloads {
  /** Connected. `resumed`: after a gap (reconnect, or a new leader tab), so lists refresh once. */
  readonly ready: { readonly resumed: boolean };
  readonly change: ListChange;
  readonly "run-event": StoredRunEvent;
  readonly draft: TextDraft;
  readonly claude: ClaudeStatus;
  readonly jira: JiraConnection;
}

export type LiveKind = keyof LivePayloads;

export type LiveMessage<K extends LiveKind = LiveKind> = Envelope<LivePayloads, K>;

/** The run a message belongs to, for messages that belong to one run's conversation. */
export const runOf = (message: LiveMessage): string | null =>
  message.kind === "run-event"
    ? message.data.event.runId
    : message.kind === "draft"
      ? message.data.runId
      : null;

/** What a browser tab needs from the connection (the leader tab holds the only one). */
export interface LiveLink {
  /** Carry this run from after `after`; a lower `after` than what it has replays the gap. */
  watch(runId: string, after: number): void;
  unwatch(runId: string): void;
  close(): void;
}

const LIVE: { readonly [K in LiveKind]: z.ZodType<LivePayloads[K]> } = {
  ready: z.strictObject({ resumed: z.boolean() }),
  change: listChangeSchema,
  "run-event": storedRunEventSchema,
  draft: textDraftSchema,
  claude: claudeStatusSchema,
  jira: jiraConnectionSchema,
};

/** The kinds the server sends as they are (its `ready` names the stream; the connection turns it into ours). */
const WIRE_KINDS = ["change", "run-event", "draft", "claude", "jira"] as const satisfies readonly LiveKind[];

const parseAs = <K extends LiveKind>(kind: K, data: unknown): LiveMessage<K> | null => {
  const parsed = LIVE[kind].safeParse(data);
  return parsed.success ? { kind, data: parsed.data } : null;
};

const isLiveKind = (kind: string): kind is LiveKind => Object.hasOwn(LIVE, kind);

/**
 * Validates a live message from outside this tab's code: an SSE frame, or another tab (which may run an older
 * build after a restart). Null when it isn't one.
 */
export const parseLive = (kind: string, data: unknown): LiveMessage | null =>
  isLiveKind(kind) ? parseAs<LiveKind>(kind, data) : null;

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * The browser's one live connection (`GET /api/stream`): app-wide changes plus the runs being watched, added and
 * removed without reconnecting. EventSource reconnects by itself after network errors; when it gives up (the
 * server answered with an error), this reconnects with backoff. After every (re)connect each watched run is
 * added again from the last event seen, so nothing is missed or repeated.
 */
export class LiveConnection implements LiveLink {
  private source: EventSource | null = null;
  private streamId: string | null = null;
  /** Watched runs → the last sequence number delivered. */
  private readonly runs = new Map<string, number>();
  private connectedBefore = false;
  private retryMs = FIRST_RETRY_MS;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private calls: Promise<void> = Promise.resolve();

  constructor(
    private readonly deliver: (message: LiveMessage) => void,
    /** Took over from another tab's connection: the first `ready` is already after a gap. */
    private readonly takeover: boolean,
  ) {
    this.connect();
  }

  watch(runId: string, after: number): void {
    const current = this.runs.get(runId);
    if (current !== undefined && current <= after) return;
    this.runs.set(runId, after);
    this.add(runId, after);
  }

  unwatch(runId: string): void {
    if (!this.runs.delete(runId) || this.streamId === null) return;
    this.call("DELETE", this.runPath(this.streamId, runId));
  }

  close(): void {
    this.closed = true;
    if (this.retry !== null) clearTimeout(this.retry);
    this.source?.close();
    this.source = null;
  }

  private connect(): void {
    const source = new EventSource("/api/stream");
    this.source = source;
    source.addEventListener("ready", this.onReady);
    for (const kind of WIRE_KINDS) source.addEventListener(kind, this.onWire);
    source.addEventListener("error", () => {
      if (source.readyState !== EventSource.CLOSED || this.closed) return;
      this.streamId = null;
      this.retry = setTimeout(() => {
        this.retry = null;
        this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    });
  }

  private readonly onReady = (message: MessageEvent<string>): void => {
    const parsed = liveStreamReadySchema.safeParse(JSON.parse(message.data));
    if (!parsed.success) return;
    this.streamId = parsed.data.streamId;
    this.retryMs = FIRST_RETRY_MS;
    this.deliver({ kind: "ready", data: { resumed: this.connectedBefore || this.takeover } });
    this.connectedBefore = true;
    for (const [runId, after] of this.runs) this.add(runId, after);
  };

  private readonly onWire = (message: MessageEvent<string>): void => {
    const live = parseLive(message.type, JSON.parse(message.data));
    if (!live) {
      console.error("Ignored a malformed live message", { kind: message.type });
      return;
    }
    if (live.kind === "run-event") {
      const runId = live.data.event.runId;
      const last = this.runs.get(runId);
      if (last === undefined) return;
      this.runs.set(runId, Math.max(last, live.data.seq));
    }
    this.deliver(live);
  };

  private add(runId: string, after: number): void {
    if (this.streamId !== null) this.call("PUT", this.runPath(this.streamId, runId), { after });
  }

  private runPath(streamId: string, runId: string): string {
    return `/api/stream/${encodeURIComponent(streamId)}/runs/${encodeURIComponent(runId)}`;
  }

  /**
   * One at a time, in order: an add and a remove sent together could otherwise land the other way round.
   * A failure means the stream is gone (server restarting): the next `ready` adds every run again.
   */
  private call(method: "PUT" | "DELETE", path: string, body?: unknown): void {
    this.calls = this.calls.then(() => requestVoid(path, { method, body })).catch(() => undefined);
  }
}
