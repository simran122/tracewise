import type { RcaReport } from "../../shared/schemas/rca.js";
import {
  type CodeBlock,
  type EvidenceBlock,
  type FactsBlock,
  type ListBlock,
  type ParagraphBlock,
  type RcaBlockVisitor,
  type RcaDocument,
  type RcaSection,
  buildRcaDocument,
} from "./rca-document.js";

const longestBacktickRun = (text: string): number =>
  Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));

/** Fence that cannot be closed by content inside it. */
const fenced = (code: string, language: string): string => {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `${fence}${language}\n${code}\n${fence}`;
};

const escapeCell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ");

/** Visitor: renders RCA blocks as GitHub-flavoured Markdown. */
export class MarkdownRcaRenderer implements RcaBlockVisitor<string> {
  render(report: RcaReport): string {
    const document = buildRcaDocument(report);
    return [
      `# ${document.title}`,
      ...this.renderHeadline(document),
      ...document.sections.map((section) => this.renderSection(section)),
    ]
      .join("\n\n")
      .concat("\n");
  }

  /** The one-sentence root cause, right under the title (nothing on older RCAs without one). */
  protected renderHeadline(document: RcaDocument): string[] {
    return document.headline ? [`**Root cause:** ${document.headline}`] : [];
  }

  protected renderSection(section: RcaSection): string {
    const blocks = section.blocks.map((block) => block.accept(this)).filter((text) => text !== "");
    return `## ${section.title}\n\n${blocks.join("\n\n")}`;
  }

  visitParagraph(block: ParagraphBlock): string {
    return block.text;
  }

  visitFacts(block: FactsBlock): string {
    const rows = block.facts.map(([label, value]) => `| ${escapeCell(label)} | ${escapeCell(value)} |`);
    return ["| | |", "|---|---|", ...rows].join("\n");
  }

  visitList(block: ListBlock): string {
    return block.items.map((item, index) => `${block.ordered ? `${index + 1}.` : "-"} ${item}`).join("\n");
  }

  visitEvidence(block: EvidenceBlock): string {
    return block.items
      .map((item, index) => {
        const when = item.observedAt ? ` · ${item.observedAt}` : "";
        const header = `**E${index + 1} · ${item.kind}** · ${item.source} · \`${item.reference}\`${when}`;
        return item.excerpt ? `${header}\n\n${fenced(item.excerpt, "")}` : header;
      })
      .join("\n\n");
  }

  visitCode(block: CodeBlock): string {
    return fenced(block.code, block.language);
  }
}
