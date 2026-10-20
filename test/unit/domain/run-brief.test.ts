import { describe, expect, it } from "vitest";
import { RunBrief } from "../../../src/server/domain/run/run-brief.js";
import { runBriefSchema } from "../../../src/shared/schemas/brief.js";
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
    // Nobody found a cause: no candidate in code to reconcile (run 97dbc07c's round only re-checked settled things).
    expect(
      brief().needsCrossCheck([
        { ...web, rootCauseCandidate: null },
        { ...api, rootCauseCandidate: null, askOtherRepos: ["Is the dev host up?"] },
      ]),
    ).toBe(false);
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

  it("merges repeats of one check into one fact, by source and check, not by wording (run 97dbc07c)", () => {
    const subject = brief();
    subject.recordSourceHealth([
      {
        sourceId: "parallel-dev",
        name: "Parallel Dev",
        kind: "server",
        state: "unreachable",
        code: "ECONNREFUSED",
        detail: null,
        networkHint: null,
        seen: "preflight",
        skipped: true,
      },
      // Seen again later in the run: the same failure.
      {
        sourceId: "parallel-dev",
        name: "Parallel Dev",
        kind: "server",
        state: "unreachable",
        code: "ECONNREFUSED",
        detail: null,
        networkHint: null,
        seen: "midRun",
        skipped: false,
      },
    ]);
    const refused = (excerpt: string, reference: string) => ({
      ...sampleFindings("shop-api", "dbg-api-debugger"),
      rootCauseCandidate: null,
      confidence: "high" as const,
      evidence: [
        { kind: "log" as const, source: "server", dataSourceId: "parallel-dev", reference, excerpt },
      ],
    });
    subject.absorb(refused("connect ECONNREFUSED 10.8.0.1:22", "server_logs parallel-dev 06:31"));
    subject.absorb(
      refused("SOURCE_UNREACHABLE (ECONNREFUSED): Couldn't reach Parallel Dev", "server_diagnose"),
    );
    const facts = subject.toDto().facts.filter((f) => f.statement.includes("ECONNREFUSED"));
    expect(facts).toHaveLength(1);
    // Different checks of the same source stay separate facts.
    subject.absorb(refused("disk 91% full", "server_diagnose disk"));
    expect(subject.toDto().facts.some((f) => f.statement.includes("disk 91% full"))).toBe(true);
  });

  it("dedupes open questions that ask the same thing in other words", () => {
    const subject = brief();
    subject.addOpenQuestion("Is the VPN on?");
    subject.addOpenQuestion("is the vpn ON");
    subject.absorb({
      ...sampleFindings("shop-api", "dbg-api-debugger"),
      openQuestions: ["Is the VPN (WireGuard) on?", "Should an empty cart return 0?"],
    });
    expect(subject.toDto().openQuestions).toEqual([
      "Is the VPN (WireGuard) on?",
      "Should an empty cart return 0?",
    ]);
  });

  it("keeps 'Already checked' lines deduped by check and capped, newest last", () => {
    const subject = brief();
    const check = (n: number, result = `result ${String(n)}`) => ({
      key: `k${String(n)}`,
      source: "orders-db",
      check: `pg_query ${String(n)}`,
      at: "2026-10-16T10:00:00.000Z",
      result,
    });
    subject.recordChecks([check(1), check(2)]);
    subject.recordChecks([check(1, "newer result")]);
    expect(subject.toDto().checked.map((c) => [c.key, c.result])).toEqual([
      ["k2", "result 2"],
      ["k1", "newer result"],
    ]);
    subject.recordChecks(Array.from({ length: 20 }, (_, i) => check(i + 10)));
    expect(subject.toDto().checked).toHaveLength(12);
    expect(subject.toDto().checked.at(-1)?.key).toBe("k29");
  });

  it("keeps the chat's conclusions, deduped, and restores briefs stored before them", () => {
    const subject = brief();
    subject.addChatNote({
      at: "2026-10-16T10:00:00.000Z",
      asked: "Worst error?",
      concluded: "TikTok 40100 bursts",
    });
    subject.addChatNote({
      at: "2026-10-16T10:01:00.000Z",
      asked: "Again?",
      concluded: "tiktok 40100  bursts",
    });
    expect(subject.toDto().chatNotes).toHaveLength(1);
    // A brief stored before the ledger: no "checked" or "chatNotes".
    const old: Record<string, unknown> = { ...brief().toDto() };
    delete old["checked"];
    delete old["chatNotes"];
    const restored = RunBrief.restore(runBriefSchema.parse(old));
    expect(restored.toDto()).toMatchObject({ checked: [], chatNotes: [] });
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
