import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { type ReactElement, type ReactNode, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredRunEvent } from "../../../shared/schemas/events.js";
import { queryKeys } from "./keys.js";
import type { LiveMessage } from "./live-connection.js";
import { LiveCache, useLiveStream, useRunDrafts, useRunEvents } from "./live-stream.js";

const status = (runId: string, value: string): StoredRunEvent["event"] => ({
  runId,
  at: "2026-10-16T10:00:00.000Z",
  phase: "run",
  type: "status",
  status: value as "triage",
});

const runEvent = (seq: number, value: string): LiveMessage => ({
  kind: "run-event",
  data: { seq, event: status("run-1", value) },
});

const draft = (phase: "triage" | "repoInvestigation", text: string, repoId?: string): LiveMessage => ({
  kind: "draft",
  data: { runId: "run-1", phase, text, ...(repoId ? { repoId } : {}) },
});

/** Lists refresh a moment after a change, once per burst. */
const settle = (): void => {
  vi.advanceTimersByTime(150);
};

const refreshed = (invalidate: { mock: { calls: unknown[][] } }): unknown[] =>
  invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown }).queryKey);

describe("LiveCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("appends a run's events once each, in order, and refreshes the run", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const cache = new LiveCache(client);
    cache.apply(runEvent(1, "triage"));
    cache.apply(runEvent(1, "triage"));
    cache.apply(runEvent(2, "repoInvestigation"));

    const events = client.getQueryData<StoredRunEvent[]>(queryKeys.runEvents("run-1"));
    expect(events?.map((e) => e.seq)).toEqual([1, 2]);
    expect(cache.lastSeq("run-1")).toBe(2);
    expect(invalidate).not.toHaveBeenCalled();
    // The same change as a list change and as the run's own event: refreshed once.
    cache.apply({ kind: "change", data: { runId: "run-1", type: "status" } });
    settle();
    expect(refreshed(invalidate)).toEqual([queryKeys.runs(), queryKeys.run("run-1")]);
    cache.dispose();
  });

  it("refreshes only what a change affects, and everything after a gap", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const cache = new LiveCache(client);
    // First connect: the page just loaded these lists, so nothing is refetched.
    cache.apply({ kind: "ready", data: { resumed: false } });
    settle();
    expect(invalidate).not.toHaveBeenCalled();
    cache.apply({ kind: "ready", data: { resumed: true } });
    settle();
    expect(refreshed(invalidate)).toEqual([
      queryKeys.runs(),
      queryKeys.approvals(),
      queryKeys.claude,
      queryKeys.jiraConnection,
    ]);

    invalidate.mockClear();
    for (const type of ["approvalRequested", "approvalResolved", "approvalRequested", "agentText"])
      cache.apply({ kind: "change", data: { runId: "r1", type } });
    settle();
    expect(refreshed(invalidate)).toEqual([queryKeys.approvals(), queryKeys.run("r1")]);
    cache.dispose();
  });

  it("keeps the latest text each lane is writing, and drops it when it's finished", () => {
    const client = new QueryClient();
    const cache = new LiveCache(client);
    cache.apply(draft("triage", "Looking"));
    cache.apply(draft("triage", "Looking at the cart"));
    cache.apply(draft("repoInvestigation", "qty", "shop-api"));
    const drafts = (): object => client.getQueryData(queryKeys.runDrafts("run-1")) ?? {};
    expect(Object.values(drafts()).map((d: { text: string }) => d.text)).toEqual(["Looking at the cart", "qty"]);
    cache.apply(draft("triage", ""));
    expect(Object.keys(drafts())).toEqual(["repoInvestigation/shop-api"]);
    cache.dispose();
  });

  it("puts pushed Claude and Jira sign-in changes straight into the cache", () => {
    const client = new QueryClient();
    const cache = new LiveCache(client);
    const claude = {
      state: "signedOut",
      message: "Claude Code is signed out. Run claude in a terminal, then /login.",
      email: null,
      plan: null,
      checkedAt: "2026-10-17T10:00:00.000Z",
    } as const;
    const jira = { connected: true, jiraWrite: true, site: "acme.atlassian.net", accountEmail: "me@acme.test" };
    cache.apply({ kind: "claude", data: claude });
    cache.apply({ kind: "jira", data: jira });
    expect(client.getQueryData(queryKeys.claude)).toEqual(claude);
    expect(client.getQueryData(queryKeys.jiraConnection)).toEqual(jira);
    cache.dispose();
  });
});

class CountingEventSource {
  static readonly CLOSED = 2;
  static opened = 0;
  static open = 0;
  readyState = 1;

  constructor() {
    CountingEventSource.opened += 1;
    CountingEventSource.open += 1;
  }

  addEventListener(): void {
    // Silent: the stream's contents aren't under test.
  }

  close(): void {
    if (this.readyState !== CountingEventSource.CLOSED) CountingEventSource.open -= 1;
    this.readyState = CountingEventSource.CLOSED;
  }
}

describe("a tab's live stream", () => {
  it("opens at most one long-lived connection, however many runs and components it shows", () => {
    vi.stubGlobal("EventSource", CountingEventSource);
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const { unmount } = renderHook(
      () => {
        useLiveStream();
        useRunEvents("run-1");
        useRunDrafts("run-1");
        useRunEvents("run-2");
      },
      { wrapper },
    );
    expect(CountingEventSource.opened).toBe(1);
    unmount();
    expect(CountingEventSource.open).toBe(0);
    vi.unstubAllGlobals();
  });
});
