import { describe, expect, it } from "vitest";
import { toCliJsonSchema } from "../../../src/server/claude/json-schema.js";
import { SPECIALIST_NAMES, TRIAGE_AGENT_NAME } from "../../../src/shared/constants.js";
import { rcaReportSchema, repoFindingsSchema, triagePlanSchema } from "../../../src/shared/schemas/rca.js";
import { AgentCatalog } from "../../../src/server/agents/agent-catalog.js";
import { DEBUGGING_PROTOCOL } from "../../../src/server/agents/protocol.js";

describe("AgentCatalog", () => {
  const definitions = new AgentCatalog().definitions("opus", ["mcp__dbg-data__logs_query"]);

  it("defines triage and all 8 specialists with the shared protocol and model", () => {
    expect(Object.keys(definitions).sort()).toEqual([TRIAGE_AGENT_NAME, ...SPECIALIST_NAMES].sort());
    for (const definition of Object.values(definitions)) {
      expect(definition.prompt).toContain(DEBUGGING_PROTOCOL);
      expect(definition.model).toBe("opus");
      expect(definition.tools).toContain("mcp__dbg-data__logs_query");
    }
  });

  it("does not give triage write tools", () => {
    expect(definitions[TRIAGE_AGENT_NAME]?.tools).not.toContain("Edit");
    expect(definitions[TRIAGE_AGENT_NAME]?.tools).not.toContain("Write");
  });
});

describe("structured output schemas", () => {
  it.each([
    ["TriagePlan", triagePlanSchema],
    ["RepoFindings", repoFindingsSchema],
    ["RcaReport", rcaReportSchema],
  ])("%s converts to a strict draft-07 JSON Schema the CLI accepts", (_name, schema) => {
    const json = toCliJsonSchema(schema) as {
      type: string;
      additionalProperties: boolean;
      required: string[];
    };
    expect(json).not.toHaveProperty("$schema");
    expect(JSON.stringify(json)).not.toContain("2020-12");
    expect(json.type).toBe("object");
    expect(json.additionalProperties).toBe(false);
    expect(json.required.length).toBeGreaterThan(0);
  });
});
