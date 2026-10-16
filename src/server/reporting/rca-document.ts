import type { EvidenceItem, RcaReport } from "../../shared/schemas/rca.js";

/**
 * RCA as a renderer-neutral document. Built once from the report (DRY); rendered by visitors
 * (Markdown now; Slack blocks and Jira ADF later) without any renderer knowing the RCA schema.
 */
export interface RcaBlockVisitor<TResult> {
  visitParagraph(block: ParagraphBlock): TResult;
  visitFacts(block: FactsBlock): TResult;
  visitList(block: ListBlock): TResult;
  visitEvidence(block: EvidenceBlock): TResult;
  visitCode(block: CodeBlock): TResult;
}

export abstract class RcaBlock {
  abstract accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult;
}

export class ParagraphBlock extends RcaBlock {
  constructor(readonly text: string) {
    super();
  }

  accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult {
    return visitor.visitParagraph(this);
  }
}

export class FactsBlock extends RcaBlock {
  constructor(readonly facts: readonly (readonly [label: string, value: string])[]) {
    super();
  }

  accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult {
    return visitor.visitFacts(this);
  }
}

export class ListBlock extends RcaBlock {
  constructor(
    readonly items: readonly string[],
    readonly ordered: boolean,
  ) {
    super();
  }

  accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult {
    return visitor.visitList(this);
  }
}

export class EvidenceBlock extends RcaBlock {
  constructor(readonly items: readonly EvidenceItem[]) {
    super();
  }

  accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult {
    return visitor.visitEvidence(this);
  }
}

export class CodeBlock extends RcaBlock {
  constructor(
    readonly code: string,
    readonly language: string,
    readonly caption: string,
  ) {
    super();
  }

  accept<TResult>(visitor: RcaBlockVisitor<TResult>): TResult {
    return visitor.visitCode(this);
  }
}

export interface RcaSection {
  readonly title: string;
  readonly blocks: readonly RcaBlock[];
}

export interface RcaDocument {
  readonly title: string;
  readonly sections: readonly RcaSection[];
}

const listOrNone = (items: readonly string[], ordered = false): RcaBlock =>
  items.length > 0 ? new ListBlock(items, ordered) : new ParagraphBlock("None.");

/** Section order and content mirror PLAN §8b. */
export const buildRcaDocument = (report: RcaReport): RcaDocument => ({
  title: report.title,
  sections: [
    { title: "Summary", blocks: [new ParagraphBlock(report.summary)] },
    {
      title: "Impact",
      blocks: [
        new FactsBlock([
          ["Environment", report.impact.environment],
          ["Severity", report.impact.severity.toUpperCase()],
          ["Affected", report.impact.affected],
          ["Since", report.impact.since ?? "Unknown"],
          ["Confidence", report.confidence],
        ]),
      ],
    },
    {
      title: "Timeline",
      blocks: [
        listOrNone(report.timeline.map((entry) => (entry.at ? `${entry.at} — ${entry.event}` : entry.event))),
      ],
    },
    {
      title: "Reproduction",
      blocks: [
        listOrNone(report.reproduction.steps, true),
        ...(report.reproduction.notes ? [new ParagraphBlock(report.reproduction.notes)] : []),
      ],
    },
    { title: "Evidence", blocks: [new EvidenceBlock(report.evidence)] },
    {
      title: "Root cause",
      blocks: [
        new FactsBlock([["Location", report.rootCause.location]]),
        new ParagraphBlock(report.rootCause.mechanism),
      ],
    },
    { title: "Contributing factors", blocks: [listOrNone(report.contributingFactors)] },
    {
      title: `Fix (${report.fix.status})`,
      blocks: [
        ...report.fix.changes.flatMap((change) => [
          new ParagraphBlock(`**${change.repoId}** — ${change.description}`),
          ...(change.diff ? [new CodeBlock(change.diff, "diff", change.repoId)] : []),
        ]),
        ...(report.fix.verification.length > 0 ? [new ListBlock(report.fix.verification, true)] : []),
      ],
    },
    { title: "Prevention", blocks: [listOrNone(report.prevention)] },
    { title: "Related", blocks: [listOrNone(report.related)] },
    {
      title: "Ruled out",
      blocks: [listOrNone(report.ruledOut.map((item) => `${item.hypothesis} — ${item.how}`))],
    },
    { title: "Evidence gaps", blocks: [listOrNone(report.evidenceGaps)] },
    { title: "Open questions", blocks: [listOrNone(report.openQuestions)] },
  ],
});
