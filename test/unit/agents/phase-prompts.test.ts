import { describe, expect, it } from "vitest";
import { PhasePromptFactory } from "../../../src/server/agents/phase-prompts.js";
import { RepoInvestigation } from "../../../src/server/domain/run/repo-investigation.js";
import { RunBrief } from "../../../src/server/domain/run/run-brief.js";
import { profile } from "../../support/permissions.js";
import { sampleRca, sampleRequest, sampleTriagePlan } from "../../support/samples.js";

const STATUS =
  "<run_status>\nmode: Auto\nfix: fixing shop-web since 11:04 UTC, 18 edits, auto-approved\n</run_status>";
const prompts = new PhasePromptFactory();
const brief = (): RunBrief => RunBrief.fromTriage(sampleTriagePlan(), profile());
const request = sampleRequest();
const investigation = (): RepoInvestigation =>
  new RepoInvestigation("shop-web", "dbg-frontend-debugger", "focus", "/repos/shop-web");
const fixTime = { bashTimeoutMs: 180_000, softBudgetMs: 900_000 };

describe("the Lead's prompts (status digest, controls, RCA revision)", () => {
  it("puts the run's status digest into every Lead prompt", () => {
    const run = { rca: sampleRca(), request, failure: null };
    expect(prompts.userMessage("hi", brief(), run, ["shop-web"], null, "", STATUS)).toContain(STATUS);
    expect(prompts.chatOpening("hi", brief(), run, null, "", STATUS)).toContain(STATUS);
    expect(prompts.chatTurn("hi", STATUS)).toContain(STATUS);
    expect(
      prompts.leadQuestion({ agent: "dbg-api-debugger", repoId: "shop-api" }, "q?", brief(), [], STATUS),
    ).toContain(STATUS);
  });

  it("never puts it into a specialist's, cross-check's, fix's or verify prompt", () => {
    const agentPrompts = [
      prompts.investigation(request, sampleTriagePlan(), investigation(), brief()),
      prompts.crossCheck(investigation(), brief()),
      prompts.fix(request, investigation(), sampleRca(), fixTime),
      prompts.synthesis(request, [], brief()),
      prompts.verify(request, sampleRca()),
      prompts.agentWrapUp("findings", ["note"]),
    ];
    for (const prompt of agentPrompts) expect(prompt).not.toContain("<run_status>");
  });

  it("names the real controls and lets the Lead stop agents only on your request", () => {
    const run = { rca: null, request };
    const working = prompts.userMessage("stop api", brief(), run, ["shop-api"], null, "", STATUS);
    expect(working).toContain('"Report now"');
    expect(working).toContain("/stop <repo>");
    expect(working).toContain('put it in "stop"');
    expect(prompts.userMessage("hi", brief(), run, [], null, "", STATUS)).toContain(
      '"forward" and "stop" stay empty',
    );
    expect(prompts.leadQuestion({ agent: "a", repoId: "shop-api" }, "q", brief(), [], STATUS)).toContain(
      "only the user can ask you to stop an agent",
    );
  });

  it("treats 'rca is still old' as a request to propose a revision from what's known, not to re-investigate", () => {
    const opening = prompts.chatOpening("rca is still old", brief(), {
      rca: sampleRca(),
      request,
      failure: null,
    });
    expect(opening).toContain('"rca is still old"');
    expect(opening).toContain("call rca_propose_revision");
    expect(opening).toContain("not to re-investigate");
    expect(opening).toContain("Re-fetch only what may have");
    expect(opening).toContain('"rootCause.kind"');
    // No RCA, nothing to revise.
    expect(prompts.chatOpening("hi", brief(), { rca: null, request, failure: "x" })).not.toContain(
      "rca_propose_revision",
    );
  });

  it("tells a fix to read the Lead's notes between edits", () => {
    expect(prompts.fix(request, investigation(), sampleRca(), fixTime)).toContain(
      "Between edits, call check_lead_messages",
    );
  });
});
