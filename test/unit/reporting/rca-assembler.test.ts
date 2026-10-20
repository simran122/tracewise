import { describe, expect, it } from "vitest";
import { assembleRca } from "../../../src/server/reporting/rca-assembler.js";
import { rcaReportSchema } from "../../../src/shared/schemas/rca.js";
import { sampleFindings, sampleRcaNarrative, sampleTriagePlan } from "../../support/samples.js";

const web = {
  ...sampleFindings("shop-web", "dbg-frontend-debugger"),
  evidence: [
    {
      kind: "browser" as const,
      source: "shop-web",
      reference: "console",
      excerpt: "TypeError: null.toFixed",
    },
    {
      kind: "code" as const,
      source: "shop-web",
      reference: "shop-web:src/api/quote.js:6",
      excerpt: "quantity",
    },
  ],
  ruledOut: [{ hypothesis: "Pricing arithmetic bug", how: "calculateTotal is right for valid input" }],
  openQuestions: ["Should an empty cart return 0 or 400?"],
};
const api = {
  ...sampleFindings("shop-api", "dbg-api-debugger"),
  evidence: [
    // The same observation reported by both sides appears once.
    {
      kind: "code" as const,
      source: "shop-web",
      reference: "shop-web:src/api/quote.js:6",
      excerpt: "quantity",
    },
    {
      kind: "code" as const,
      source: "shop-api",
      reference: "shop-api:src/server.js:12",
      excerpt: "item.qty",
    },
  ],
  ruledOut: [{ hypothesis: "pricing arithmetic BUG", how: "same as web" }],
  openQuestions: ["should an empty cart return 0 or 400?", "Reject unknown fields?"],
};

describe("assembleRca", () => {
  it("keeps the Lead's narrative and adds the checked evidence, ruled-out, questions and gaps in code", () => {
    const rca = assembleRca(
      sampleRcaNarrative({
        ruledOut: [{ hypothesis: "Proxy rewrites the body", how: "The proxy forwards bytes unchanged" }],
        evidenceGaps: ["No production logs"],
        openQuestions: ["Was this ever released?"],
      }),
      {
        triage: sampleTriagePlan({
          initialEvidence: [
            { kind: "browser", source: "Chrome", reference: "console", excerpt: "TypeError: null.toFixed" },
          ],
        }),
        findings: [web, api],
        failed: [{ repoId: "shop-worker", specialist: "dbg-debugger", failure: "Session timed out" }],
      },
    );

    expect(rcaReportSchema.parse(rca)).toEqual(rca);
    expect(rca.title).toBe(sampleRcaNarrative().title);
    expect(rca.evidence.map((item) => `${item.kind} ${item.reference}`)).toEqual([
      "browser console",
      "code shop-web:src/api/quote.js:6",
      "code shop-api:src/server.js:12",
    ]);
    expect(rca.ruledOut.map((item) => item.hypothesis)).toEqual([
      "Proxy rewrites the body",
      "Pricing arithmetic bug",
    ]);
    expect(rca.openQuestions).toEqual([
      "Was this ever released?",
      "Should an empty cart return 0 or 400?",
      "Reject unknown fields?",
    ]);
    expect(rca.evidenceGaps).toEqual([
      "No production logs",
      "shop-worker (dbg-debugger) investigation failed: Session timed out",
    ]);
    expect(rca.related).toEqual([]);
    expect(rca.fix.changes).toEqual([{ repoId: "shop-web", kind: "code", description: "Rename to qty" }]);
  });

  it("merges near-duplicate open questions from the Lead and the specialists", () => {
    const rca = assembleRca(
      {
        ...sampleRcaNarrative(),
        openQuestions: [
          "Should dev get a Coroot agent so its logs, restarts and OOM kills can be seen without SSH?",
        ],
      },
      {
        triage: sampleTriagePlan(),
        findings: [
          {
            ...sampleFindings("shop-api", "dbg-api-debugger"),
            openQuestions: [
              "Should dev get a Coroot or node-exporter agent so that restarts and OOM kills can be seen without SSH?",
              "Which db index does the dev REDIS_URL use?",
            ],
          },
        ],
        failed: [],
      },
    );
    expect(rca.openQuestions).toEqual([
      "Should dev get a Coroot or node-exporter agent so that restarts and OOM kills can be seen without SSH?",
      "Which db index does the dev REDIS_URL use?",
    ]);
  });

  it("keeps at most 40 evidence items, the specialists' first", () => {
    const many = {
      ...web,
      evidence: Array.from({ length: 30 }, (_, index) => ({
        kind: "log" as const,
        source: "shop-web",
        reference: `line ${String(index)}`,
        excerpt: "x",
      })),
    };
    const rca = assembleRca(sampleRcaNarrative(), {
      triage: sampleTriagePlan(),
      findings: [
        many,
        {
          ...many,
          repoId: "shop-api",
          evidence: many.evidence.map((e) => ({ ...e, source: "shop-api", reference: `api ${e.reference}` })),
        },
      ],
      failed: [],
    });
    expect(rca.evidence).toHaveLength(40);
  });
});
