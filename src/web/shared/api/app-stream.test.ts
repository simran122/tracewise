import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.unstubAllGlobals();
});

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
    expect(invalidate).not.toHaveBeenCalled();
    // Reconnect (woke from sleep, server restarted): refresh once to catch anything missed.
    source?.emit("ready", {});
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.runs(),
      queryKeys.approvals(),
      queryKeys.claude,
    ]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "approvalRequested" });
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([queryKeys.approvals()]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "status" });
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.runs(),
      queryKeys.run("r1"),
    ]);

    invalidate.mockClear();
    source?.emit("change", { runId: "r1", type: "agentText" });
    expect(invalidate).not.toHaveBeenCalled();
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
});
