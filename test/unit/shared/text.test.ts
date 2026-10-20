import { describe, expect, it } from "vitest";
import { sameQuestion, uniqueQuestions } from "../../../src/shared/text.js";

// Run 97dbc07c's RCA asked these, among others: three wordings of one SSH question, two of one Coroot question.
const SSH = [
  "Was SSH on 138.197.30.43 closed on purpose after the 2026-10-18 RCA? If so, which non-root account should the diagnostics source use?",
  "Was SSH on 138.197.30.43 closed on purpose after the 2026-10-18 RCA? If so, which non-root account should the parallel-dev-3 source use?",
  "Was SSH on 138.197.30.43 turned off on purpose after the 2026-10-18 RCA? If so, which non-root account should the parallel-dev-3 source use?",
];
const COROOT = [
  "Should dev get a Coroot or node-exporter agent so that restarts and OOM kills can be seen without SSH?",
  "Should dev get a Coroot agent so its logs, restarts and OOM kills can be seen without SSH?",
];
const REDIS = "Which db index do the dev REDIS_URLs (API, worker, engine) use?";

describe("open-question dedupe", () => {
  it("treats rewordings as one question and different asks as different", () => {
    expect(sameQuestion(SSH[0] ?? "", SSH[2] ?? "")).toBe(true);
    expect(sameQuestion(COROOT[0] ?? "", COROOT[1] ?? "")).toBe(true);
    expect(sameQuestion("Is the VPN on?", "is the vpn ON")).toBe(true);
    expect(sameQuestion(SSH[0] ?? "", COROOT[0] ?? "")).toBe(false);
    expect(sameQuestion(REDIS, COROOT[1] ?? "")).toBe(false);
    expect(sameQuestion("?", "?")).toBe(false);
  });

  it("keeps one of each, the fuller wording, in first-seen order", () => {
    expect(uniqueQuestions([...SSH, REDIS, ...COROOT])).toEqual([SSH[2], REDIS, COROOT[0]]);
  });
});
