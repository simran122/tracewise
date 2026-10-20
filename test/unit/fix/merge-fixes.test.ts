import { describe, expect, it } from "vitest";
import { mergeFixes } from "../../../src/server/fix/merge-fixes.js";
import { sampleRca, sampleRepoFix } from "../../support/samples.js";

const twoRepoRca = () =>
  sampleRca({
    fix: {
      status: "proposed",
      changes: [
        { repoId: "shop-web", kind: "code", description: "Rename to qty" },
        { repoId: "shop-api", kind: "code", description: "Validate qty" },
      ],
      verification: ["Quote total is a number"],
    },
  });

describe("mergeFixes", () => {
  it("puts git's diff and the checks into the RCA, and marks it applied when every change landed", () => {
    const rca = mergeFixes(sampleRca(), [sampleRepoFix()]);
    expect(rca.fix).toEqual({
      status: "applied",
      changes: [
        {
          repoId: "shop-web",
          kind: "code",
          description: "Send qty instead of quantity in the quote request.",
          diff: "-      quantity: line.count,\n+      qty: line.count,\n",
        },
      ],
      verification: ["Quote total is a number", "Fix check (shop-web): passed npm test — 12 passed"],
    });
  });

  it("is partial while a proposed change didn't land, and keeps that repo's proposal", () => {
    const rca = mergeFixes(twoRepoRca(), [
      sampleRepoFix(),
      sampleRepoFix({ repoId: "shop-api", outcome: "failed", checks: [] }),
    ]);
    expect(rca.fix.status).toBe("partial");
    expect(rca.fix.changes[1]).toEqual({ repoId: "shop-api", kind: "code", description: "Validate qty" });
  });

  it("keeps the proposal when nothing landed, and a second fix replaces the first one's check lines", () => {
    expect(mergeFixes(sampleRca(), [sampleRepoFix({ outcome: "failed" })]).fix.status).toBe("proposed");

    const first = mergeFixes(sampleRca(), [
      sampleRepoFix({
        outcome: "partial",
        checks: [{ kind: "lint", command: "npm run lint", passed: false, summary: "2 errors" }],
      }),
    ]);
    expect(first.fix.status).toBe("partial");
    const second = mergeFixes(first, [sampleRepoFix()]);
    expect(second.fix.verification).toEqual([
      "Quote total is a number",
      "Fix check (shop-web): passed npm test — 12 passed",
    ]);
    expect(second.fix.status).toBe("applied");
  });
});
