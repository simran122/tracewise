import { z } from "zod";
import { type EnvelopeHandlers, dispatch } from "../lib/envelope.js";
import { type LiveLink, type LiveMessage, parseLive, runOf } from "./live-connection.js";

/** The BroadcastChannel tabs share the live stream over. */
export const LIVE_CHANNEL = "tracewise-live";
const LEADER_LOCK = "tracewise-live-leader";
const tabLock = (tabId: string): string => `tracewise-live-tab:${tabId}`;

/** What tabs tell each other over the channel. Parsed on receipt: another tab may run an older build. */
const tabMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("watch"),
    data: z.strictObject({ tabId: z.string(), runId: z.string(), after: z.number().int().min(0) }),
  }),
  z.strictObject({
    kind: z.literal("unwatch"),
    data: z.strictObject({ tabId: z.string(), runId: z.string() }),
  }),
  /** A tab became the leader: everyone says again which runs they show. */
  z.strictObject({ kind: z.literal("leader"), data: z.strictObject({}) }),
  /** A message from the leader's connection, for every tab (validated by kind on receipt). */
  z.strictObject({ kind: z.literal("live"), data: z.strictObject({ kind: z.string(), data: z.unknown() }) }),
]);

type TabMessage = z.infer<typeof tabMessageSchema>;

type TabPayloads = { readonly [K in TabMessage["kind"]]: Extract<TabMessage, { kind: K }>["data"] };

/** Closing the coordinator aborts its lock requests; anything else is a bug worth seeing. */
const unlessAborted = (error: unknown): void => {
  if (!(error instanceof DOMException && error.name === "AbortError")) console.error("Live stream lock failed", error);
};

/** The part of the Web Locks API used here (`navigator.locks`; a fake in tests). */
export interface TabLocks {
  request(name: string, options: LockOptions, callback: (lock: Lock | null) => Promise<void>): Promise<void>;
}

export interface CoordinatorOptions {
  readonly tabId: string;
  /** Null where Web Locks or BroadcastChannel are missing: the tab then keeps its own single connection. */
  readonly shared: { readonly locks: TabLocks; readonly channel: BroadcastChannel } | null;
  /** Opens the connection; called only in the leader tab. */
  readonly connect: (deliver: (message: LiveMessage) => void, takeover: boolean) => LiveLink;
  /** The last event this tab has of a run (its cache), so a new connection resumes after it. */
  readonly after: (runId: string) => number;
  /** Every live message for this tab: app-wide ones, and run ones for the runs it watches. */
  readonly receive: (message: LiveMessage) => void;
}

/**
 * Mediator for the browser's live stream: one connection for all tabs, so tabs never use up the browser's six
 * connections per host (HTTP/1.1). Tabs elect a leader with a Web Lock; the leader holds the connection and
 * relays every message to the others over a BroadcastChannel; the others tell it which runs they show.
 * The browser releases a closed or crashed tab's locks, so the next tab in line takes over at once, and the
 * leader drops what a closed tab watched when that tab's own lock frees up.
 */
export class StreamCoordinator {
  private readonly abort = new AbortController();
  /** Runs this tab shows → how many of its components show them. */
  private readonly watched = new Map<string, number>();
  /** Set while this tab leads. */
  private link: LiveLink | null = null;
  /** Leader only: run → the tabs that show it. */
  private readonly watchers = new Map<string, Set<string>>();
  private readonly knownTabs = new Set<string>();
  /** Holding its own tab lock: from then on the leader can tell when this tab closes. */
  private announced = false;

  constructor(private readonly options: CoordinatorOptions) {
    const shared = options.shared;
    if (!shared) {
      this.lead(false);
      return;
    }
    shared.channel.addEventListener("message", this.onChannel);
    this.hold(shared.locks, tabLock(options.tabId), {}, () => {
      this.announced = true;
      this.announceAll();
    });
    // Free → first tab, nothing missed. Taken → wait in line; getting it later means taking over after a gap.
    // No signal here: the Web Locks API refuses `signal` with `ifAvailable` (NotSupportedError).
    shared.locks
      .request(LEADER_LOCK, { ifAvailable: true }, async (lock) => {
        if (lock) await this.leadUntilClosed(false);
        else
          this.hold(shared.locks, LEADER_LOCK, {}, () => {
            this.lead(true);
          });
      })
      .catch(unlessAborted);
  }

