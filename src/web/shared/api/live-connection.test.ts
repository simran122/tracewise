import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { server } from "../../test/msw.js";
import { LiveConnection, type LiveMessage } from "./live-connection.js";

/** Captures listeners so tests can push frames in the server's wire format. */
class FakeEventSource {
  static readonly CLOSED = 2;
  static all: FakeEventSource[] = [];
  readonly listeners = new Map<string, (message: MessageEvent<string>) => void>();
  readyState = 1;

  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }

  addEventListener(type: string, listener: (message: MessageEvent<string>) => void): void {
    this.listeners.set(type, listener);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data: unknown): void {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) }));
  }

  /** `closed`: the browser gave up (the server answered with an error); otherwise it retries by itself. */
  fail(closed: boolean): void {
    if (closed) this.readyState = FakeEventSource.CLOSED;
    this.listeners.get("error")?.(new MessageEvent("error"));
  }
}

const status = (runId: string): Record<string, unknown> => ({
  runId,
  at: "2026-10-20T10:00:00.000Z",
  phase: "run",
  type: "status",
  status: "triage",
});

const calls: string[] = [];

const open = (takeover = false): { readonly connection: LiveConnection; readonly delivered: LiveMessage[] } => {
  vi.stubGlobal("EventSource", FakeEventSource);
  server.use(
    http.put("/api/stream/:streamId/runs/:runId", async ({ params, request }) => {
      calls.push(`PUT ${String(params["streamId"])} ${String(params["runId"])} ${JSON.stringify(await request.json())}`);
      return new HttpResponse(null, { status: 204 });
    }),
    http.delete("/api/stream/:streamId/runs/:runId", ({ params }) => {
      calls.push(`DELETE ${String(params["streamId"])} ${String(params["runId"])}`);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const delivered: LiveMessage[] = [];
  return { connection: new LiveConnection((message) => delivered.push(message), takeover), delivered };
};

const latest = (): FakeEventSource | undefined => FakeEventSource.all.at(-1);

afterEach(() => {
  FakeEventSource.all = [];
  calls.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("LiveConnection", () => {
  it("adds runs once the stream is ready and again after a reconnect, each from its last event", async () => {
    const { connection, delivered } = open();
    expect(FakeEventSource.all.map((source) => source.url)).toEqual(["/api/stream"]);
    connection.watch("run-1", 3);
    expect(calls).toEqual([]);

    latest()?.emit("ready", { streamId: "s1" });
    await expect.poll(() => calls).toEqual(['PUT s1 run-1 {"after":3}']);
    latest()?.emit("run-event", { seq: 4, event: status("run-1") });
    // A run nobody watches (removed a moment ago) is dropped.
    latest()?.emit("run-event", { seq: 9, event: status("run-2") });

    // The browser reconnects by itself (server restarted): a new stream, every run resumed after its last event.
    latest()?.fail(false);
    latest()?.emit("ready", { streamId: "s2" });
    await expect.poll(() => calls.at(-1)).toBe('PUT s2 run-1 {"after":4}');
    expect(delivered.map((m) => m.kind)).toEqual(["ready", "run-event", "ready"]);
    expect(delivered.filter((m) => m.kind === "ready").map((m) => m.data)).toEqual([
      { resumed: false },
      { resumed: true },
    ]);
    expect(FakeEventSource.all).toHaveLength(1);

    // A tab with less of the run rewinds it; one with as much changes nothing.
    connection.watch("run-1", 2);
    connection.watch("run-1", 9);
    connection.unwatch("run-1");
    await expect.poll(() => calls.slice(2)).toEqual(['PUT s2 run-1 {"after":2}', "DELETE s2 run-1"]);
    connection.close();
  });

  it("treats a takeover's first connect as after a gap", () => {
    const { connection, delivered } = open(true);
    latest()?.emit("ready", { streamId: "s1" });
    expect(delivered).toEqual([{ kind: "ready", data: { resumed: true } }]);
    connection.close();
  });

  it("ignores malformed frames", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { connection, delivered } = open();
    latest()?.emit("change", { runId: 1 });
    latest()?.emit("claude", { state: "nope" });
    expect(delivered).toEqual([]);
    connection.close();
  });

  it("reconnects with growing pauses when the browser gives up, and stops when closed", () => {
    vi.useFakeTimers();
    const { connection } = open();
    latest()?.fail(true);
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    latest()?.fail(true);
    vi.advanceTimersByTime(1999);
    expect(FakeEventSource.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(3);
    // Connected again: the next failure starts from the shortest pause.
    latest()?.emit("ready", { streamId: "s3" });
    latest()?.fail(true);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.all).toHaveLength(4);

    connection.close();
    latest()?.fail(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.all).toHaveLength(4);
  });
});
