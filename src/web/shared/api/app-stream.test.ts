import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppStreamObserver } from "./app-stream.js";
import { queryKeys } from "./keys.js";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  readonly url: string;
  readonly listeners = new Map<string, (message: MessageEvent<string>) => void>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }

  addEventListener(type: string, listener: (message: MessageEvent<string>) => void): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }

  close(): void {
    this.listeners.clear();
  }

  emit(type: string, data: unknown): void {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lists refresh a moment after a change, once per burst. */
const settle = (): void => {
  vi.advanceTimersByTime(150);
};

describe("AppStreamObserver", () => {
  it("refreshes only what a change affects, and everything after a reconnect", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const observer = new AppStreamObserver(client);
    const source = FakeEventSource.last;
    expect(source?.url).toBe("/api/events");

    // First connect: the page just loaded these lists, so nothing is refetched.
    source?.emit("ready", {});
    settle();
    expect(invalidate).not.toHaveBeenCalled();
    // Reconnect (woke from sleep, server restarted): refresh once to catch anything missed.
    source?.emit("ready", {});
    settle();
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.runs(),
      queryKeys.approvals(),
      queryKeys.claude,
      queryKeys.jiraConnection,
    ]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "approvalRequested" });
    settle();
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([queryKeys.approvals()]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "status" });
    settle();
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.runs(),
      queryKeys.run("r1"),
    ]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "agentText" });
    settle();
    expect(invalidate).not.toHaveBeenCalled();
    observer.close();
  });

  it("refreshes a list once for a burst of changes (Auto mode asks and approves at once)", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const observer = new AppStreamObserver(client);
    for (const type of ["approvalRequested", "approvalResolved", "approvalRequested", "approvalResolved"])
      FakeEventSource.last?.emit("change", { runId: "r1", type });
    settle();
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.approvals(),
      queryKeys.run("r1"),
    ]);
    observer.close();
  });

  it("puts a pushed Claude sign-in change straight into the cache", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const observer = new AppStreamObserver(client);
    const status = {
      state: "signedOut",
      message: "Claude Code is signed out. Run claude in a terminal, then /login.",
      email: null,
      plan: null,
      checkedAt: "2026-10-17T10:00:00.000Z",
    };
    FakeEventSource.last?.emit("claude", status);
    expect(client.getQueryData(queryKeys.claude)).toEqual(status);
    observer.close();
  });

  it("puts a pushed Jira login change straight into the cache", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const observer = new AppStreamObserver(client);
    const status = { connected: true, jiraWrite: true, site: "acme.atlassian.net", accountEmail: "me@acme.test" };
    FakeEventSource.last?.emit("jira", status);
    expect(client.getQueryData(queryKeys.jiraConnection)).toEqual(status);
    observer.close();
  });
});