  /** Shows a run in this tab; the returned function stops showing it. */
  watch(runId: string): () => void {
    const users = this.watched.get(runId) ?? 0;
    this.watched.set(runId, users + 1);
    if (users === 0) this.announce(runId);
    return () => {
      const left = (this.watched.get(runId) ?? 1) - 1;
      if (left > 0) {
        this.watched.set(runId, left);
        return;
      }
      this.watched.delete(runId);
      if (this.link) this.leaderUnwatch(this.options.tabId, runId);
      else this.post({ kind: "unwatch", data: { tabId: this.options.tabId, runId } });
    };
  }

  close(): void {
    this.abort.abort();
    this.link?.close();
    this.link = null;
    this.options.shared?.channel.removeEventListener("message", this.onChannel);
    this.options.shared?.channel.close();
  }

  /** Requests a lock and keeps it until this tab closes the coordinator (or the tab goes away). */
  private hold(locks: TabLocks, name: string, options: LockOptions, granted: () => void): void {
    locks
      .request(name, { ...options, signal: this.abort.signal }, async () => {
        granted();
        await this.untilClosed();
      })
      .catch(unlessAborted);
  }

  private async leadUntilClosed(takeover: boolean): Promise<void> {
    this.lead(takeover);
    await this.untilClosed();
  }

  private untilClosed(): Promise<void> {
    const { signal } = this.abort;
    return new Promise((resolve) => {
      if (signal.aborted) resolve();
      else
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
    });
  }

  private lead(takeover: boolean): void {
    if (this.abort.signal.aborted) return;
    this.link = this.options.connect(this.fromConnection, takeover);
    for (const runId of this.watched.keys())
      this.leaderWatch(this.options.tabId, runId, this.options.after(runId));
    this.post({ kind: "leader", data: {} });
  }

  private readonly fromConnection = (message: LiveMessage): void => {
    this.post({ kind: "live", data: message });
    this.receive(message);
  };

  private receive(message: LiveMessage): void {
    const runId = runOf(message);
    if (runId === null || this.watched.has(runId)) this.options.receive(message);
  }

  /** What each kind of message from another tab does; watch and unwatch matter only to the leader. */
  private readonly fromTab: EnvelopeHandlers<TabPayloads> = {
    live: ({ kind, data }) => {
      const live = parseLive(kind, data);
      if (live) this.receive(live);
    },
    leader: () => {
      this.announceAll();
    },
    watch: ({ tabId, runId, after }) => {
      if (this.link) this.leaderWatch(tabId, runId, after);
    },
    unwatch: ({ tabId, runId }) => {
      if (this.link) this.leaderUnwatch(tabId, runId);
    },
  };

  private readonly onChannel = (event: MessageEvent<unknown>): void => {
    const parsed = tabMessageSchema.safeParse(event.data);
    if (parsed.success) dispatch(this.fromTab, parsed.data);
  };

  private announceAll(): void {
    for (const runId of this.watched.keys()) this.announce(runId);
  }

  private announce(runId: string): void {
    const after = this.options.after(runId);
    if (this.link) this.leaderWatch(this.options.tabId, runId, after);
    else if (this.announced) this.post({ kind: "watch", data: { tabId: this.options.tabId, runId, after } });
  }

  private leaderWatch(tabId: string, runId: string, after: number): void {
    const tabs = this.watchers.get(runId) ?? new Set<string>();
    tabs.add(tabId);
    this.watchers.set(runId, tabs);
    this.followTab(tabId);
    this.link?.watch(runId, after);
  }

  private leaderUnwatch(tabId: string, runId: string): void {
    const tabs = this.watchers.get(runId);
    if (!tabs?.delete(tabId) || tabs.size > 0) return;
    this.watchers.delete(runId);
    this.link?.unwatch(runId);
  }

  /** Granted only once the other tab has let go of its lock: it closed, so what it watched goes. */
  private followTab(tabId: string): void {
    const shared = this.options.shared;
    if (!shared || tabId === this.options.tabId || this.knownTabs.has(tabId)) return;
    this.knownTabs.add(tabId);
    shared.locks
      .request(tabLock(tabId), { signal: this.abort.signal }, () => {
        this.knownTabs.delete(tabId);
        for (const runId of [...this.watchers.keys()]) this.leaderUnwatch(tabId, runId);
        return Promise.resolve();
      })
      .catch(unlessAborted);
  }

  private post(message: TabMessage): void {
    this.options.shared?.channel.postMessage(message);
  }
}
