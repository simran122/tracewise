import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toCliJsonSchema } from "../../../src/server/claude/json-schema.js";
import {
  rcaNarrativeSchema,
  rcaReportSchema,
  repoFindingsOutputSchema,
  soloRcaOutputSchema,
} from "../../../src/shared/schemas/rca.js";
import { sampleRca, sampleRcaNarrative } from "../../support/samples.js";

/** A JSON Schema object node: its properties and which are required. */
const node = z.object({
  properties: z.record(z.string(), z.unknown()).default({}),
  required: z.array(z.string()).default([]),
  items: z.unknown().optional(),
});
const property = (schema: unknown, name: string): z.infer<typeof node> =>
  node.parse(node.parse(schema).properties[name]);

describe("RCA contracts: one-sentence root cause and evidence data source", () => {
  it("requires rootCause.summary (at most 200 characters) from the agents that write an RCA", () => {
    const narrative = sampleRcaNarrative();
    const withoutSummary = {
      location: narrative.rootCause.location,
      mechanism: narrative.rootCause.mechanism,
    };
    expect(rcaNarrativeSchema.safeParse(narrative).success).toBe(true);
    expect(rcaNarrativeSchema.safeParse({ ...narrative, rootCause: withoutSummary }).success).toBe(false);
    expect(
      rcaNarrativeSchema.safeParse({
        ...narrative,
        rootCause: { ...narrative.rootCause, summary: "x".repeat(201) },
      }).success,
    ).toBe(false);
    for (const schema of [rcaNarrativeSchema, soloRcaOutputSchema]) {
      expect(property(toCliJsonSchema(schema), "rootCause").required).toContain("summary");
    }
  });

  it("still loads stored RCAs from before the summary and data source existed", () => {
    const rca = sampleRca();
    const rootCause = { location: rca.rootCause.location, mechanism: rca.rootCause.mechanism };
    expect(rcaReportSchema.safeParse({ ...rca, rootCause }).success).toBe(true);
  });

  it("lets evidence name the data source it came from, optionally", () => {
    const evidence = { kind: "query", source: "orders-db", reference: "find orders", excerpt: "[]" } as const;
    const findings = {
      repoId: "shop-api",
      specialist: "dbg-database-debugger",
      rootCauseCandidate: null,
      confidence: "low",
      summary: "No rows",
      evidence: [evidence, { ...evidence, reference: "count", dataSourceId: "orders-db" }],
      proposedFix: null,
      ruledOut: [],
      openQuestions: [],
      askOtherRepos: [],
    };
    expect(repoFindingsOutputSchema.safeParse(findings).success).toBe(true);
    const item = node.parse(property(toCliJsonSchema(repoFindingsOutputSchema), "evidence").items);
    expect(Object.keys(item.properties)).toContain("dataSourceId");
    expect(item.required).not.toContain("dataSourceId");
  });
});
