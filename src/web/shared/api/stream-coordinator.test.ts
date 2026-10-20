import { afterEach, describe, expect, it } from "vitest";
import type { LiveLink, LiveMessage } from "./live-connection.js";
import { LIVE_CHANNEL, StreamCoordinator, type TabLocks } from "./stream-coordinator.js";

interface Waiting {
  readonly owner: string;
  readonly grant: () => void;
}

/** The browser's lock manager across tabs: FIFO per name, `ifAvailable`, abort, and release on tab close. */
class FakeLockManager {
  private readonly holders = new Map<string, string>();
  private readonly queues = new Map<string, Waiting[]>();

  forTab(owner: string): TabLocks {
    return {
      request: (name, options, callback) =>
        new Promise<void>((resolve, reject) => {
          // As the browser does (Web Locks spec).
          if (options.ifAvailable && options.signal) {
            reject(new DOMException("ifAvailable with signal", "NotSupportedError"));
            return;
          }
          const run = (): void => {
            this.holders.set(name, owner);
            callback({ name, mode: "exclusive" })
              .then(resolve, reject)
              .finally(() => {
                this.release(name);
              });
          };
          const queue = this.queues.get(name) ?? [];
          if (!this.holders.has(name) && queue.length === 0) run();
          else if (options.ifAvailable) callback(null).then(resolve, reject);
          else {
            const waiting = { owner, grant: run };
            queue.push(waiting);
            this.queues.set(name, queue);
            options.signal?.addEventListener("abort", () => {
              queue.splice(queue.indexOf(waiting), 1);
              reject(new DOMException("Aborted", "AbortError"));
            });
          }
        }),
    };
  }

  /** The browser drops a crashed tab's locks and requests. */
  crash(owner: string): void {
    for (const queue of this.queues.values())
      for (const waiting of queue.filter((w) => w.owner === owner)) queue.splice(queue.indexOf(waiting), 1);
    for (const [name, holder] of [...this.holders]) if (holder === owner) this.release(name);
  }

  private release(name: string): void {
    this.holders.delete(name);
    this.queues.get(name)?.shift()?.grant();
  }
}

class FakeLink implements LiveLink {
  readonly runs = new Map<string, number>();
  closed = false;

  constructor(
    readonly deliver: (message: LiveMessage) => void,
    readonly takeover: boolean,
  ) {}

  watch(runId: string, after: number): void {
    this.runs.set(runId, after);
  }

  unwatch(runId: string): void {
    this.runs.delete(runId);
  }

  close(): void {
    this.closed = true;
  }
}

interface FakeTab {
  readonly id: string;
  readonly coordinator: StreamCoordinator;
  readonly received: LiveMessage[];
  readonly channel: BroadcastChannel;
}

const links: FakeLink[] = [];
const open: FakeTab[] = [];
let locks = new FakeLockManager();

/** A browser tab: its own channel and lock handle, the shared lock manager, and what it has of each run. */
const openTab = (id: string, shared = true, after = 0): FakeTab => {
  const received: LiveMessage[] = [];
  const channel = new BroadcastChannel(LIVE_CHANNEL);
  const coordinator = new StreamCoordinator({
    tabId: id,
    shared: shared ? { locks: locks.forTab(id), channel } : null,
    connect: (deliver, takeover) => {
      const link = new FakeLink(deliver, takeover);
      links.push(link);
      return link;
    },
    after: () => after,
    receive: (message) => received.push(message),
  });
  const tab = { id, coordinator, received, channel };
  open.push(tab);
  return tab;
};

const liveLinks = (): FakeLink[] => links.filter((link) => !link.closed);

/** Lets lock grants and channel messages (both asynchronous) land. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const runEvent = (runId: string, seq: number): LiveMessage => ({
  kind: "run-event",
  data: { seq, event: { runId, at: "2026-10-20T10:00:00.000Z", phase: "run", type: "status", status: "triage" } },
});

afterEach(() => {
  for (const tab of open.splice(0)) tab.coordinator.close();
  links.length = 0;
  locks = new FakeLockManager();
});

describe("StreamCoordinator", () => {
  it("gives every tab one shared connection and fans its messages out to each tab", async () => {
    const tabs = ["a", "b", "c", "d"].map((id) => openTab(id));
    await settle();
    expect(liveLinks()).toHaveLength(1);
    const [link] = liveLinks();
    expect(link?.takeover).toBe(false);

    tabs[1]?.coordinator.watch("run-1");
    tabs[2]?.coordinator.watch("run-2");
    await settle();
    expect([...(link?.runs.keys() ?? [])].sort()).toEqual(["run-1", "run-2"]);

    link?.deliver({ kind: "change", data: { runId: "run-1", type: "status" } });
    link?.deliver(runEvent("run-1", 1));
    await settle();
    // App-wide messages reach every tab; a run's events only the tabs showing that run.
    expect(tabs.map((tab) => tab.received.map((m) => m.kind))).toEqual([
      ["change"],
      ["change", "run-event"],
      ["change"],
      ["change"],
    ]);
  });

  it("hands the connection to the next tab when the leader closes, and every tab's runs carry over", async () => {
    const leader = openTab("a");
    await settle();
    const follower = openTab("b", true, 7);
    follower.coordinator.watch("run-1");
    await settle();

    leader.coordinator.close();
    await settle();
    const [next] = liveLinks();
    expect(liveLinks()).toHaveLength(1);
    // A takeover: lists refresh once on its first connect, since messages may have been missed in between.
    expect(next?.takeover).toBe(true);
    expect(next?.runs).toEqual(new Map([["run-1", 7]]));
  });

  it("drops a closed or crashed tab's runs from the shared connection", async () => {
    openTab("a").coordinator.watch("run-1");
    const closing = openTab("b");
    const crashing = openTab("c");
    await settle();
    closing.coordinator.watch("run-2");
    crashing.coordinator.watch("run-3");
    await settle();
    const [link] = liveLinks();
    expect([...(link?.runs.keys() ?? [])].sort()).toEqual(["run-1", "run-2", "run-3"]);

    closing.coordinator.close();
    locks.crash("c");
    crashing.channel.close();
    await settle();
    expect([...(link?.runs.keys() ?? [])]).toEqual(["run-1"]);
  });

  it("stops carrying a run once no tab shows it", async () => {
    const leader = openTab("a");
    await settle();
    const follower = openTab("b");
    const stopLeader = leader.coordinator.watch("run-1");
    const stopFollower = follower.coordinator.watch("run-1");
    await settle();
    const [link] = liveLinks();
    stopLeader();
    await settle();
    expect(link?.runs.has("run-1")).toBe(true);
    stopFollower();
    await settle();
    expect(link?.runs.has("run-1")).toBe(false);
  });

  it("keeps one connection per tab where Web Locks or BroadcastChannel are missing", async () => {
    const tab = openTab("solo", false);
    expect(liveLinks()).toHaveLength(1);
    tab.coordinator.watch("run-1");
    expect(liveLinks()[0]?.runs.has("run-1")).toBe(true);
    liveLinks()[0]?.deliver(runEvent("run-1", 1));
    liveLinks()[0]?.deliver(runEvent("run-2", 1));
    await settle();
    expect(tab.received).toEqual([runEvent("run-1", 1)]);
  });
});
