import { JIRA_COMMENT_MAX } from "../../shared/schemas/jira-actions.js";
import type { RcaReport } from "../../shared/schemas/rca.js";
import { MarkdownRcaRenderer } from "./markdown-rca-renderer.js";
import { type FactsBlock, type RcaSectionId, buildRcaDocument } from "./rca-document.js";

/**
 * What a ticket gets, in order. No Evidence (its excerpts can hold log lines and data rows, and a ticket is visible to
 * your whole Jira site), no diffs, no timeline: the full RCA stays in Tracewise.
 */
const JIRA_SECTIONS: readonly RcaSectionId[] = [
  "summary",
  "impact",
  "rootCause",
  "contributingFactors",
  "fix",
  "prevention",
  "openQuestions",
];

const TRUNCATED = "\n\n_(Shortened to fit Jira; the full RCA is in Tracewise.)_";

/**
 * Visitor: the RCA as a Jira comment, in Markdown (Atlassian's v2 MCP server takes Markdown or HTML, not ADF).
 * Same blocks as the Markdown report (DRY); facts become bold-label lines and code (diffs) is left out. Fits
 * {@link JIRA_COMMENT_MAX}: trailing sections go first, then the text is cut.
 */
export class JiraCommentRenderer extends MarkdownRcaRenderer {
  override render(report: RcaReport): string {
    const document = buildRcaDocument(report);
    const header = [`**Tracewise RCA: ${document.title}**`, ...this.renderHeadline(document)].join("\n\n");
    const sections = JIRA_SECTIONS.flatMap((id) =>
      document.sections.filter((section) => section.id === id),
    ).map((section) => this.renderSection(section));
    const fits = (parts: readonly string[]): boolean =>
      [header, ...parts].join("\n\n").length <= JIRA_COMMENT_MAX;
    while (sections.length > 1 && !fits(sections)) sections.pop();
    const body = [header, ...sections].join("\n\n");
    return body.length <= JIRA_COMMENT_MAX
      ? body
      : body.slice(0, JIRA_COMMENT_MAX - TRUNCATED.length).concat(TRUNCATED);
  }

  override visitFacts(block: FactsBlock): string {
    return block.facts.map(([label, value]) => `**${label}:** ${value}`).join("\n");
  }

  override visitCode(): string {
    return "";
  }
}
