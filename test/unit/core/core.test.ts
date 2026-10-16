import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "../../../src/server/core/concurrency.js";
import { loadAppConfig } from "../../../src/server/core/config.js";
import { ValidationError } from "../../../src/server/core/errors.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { memoryLogger } from "../../support/fakes.js";

describe("EventBus (Observer)", () => {
  it("delivers to every observer and isolates a failing one", () => {
    const { logger, lines } = memoryLogger();
    const bus = new EventBus<string>(logger);
    const received: string[] = [];
    bus.subscribe({
      notify: () => {
        throw new Error("observer crashed");
      },
    });
    const unsubscribe = bus.subscribe({ notify: (event) => received.push(event) });

    bus.publish("a");
    unsubscribe();
    bus.publish("b");

    expect(received).toEqual(["a"]);
    expect(lines.join("")).toContain("observer crashed");
  });
});

describe("mapWithConcurrency", () => {
  it("never exceeds the limit, preserves order, and settles failures", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (n === 3) throw new Error("three");
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(results.map((r) => (r.status === "fulfilled" ? r.value : "x"))).toEqual([10, 20, "x", 40, 50]);
  });

  it("rejects an invalid limit", async () => {
    await expect(mapWithConcurrency([1], 0, () => Promise.resolve(1))).rejects.toThrow(RangeError);
  });
});

describe("loadAppConfig", () => {
  it("applies defaults and environment overrides", () => {
    const config = loadAppConfig({
      DEBUG_AGENT_MODEL: "sonnet",
      DEBUG_AGENT_CONCURRENCY: "3",
      HOME: "/home/me",
    });
    expect(config.defaultModel).toBe("sonnet");
    expect(config.investigationConcurrency).toBe(3);
    expect(config.claudeBin).toBe("claude");
    expect(config.sessionLimits.repoInvestigation.maxToolCalls).toBeGreaterThan(0);
  });

  it("rejects invalid values", () => {
    expect(() => loadAppConfig({ DEBUG_AGENT_CONCURRENCY: "9" })).toThrow(ValidationError);
  });
});
