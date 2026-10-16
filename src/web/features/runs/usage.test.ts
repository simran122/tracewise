import { describe, expect, it } from "vitest";
import type { StoredRunEvent } from "../../../shared/schemas/events.js";
import { isLimited, latestUsage } from "./usage.js";

const usage = (seq: number, status: string, utilization: number): StoredRunEvent => ({
  seq,
  event: {
    runId: "run-1",
    at: "2026-10-16T10:00:00.000Z",
    phase: "triage",
    type: "usage",
    status,
    resetsAt: "2026-10-16T15:50:00.000Z",
    fiveHour: { utilization, resetsAt: "2026-10-16T15:50:00.000Z" },
    sevenDay: null,
  },
});

describe("usage", () => {
  it("takes the newest reading and flags limits", () => {
    const latest = latestUsage([usage(1, "allowed", 0.1), usage(2, "rejected", 0.99)]);
    expect(latest?.fiveHour?.utilization).toBe(0.99);
    expect(latest && isLimited(latest)).toBe(true);
    expect(latestUsage([])).toBeNull();
  });
});
