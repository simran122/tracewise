import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredRunEvent } from "../../../shared/schemas/events.js";
import { queryKeys } from "./keys.js";
import { RunStreamObserver } from "./run-stream.js";

/** Captures the listener the observer registers, so tests can push frames in the server's wire format. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  readonly url: string;
  listener: ((message: MessageEvent<string>) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }

  addEventListener(_type: string, listener: (message: MessageEvent<string>) => void): void {
    this.listener = listener;
  }

  removeEventListener(): void {
    this.listener = null;
  }

  close(): void {
    this.listener = null;
  }

  /** Same shape the server writes: `id: <seq>` and `data: <event json>`. */
  push(seq: number, event: Record<string, unknown>): void {
    this.listener?.(new MessageEvent("run-event", { data: JSON.stringify(event), lastEventId: String(seq) }));
  }
}

const status = (value: string): Record<string, unknown> => ({
  runId: "run-1",
  at: "2026-10-16T10:00:00.000Z",
  phase: "run",
  type: "status",
  status: value,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("RunStreamObserver", () => {
  it("reads the sequence from the SSE id, de-duplicates replays, and invalidates the run", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const observer = new RunStreamObserver(client, "run-1");
    const source = FakeEventSource.last;
    expect(source?.url).toBe("/api/runs/run-1/events?after=0");

    source?.push(1, status("triage"));
    source?.push(1, status("triage"));
    source?.push(2, status("repoInvestigation"));

    const events = client.getQueryData<StoredRunEvent[]>(queryKeys.runEvents("run-1"));
    expect(events?.map((e) => e.seq)).toEqual([1, 2]);
    expect(events?.[1]?.event).toMatchObject({ type: "status", status: "repoInvestigation" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.run("run-1") });
    observer.close();
  });

  it("resumes after the last cached event when it reconnects", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    client.setQueryData(queryKeys.runEvents("run-1"), [{ seq: 7, event: status("triage") }]);
    new RunStreamObserver(client, "run-1").close();
    expect(FakeEventSource.last?.url).toBe("/api/runs/run-1/events?after=7");
  });
});
