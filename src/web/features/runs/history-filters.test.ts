import { describe, expect, it } from "vitest";
import { NO_FILTERS, activeFilterCount, toRunQuery } from "./history-filters.js";

describe("history filters", () => {
  it("sends only the chosen filters, with status groups expanded to statuses", () => {
    expect(toRunQuery(NO_FILTERS, null)).toEqual({ limit: 300 });
    const filters = { environment: "staging", status: "ended", trigger: "slack" } as const;
    expect(toRunQuery(filters, "sample-shop")).toEqual({
      projectId: "sample-shop",
      environment: "staging",
      trigger: "slack",
      status: ["failed", "stopped", "timedOut"],
      limit: 300,
    });
    expect(activeFilterCount(filters)).toBe(3);
  });
});
