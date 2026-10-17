import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredRunEvent } from "../../../shared/schemas/events.js";
import { queryKeys } from "./keys.js";
import { RunStreamObserver } from "./run-stream.js";

/** Captures the listeners the observer registers, so tests can push frames in the server's wire format. */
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

  /** Same shape the server writes: `id: <seq>` and `data: <event json>`. */
  push(seq: number, event: Record<string, unknown>): void {
    this.listeners.get("run-event")?.(
      new MessageEvent("run-event", { data: JSON.stringify(event), lastEventId: String(seq) }),
    );
  }

  /** A draft has no id: it's never replayed. */
  draft(draft: Record<string, unknown>): void {
    this.listeners.get("draft")?.(new MessageEvent("draft", { data: JSON.stringify(draft) }));
  }
}

const status = (value: string): Record<string, unknown> => ({
  runId: "run-1",
  at: "2026-10-16T10:00:00.000Z",
  phase: "run",
  type: "status",
  status: value,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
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
    // Two status events in a row refresh the run once, a moment later.
    expect(invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      queryKeys.run("run-1"),
      queryKeys.runs(),
    ]);
    observer.close();
  });

  it("resumes after the last cached event when it reconnects", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    client.setQueryData(queryKeys.runEvents("run-1"), [{ seq: 7, event: status("triage") }]);
    new RunStreamObserver(client, "run-1").close();
    expect(FakeEventSource.last?.url).toBe("/api/runs/run-1/events?after=7");
  });

  it("keeps the latest text each lane is writing, and drops it when it's finished", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const observer = new RunStreamObserver(client, "run-1");
    const source = FakeEventSource.last;
    source?.draft({ runId: "run-1", phase: "triage", text: "Looking" });
    source?.draft({ runId: "run-1", phase: "triage", text: "Looking at the cart" });
    source?.draft({ runId: "run-1", phase: "repoInvestigation", repoId: "shop-api", text: "qty" });
    const drafts = (): unknown => client.getQueryData(queryKeys.runDrafts("run-1"));
    expect(Object.values(drafts() as object).map((draft: { text: string }) => draft.text)).toEqual([
      "Looking at the cart",
      "qty",
    ]);
    source?.draft({ runId: "run-1", phase: "triage", text: "" });
    expect(Object.keys(drafts() as object)).toEqual(["repoInvestigation/shop-api"]);
    observer.close();
  });
});
