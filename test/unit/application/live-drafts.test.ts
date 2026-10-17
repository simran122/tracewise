import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveDrafts } from "../../../src/server/application/live-drafts.js";
import type { TextDraft } from "../../../src/shared/schemas/events.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("LiveDrafts", () => {
  it("sends only the latest text per lane, a moment later, and a clear at once", () => {
    const drafts = new LiveDrafts();
    const heard: TextDraft[] = [];
    drafts.subscribe((draft) => heard.push(draft));
    drafts.publish({ runId: "r", phase: "triage", text: "pri" });
    drafts.publish({ runId: "r", phase: "triage", text: "price" });
    drafts.publish({ runId: "r", phase: "repoInvestigation", repoId: "shop-api", text: "qty" });
    expect(heard).toEqual([]);
    vi.advanceTimersByTime(80);
    expect(heard.map((draft) => draft.text)).toEqual(["price", "qty"]);
    drafts.publish({ runId: "r", phase: "triage", text: "" });
    expect(heard.at(-1)).toEqual({ runId: "r", phase: "triage", text: "" });
  });
});
