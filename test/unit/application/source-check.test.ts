import { describe, expect, it } from "vitest";
import { SourceCheckBroker } from "../../../src/server/application/source-check.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { SourceHealthLog } from "../../../src/server/data/source-health.js";
import {
  type RunEvent,
  RunStatusChanged,
  SourceCheckAnswered,
  SourceCheckRequested,
} from "../../../src/server/domain/run/run-events.js";
import { RunRequestBuilder } from "../../../src/server/domain/run/run-request.js";
import { Run } from "../../../src/server/domain/run/run.js";
import type { SourceHealth } from "../../../src/shared/schemas/source-health.js";
import { FixedClock, silentLogger } from "../../support/fakes.js";
import { sampleProject } from "../../support/samples.js";

const health = (state: SourceHealth["state"]): SourceHealth[] => [
  {
    sourceId: "parallel-dev",
    name: "Parallel Dev",
    kind: "server",
    state,
    code: state === "unreachable" ? "ECONNREFUSED" : null,
    detail: null,
    networkHint: "Needs WireGuard",
    seen: "preflight",
    skipped: false,
  },
  {
    sourceId: "cache",
    name: "Cache",
    kind: "redis",
    state: "reachable",
    code: null,
    detail: null,
    networkHint: null,
    seen: "preflight",
    skipped: false,
  },
];

const setup = (
  answers: SourceHealth["state"][],
  mode: "manual" | "auto" = "manual",
  autoContinueMs = 60_000,
) => {
  const events: RunEvent[] = [];
  const bus = new EventBus<RunEvent>(silentLogger());
  bus.subscribe({ notify: (event) => events.push(event) });
  const probes = { count: 0 };
  const log = new SourceHealthLog();
  const broker = new SourceCheckBroker(
    {
      health: () => {
        const state = answers[Math.min(probes.count, answers.length - 1)] ?? "reachable";
        probes.count += 1;
        return Promise.resolve(health(state));
      },
    },
    log,
    bus,
    new FixedClock(),
    { probeTimeoutMs: 1000, autoContinueMs },
  );
  const request = new RunRequestBuilder()
    .forProject(sampleProject())
    .inEnvironment("local")
    .withProblem("Dev health sweep")
    .usingModel("opus")
    .inMode(mode)
    .build();
  const run = new Run("run-1", request, new Date());
  return { broker, run, events, probes, log };
};

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("SourceCheckBroker (pre-flight before triage)", () => {
  it("doesn't pause when every source answers, and records the health map", async () => {
    const { broker, run, events, log } = setup(["reachable"]);
    await broker.check(run, new AbortController().signal);
    expect(run.status).toBe("queued");
    expect(events).toEqual([]);
    expect(log.entries("run-1").map((entry) => entry.state)).toEqual(["reachable", "reachable"]);
  });

  it("pauses on an unreachable source; Retry asks again while it's down and goes on once it answers", async () => {
    const { broker, run, events, probes } = setup(["unreachable", "unreachable", "reachable"]);
    let done = false;
    const checking = broker.check(run, new AbortController().signal).then(() => {
      done = true;
    });
    await settle();
    expect(run.status).toBe("awaitingSourceCheck");
    expect(events.find((e) => e instanceof RunStatusChanged)).toMatchObject({
      status: "awaitingSourceCheck",
    });
    const asked = events.filter((e) => e instanceof SourceCheckRequested);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ autoContinueAt: null, sources: [{ sourceId: "parallel-dev" }] });

    await broker.answer("run-1", "retry");
    expect(done).toBe(false);
    expect(events.filter((e) => e instanceof SourceCheckRequested)).toHaveLength(2);

    await broker.answer("run-1", "retry");
    await checking;
    expect(probes.count).toBe(3);
    expect(events.at(-1)).toMatchObject({ outcome: "reachable", unavailable: [] });
    expect(broker.health("run-1").every((entry) => entry.state === "reachable")).toBe(true);
    await expect(broker.answer("run-1", "retry")).rejects.toThrow("isn't waiting");
  });

  it("Continue without goes on with the source marked unavailable", async () => {
    const { broker, run, events } = setup(["unreachable"]);
    const checking = broker.check(run, new AbortController().signal);
    await settle();
    await broker.answer("run-1", "continue");
    await checking;
    expect(events.at(-1)).toBeInstanceOf(SourceCheckAnswered);
    expect(events.at(-1)).toMatchObject({ outcome: "continued", unavailable: ["parallel-dev"] });
    expect(broker.health("run-1").find((entry) => entry.sourceId === "parallel-dev")).toMatchObject({
      state: "unreachable",
      skipped: true,
    });
    // Triage may start from here.
    run.startTriage();
    expect(run.status).toBe("triage");
  });

  it("asks in Auto mode too, and goes on without the source when the wait runs out", async () => {
    const { broker, run, events } = setup(["unreachable"], "auto", 20);
    await broker.check(run, new AbortController().signal);
    const asked = events.find((e) => e instanceof SourceCheckRequested);
    expect(asked?.autoContinueAt?.toISOString()).toBe("2026-10-16T10:00:00.020Z");
    expect(events.at(-1)).toMatchObject({ outcome: "timedOut", unavailable: ["parallel-dev"] });
  });

  it("stops cleanly while waiting", async () => {
    const { broker, run } = setup(["unreachable"]);
    const controller = new AbortController();
    const checking = broker.check(run, controller.signal);
    await settle();
    controller.abort(new Error("stopped"));
    await expect(checking).rejects.toThrow("stopped");
    expect(broker.isWaiting("run-1")).toBe(false);
  });
});
