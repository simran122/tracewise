import { describe, expect, it } from "vitest";
import { rcaReportSchema } from "../../../src/shared/schemas/rca.js";
import { MarkdownRcaRenderer } from "../../../src/server/reporting/markdown-rca-renderer.js";
import { sampleRca } from "../../support/samples.js";

describe("MarkdownRcaRenderer (Visitor over RCA blocks)", () => {
  const markdown = new MarkdownRcaRenderer().render(sampleRca());

  it("renders every RCA section in the documented order", () => {
    const headings = markdown.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## Summary",
      "## Impact",
      "## Timeline",
      "## Reproduction",
      "## Evidence",
      "## Root cause",
      "## Contributing factors",
      "## Fix (proposed)",
      "## Prevention",
      "## Related",
      "## Ruled out",
      "## Evidence gaps",
      "## Open questions",
    ]);
  });

  it("renders evidence with references and fenced excerpts, and diffs as code", () => {
    expect(markdown).toContain("**E1 · code** · shop-web · `shop-web:src/api/quote.js:6`");
    expect(markdown).toContain("```diff\n-      quantity: line.count,");
    expect(markdown).toContain("| Severity | SEV2 |");
  });

  it("escapes table cells and uses fences longer than any backtick run in content", () => {
    const tricky = new MarkdownRcaRenderer().render(
      sampleRca({
        impact: { environment: "local", affected: "a | b", severity: "sev3" },
        evidence: [{ kind: "log", source: "api", reference: "line 1", excerpt: "has ``` inside" }],
      }),
    );
    expect(tricky).toContain("a \\| b");
    expect(tricky).toContain("````\nhas ``` inside\n````");
  });

  it("leads with the one-sentence root cause, and leaves it out on older RCAs without one", () => {
    expect(markdown).toMatch(/^# .+\n\n\*\*Root cause:\*\* The web client sends `quantity`/);
    const old = sampleRca();
    const rootCause = {
      kind: "found",
      location: old.rootCause.location,
      mechanism: old.rootCause.mechanism,
    } as const;
    const legacy = new MarkdownRcaRenderer().render({ ...old, rootCause });
    expect(legacy).not.toContain("**Root cause:**");
    expect(legacy).toMatch(/^# .+\n\n## Summary/);
  });

  it("says None for empty lists", () => {
    expect(markdown).toMatch(/## Evidence gaps\n\nNone\./);
  });

  it("only renders reports that satisfy the schema", () => {
    expect(rcaReportSchema.safeParse(sampleRca()).success).toBe(true);
  });
});
