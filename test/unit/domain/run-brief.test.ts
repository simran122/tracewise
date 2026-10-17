import { describe, expect, it } from "vitest";
import { RunBrief } from "../../../src/server/domain/run/run-brief.js";
import { profile } from "../../support/permissions.js";
import { sampleFindings, sampleTriagePlan } from "../../support/samples.js";

const brief = (): RunBrief =>
  RunBrief.fromTriage(
    sampleTriagePlan({
      hypotheses: ["Request payload does not match the API contract", "Pricing arithmetic bug"],
      initialEvidence: [
        {
          kind: "code",
          source: "shop-web",
          reference: "shop-web:src/api/quote.js:6",
          excerpt: "quantity: line.count",
        },
      ],
    }),
    profile(),
  );

describe("RunBrief", () => {
  it("starts from triage with constraints, open hypotheses and initial evidence", () => {
    const dto = brief().toDto();
    expect(dto.hypotheses.every((h) => h.status === "open")).toBe(true);
    expect(dto.facts).toEqual([
      expect.objectContaining({
        id: "F1",
        evidence: "shop-web:src/api/quote.js:6",
        source: { agent: "dbg-triage", repoId: null },
      }),
    ]);
    expect(dto.constraints.join(" ")).toContain("secrets");
  });

  it("puts production read-only rules into the constraints", () => {
    const prod = RunBrief.fromTriage(sampleTriagePlan(), profile({ kind: "production" }));
    expect(prod.toDto().constraints[0]).toContain("read-only");
  });

  it("absorbs findings as evidence-backed facts, de-duplicated and attributed", () => {
    const subject = brief();
    const findings = sampleFindings("shop-api", "dbg-api-debugger");
    subject.absorb(findings);
    subject.absorb(findings);
    const facts = subject.toDto().facts;
    expect(facts.filter((f) => f.source.repoId === "shop-api")).toHaveLength(1);
    expect(facts.at(-1)).toMatchObject({
      source: { agent: "dbg-api-debugger", repoId: "shop-api" },
      confidence: "high",
    });
  });

  it("marks hypotheses refuted from ruledOut and collects open questions", () => {
    const subject = brief();
    subject.absorb({
      ...sampleFindings("shop-api", "dbg-api-debugger"),
      ruledOut: [{ hypothesis: "Pricing arithmetic bug", how: "calculateTotal is correct for valid input" }],
      openQuestions: ["Did the refactor rename qty?"],
    });
    const dto = subject.toDto();
    expect(dto.hypotheses.find((h) => h.statement === "Pricing arithmetic bug")).toMatchObject({
      status: "refuted",
    });
    expect(dto.openQuestions).toEqual(["Did the refactor rename qty?"]);
  });

  it("decides when a cross-check is worth it", () => {
    const web = sampleFindings("shop-web", "dbg-frontend-debugger");
    const api = sampleFindings("shop-api", "dbg-api-debugger");
    const sameRepo = {
      ...api,
      rootCauseCandidate: { location: "shop-web:src/api/quote.js:6", mechanism: "x" },
    };

    expect(brief().needsCrossCheck([web])).toBe(false);
    // Root causes in different repos: they must be reconciled.
    expect(brief().needsCrossCheck([web, api])).toBe(true);
    expect(brief().needsCrossCheck([web, sameRepo])).toBe(false);
    // One found the cause, the other found nothing wrong in its repo: nothing to reconcile.
    expect(brief().needsCrossCheck([web, { ...api, rootCauseCandidate: null }])).toBe(false);
    // Nobody found a cause: the other repos' facts may help.
    expect(
      brief().needsCrossCheck([
        { ...web, rootCauseCandidate: null },
        { ...api, rootCauseCandidate: null },
      ]),
    ).toBe(true);
    // A question another repo's specialist can settle is worth a round…
    expect(brief().needsCrossCheck([web, { ...sameRepo, askOtherRepos: ["Does shop-web send qty?"] }])).toBe(
      true,
    );
    // …a question only you can answer (2026-10-17's run: "should an empty cart return 0?") is not.
    const withUserQuestion = brief();
    withUserQuestion.addOpenQuestion("Should an empty cart return 0 or 400?");
    expect(
      withUserQuestion.needsCrossCheck([web, { ...sameRepo, openQuestions: ["Empty cart: 0 or 400?"] }]),
    ).toBe(false);

    const checked = brief();
    checked.markCrossChecked();
    expect(checked.needsCrossCheck([web, api])).toBe(false);
  });

  it("shows an agent only the facts from other repos", () => {
    const subject = brief();
    subject.absorb(sampleFindings("shop-web", "dbg-frontend-debugger"));
    subject.absorb(sampleFindings("shop-api", "dbg-api-debugger"));
    expect(subject.factsFromOthers("shop-web").every((f) => f.source.repoId !== "shop-web")).toBe(true);
    expect(subject.factsFromOthers("shop-web").some((f) => f.source.repoId === "shop-api")).toBe(true);
  });

  it("caps facts so the brief stays small", () => {
    const subject = brief();
    for (let i = 0; i < 40; i++) {
      subject.absorb({
        ...sampleFindings(`repo-${i}`, "dbg-debugger"),
        rootCauseCandidate: { location: `repo-${i}:a.js:${i}`, mechanism: `cause ${i}` },
        evidence: [],
      });
    }
    expect(subject.toDto().facts.length).toBeLessThanOrEqual(24);
  });
});
