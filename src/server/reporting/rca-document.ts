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

export type RcaSectionId =
  | "summary"
  | "impact"
  | "timeline"
  | "reproduction"
  | "evidence"
  | "rootCause"
  | "contributingFactors"
  | "fix"
  | "prevention"
  | "related"
  | "ruledOut"
  | "evidenceGaps"
  | "openQuestions";

export interface RcaSection {
  /** Which part of the RCA this is, so a renderer can pick sections without matching titles. */
  readonly id: RcaSectionId;
  readonly title: string;
  readonly blocks: readonly RcaBlock[];
}

export interface RcaDocument {
  readonly title: string;
  /** The root cause in one sentence, read before anything else; absent on RCAs from before it existed. */
  readonly headline: string | null;
  readonly sections: readonly RcaSection[];
}

const listOrNone = (items: readonly string[], ordered = false): RcaBlock =>
  items.length > 0 ? new ListBlock(items, ordered) : new ParagraphBlock("None.");

/** Section order and content mirror PLAN §8b. */
export const buildRcaDocument = (report: RcaReport): RcaDocument => ({
  title: report.title,
  headline: report.rootCause.summary ?? null,
  sections: [
    { id: "summary", title: "Summary", blocks: [new ParagraphBlock(report.summary)] },
    {
      id: "impact",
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
      id: "timeline",
      title: "Timeline",
      blocks: [
        listOrNone(report.timeline.map((entry) => (entry.at ? `${entry.at} — ${entry.event}` : entry.event))),
      ],
    },
    {
      id: "reproduction",
      title: "Reproduction",
      blocks: [
        listOrNone(report.reproduction.steps, true),
        ...(report.reproduction.notes ? [new ParagraphBlock(report.reproduction.notes)] : []),
      ],
    },
    { id: "evidence", title: "Evidence", blocks: [new EvidenceBlock(report.evidence)] },
    {
      id: "rootCause",
      title: "Root cause",
      blocks: [
        new FactsBlock([["Location", report.rootCause.location || "Not in code"]]),
        new ParagraphBlock(report.rootCause.mechanism),
      ],
    },
    {
      id: "contributingFactors",
      title: "Contributing factors",
      blocks: [listOrNone(report.contributingFactors)],
    },
    {
      id: "fix",
      title: `Fix (${report.fix.status})`,
      blocks: [
        ...report.fix.changes.flatMap((change) => [
          new ParagraphBlock(`**${change.repoId}** — ${change.description}`),
          ...(change.diff ? [new CodeBlock(change.diff, "diff", change.repoId)] : []),
        ]),
        ...(report.fix.verification.length > 0 ? [new ListBlock(report.fix.verification, true)] : []),
      ],
    },
    { id: "prevention", title: "Prevention", blocks: [listOrNone(report.prevention)] },
    { id: "related", title: "Related", blocks: [listOrNone(report.related)] },
    {
      id: "ruledOut",
      title: "Ruled out",
      blocks: [listOrNone(report.ruledOut.map((item) => `${item.hypothesis} — ${item.how}`))],
    },
    { id: "evidenceGaps", title: "Evidence gaps", blocks: [listOrNone(report.evidenceGaps)] },
    { id: "openQuestions", title: "Open questions", blocks: [listOrNone(report.openQuestions)] },
  ],
});
