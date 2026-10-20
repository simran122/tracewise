import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toCliJsonSchema } from "../../../src/server/claude/json-schema.js";
import {
  codeChanges,
  fixBlockReason,
  parseCodeLocation,
  rcaNarrativeSchema,
  rcaReportSchema,
  repoFindingsOutputSchema,
  soloRcaOutputSchema,
  withSourceKinds,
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

describe("RCA contracts: an inconclusive RCA, and fix change kinds", () => {
  const inconclusive = () =>
    sampleRcaNarrative({
      title: "Inconclusive: dev health sweep blocked by an unreachable server",
      rootCause: {
        kind: "inconclusive",
        location: "unknown",
        mechanism: "The dev server's logs could not be read: SSH was unreachable (ECONNREFUSED).",
        summary: "Couldn't conclude: the dev server was unreachable from this Mac (VPN off?).",
      },
      confidence: "low",
      fix: {
        status: "none",
        changes: [{ repoId: "shop-web", kind: "none", description: "Nothing to change" }],
        verification: [],
      },
    });

  it("lets the agents say they couldn't find the root cause, and requires them to say which", () => {
    expect(rcaNarrativeSchema.safeParse(inconclusive()).success).toBe(true);
    const narrative = sampleRcaNarrative();
    const withoutKind = {
      location: narrative.rootCause.location,
      mechanism: narrative.rootCause.mechanism,
      summary: narrative.rootCause.summary,
    };
    expect(rcaNarrativeSchema.safeParse({ ...narrative, rootCause: withoutKind }).success).toBe(false);
    for (const schema of [rcaNarrativeSchema, soloRcaOutputSchema]) {
      expect(property(toCliJsonSchema(schema), "rootCause").required).toContain("kind");
    }
  });

  it("requires a kind on each fix change from the agents, and defaults stored ones to found / code", () => {
    const narrative = sampleRcaNarrative();
    const changes = [{ repoId: "shop-web", description: "Rename to qty" }];
    expect(rcaNarrativeSchema.safeParse({ ...narrative, fix: { ...narrative.fix, changes } }).success).toBe(
      false,
    );
    const rca = sampleRca();
    const stored = rcaReportSchema.parse({
      ...rca,
      rootCause: { location: rca.rootCause.location, mechanism: rca.rootCause.mechanism },
      fix: { ...rca.fix, changes: [{ repoId: "shop-web", description: "Rename to qty" }] },
    });
    expect(stored.rootCause.kind).toBe("found");
    expect(stored.fix.changes[0]?.kind).toBe("code");
  });

  it("blocks Fix it for an inconclusive or low-confidence RCA, and when nothing is a code change", () => {
    expect(fixBlockReason(sampleRca())).toBeNull();
    expect(fixBlockReason(sampleRca({ rootCause: { ...sampleRca().rootCause, kind: "inconclusive" } }))).toBe(
      "The RCA is inconclusive: find the root cause first.",
    );
    expect(fixBlockReason(sampleRca({ confidence: "low" }))).toBe(
      "Low-confidence RCA: confirm the root cause first.",
    );
    const operational = sampleRca({
      fix: {
        status: "proposed",
        changes: [{ repoId: "shop-web", kind: "operational", description: "Turn the VPN on" }],
        verification: [],
      },
    });
    expect(fixBlockReason(operational)).toBe("This RCA proposes no code change to apply.");
    expect(codeChanges(operational)).toEqual([]);
  });
});

describe("root-cause location: a code location or nothing", () => {
  it.each([
    ["shop-api:src/server.js:12", { repoId: "shop-api", path: "src/server.js", line: "12" }],
    [
      "parallels-b-v2-0:src/database/redis.ts",
      { repoId: "parallels-b-v2-0", path: "src/database/redis.ts", line: null },
    ],
    ["shop-web:src/api/quote.js:6-9", { repoId: "shop-web", path: "src/api/quote.js", line: "6-9" }],
  ])("parses %s", (location, parts) => {
    expect(parseCodeLocation(location)).toEqual(parts);
  });

  it.each([
    "parallels-b-v2-0:operational — prl-dev-1 (138.197.30.43) sshd/firewall on :22 (not in source code)",
    "unknown",
    "",
    "src/server.js:12 in shop-api",
  ])("doesn't take %j for a code location", (location) => {
    expect(parseCodeLocation(location)).toBeNull();
  });

  it('accepts "" for a cause that isn\'t in code, stored and from agents', () => {
    const rca = sampleRca();
    expect(rcaReportSchema.safeParse({ ...rca, rootCause: { ...rca.rootCause, location: "" } }).success).toBe(
      true,
    );
    const narrative = sampleRcaNarrative();
    expect(
      rcaNarrativeSchema.safeParse({ ...narrative, rootCause: { ...narrative.rootCause, location: "" } })
        .success,
    ).toBe(true);
  });
});

describe("evidence kind from its data source", () => {
  const item = (kind: "other" | "log", dataSourceId?: string) => ({
    kind,
    source: "x",
    reference: "r",
    excerpt: "e",
    ...(dataSourceId ? { dataSourceId } : {}),
  });
  const kinds = new Map([
    ["dev-redis", "redis"],
    ["dev-host", "server"],
    ["dev-db", "mongodb"],
    ["dev-coroot", "coroot"],
  ] as const);

  it("replaces 'other' with the source's kind and leaves the rest alone", () => {
    const out = withSourceKinds(
      [
        item("other", "dev-redis"),
        item("other", "dev-host"),
        item("other", "dev-db"),
        item("other", "dev-coroot"),
        item("other", "not-a-source"),
        item("other"),
        item("log", "dev-redis"),
      ],
      kinds,
    );
    expect(out.map((e) => e.kind)).toEqual(["cache", "log", "query", "metric", "other", "other", "log"]);
  });
});
