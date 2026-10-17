import { afterEach, describe, expect, it, vi } from "vitest";
import { NotFoundError, ValidationError } from "../../../src/server/core/errors.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import {
  ApprovalRequested,
  ApprovalResolved,
  type RunEvent,
} from "../../../src/server/domain/run/run-events.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { FixedClock, SequentialIds, silentLogger } from "../../support/fakes.js";
import { MemoryApprovalStore } from "../../support/memory-approval-store.js";

const setup = (timeoutMs = 60_000) => {
  const store = new MemoryApprovalStore();
  const events: RunEvent[] = [];
  const bus = new EventBus<RunEvent>(silentLogger());
  bus.subscribe({ notify: (event) => events.push(event) });
  const broker = new ApprovalBroker(store, bus, new SequentialIds(), new FixedClock(), timeoutMs);
  const request = (runId = "run-1") =>
    broker.request({
      toolUseId: null,
      runId,
      kind: "tool",
      source: { phase: "repoInvestigation", repoId: "shop-api" },
      toolName: "Bash",
      input: { command: "node repro.js" },
      reason: "Bash is outside the read-only list.",
    });
  return { store, events, broker, request };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("ApprovalBroker", () => {
  it("waits for the user's decision and records it", async () => {
    const { broker, request, store, events } = setup();
    const pending = request();
    expect(broker.pendingCount("run-1")).toBe(1);
    expect(store.list({ status: "pending" })).toHaveLength(1);

    const snapshot = broker.decide("id-1", true, "dashboard", "looks safe");
    await expect(pending).resolves.toEqual({
      approvalId: "id-1",
      outcome: "approved",
      note: "looks safe",
      via: "dashboard",
    });
    expect(snapshot).toMatchObject({ status: "approved", decidedVia: "dashboard", note: "looks safe" });
    expect(events.map((e) => e.constructor)).toEqual([ApprovalRequested, ApprovalResolved]);
    expect(broker.pendingCount("run-1")).toBe(0);
  });

  it("first decision wins; a second decision is rejected", async () => {
    const { broker, request } = setup();
    const pending = request();
    broker.decide("id-1", false, "slack", null);
    await expect(pending).resolves.toMatchObject({ outcome: "denied" });
    expect(() => broker.decide("id-1", true, "dashboard", null)).toThrow(ValidationError);
    expect(() => broker.decide("nope", true, "dashboard", null)).toThrow(NotFoundError);
  });

  it("expires unanswered approvals after the timeout", async () => {
    vi.useFakeTimers();
    const { request, store } = setup(1000);
    const pending = request();
    vi.advanceTimersByTime(1000);
    await expect(pending).resolves.toMatchObject({ outcome: "expired" });
    expect(store.list({})[0]).toMatchObject({ status: "expired", decidedVia: "timeout" });
  });

  it("expires every pending approval of a stopped run, and only that run", async () => {
    const { broker, request } = setup();
    const a = request("run-1");
    const b = request("run-1");
    const other = request("run-2");
    broker.expireRun("run-1", "stopped");
    await expect(Promise.all([a, b])).resolves.toEqual([
      { approvalId: "id-1", outcome: "expired", note: "stopped", via: "system" },
      { approvalId: "id-2", outcome: "expired", note: "stopped", via: "system" },
    ]);
    expect(broker.pendingCount("run-2")).toBe(1);
    broker.decide("id-3", true, "dashboard", null);
    await other;
  });
});
