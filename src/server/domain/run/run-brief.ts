import { TRIAGE_AGENT_NAME } from "../../../shared/constants.js";
import {
  BRIEF_LIMITS,
  type BriefFact,
  type BriefHypothesis,
  type RunBriefDto,
} from "../../../shared/schemas/brief.js";
import type { RepoFindings, TriagePlan } from "../../../shared/schemas/rca.js";
import { DATA_SOURCE_LABELS } from "../../../shared/schemas/data-source.js";
import type { SourceHealth, SourceState } from "../../../shared/schemas/source-health.js";
import type { EnvironmentProfile } from "../../environment/environment-profile.js";
import { normaliseText } from "../../../shared/text.js";

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Location ("repo:path:line") → the repo it points into. */
const repoOf = (location: string): string => location.split(":")[0] ?? location;

/** How each reachability state reads in a fact (lookup map). */
const HEALTH_TEXT: Readonly<Record<SourceState, (health: SourceHealth) => string>> = {
  reachable: () => "reachable",
  unreachable: (health) => `unreachable (${health.code ?? "no connection"})`,
  failed: (health) => `connect failed: ${health.detail ?? "unknown error"}`,
};

const SEEN_TEXT: Readonly<Record<SourceHealth["seen"], string>> = {
  preflight: "at run start",
  midRun: "during the run",
};

/** Who established source-health facts: the app itself, not an agent. */
const APP = "tracewise";

/**
 * Blackboard curated by the Lead. Agents contribute only through their validated findings; the brief keeps
 * de-duplicated, evidence-backed facts and is the only thing other agents ever see.
 */
export class RunBrief {
  private constructor(private state: RunBriefDto) {}

  static fromTriage(plan: TriagePlan, environment: EnvironmentProfile): RunBrief {
    const constraints = [
      environment.kind === "production"
        ? "Production is read-only: diagnose only, no changes to machines or data (app_request asks the user each time)."
        : `Environment ${environment.kind}: fixes need the user's approval.`,
      "Never read or print secrets, credentials, or .env files.",
    ];
    const brief = new RunBrief({
      environment: environment.kind,
      summary: plan.summary,
      constraints,
      hypotheses: plan.hypotheses.map((statement) => ({ statement, status: "open", note: null })),
      facts: [],
      openQuestions: [],
      crossChecked: false,
    });
    for (const item of plan.initialEvidence) {
      brief.addFact({
        statement: item.excerpt || item.reference,
        evidence: item.reference,
        agent: TRIAGE_AGENT_NAME,
        repoId: null,
        confidence: "medium",
      });
    }
    return brief;
  }

  static restore(dto: RunBriefDto): RunBrief {
    return new RunBrief(dto);
  }

  /** Folds one specialist's validated findings into the brief. */
  absorb(findings: RepoFindings): void {
    if (findings.rootCauseCandidate) {
      this.addFact({
        statement: `Root-cause candidate: ${findings.rootCauseCandidate.mechanism}`,
        evidence: findings.rootCauseCandidate.location,
        agent: findings.specialist,
        repoId: findings.repoId,
        confidence: findings.confidence,
      });
    }
    for (const item of findings.evidence.slice(0, 4)) {
      this.addFact({
        statement: item.excerpt ? `${item.kind}: ${item.excerpt}` : `${item.kind} evidence`,
        evidence: item.reference,
        agent: findings.specialist,
        repoId: findings.repoId,
        confidence: findings.confidence,
      });
    }
    for (const ruled of findings.ruledOut) this.markHypothesis(ruled.hypothesis, "refuted", ruled.how);
    this.state = {
      ...this.state,
      openQuestions: [...new Set([...this.state.openQuestions, ...findings.openQuestions])].slice(
        0,
        BRIEF_LIMITS.questions,
      ),
    };
  }

  /**
   * A cross-check round (each specialist rewrites its findings, about a minute) is worth it only when it can change
   * the answer: root causes in different repos, nobody finding one, or a question another repo's specialist can
   * settle. Questions only you can answer (product decisions) are not a reason: no agent can settle them.
   */
  needsCrossCheck(findings: readonly RepoFindings[]): boolean {
    if (this.state.crossChecked || findings.length < 2) return false;
    const rootRepos = new Set(
      findings.flatMap((f) => (f.rootCauseCandidate ? [repoOf(f.rootCauseCandidate.location)] : [])),
    );
    const askedOthers = findings.some((f) => f.askOtherRepos.length > 0);
    return rootRepos.size !== 1 || askedOthers;
  }

  /**
   * The run's source-health map as facts ("Server (SSH logs) 'Parallel Dev': unreachable (ECONNREFUSED) at run
   * start"), so no agent mistakes a dead connection for a finding. Repeats are dropped by their evidence key.
   */
  recordSourceHealth(entries: readonly SourceHealth[]): void {
    for (const health of entries) {
      const skipped = health.skipped ? "; the user continued without it" : "";
      const hint = health.networkHint ? ` (${health.networkHint})` : "";
      this.addFact({
        statement: `${DATA_SOURCE_LABELS[health.kind]} '${health.name}': ${HEALTH_TEXT[health.state](health)} ${SEEN_TEXT[health.seen]}${skipped}${hint}.`,
        evidence: `source-health:${health.sourceId}:${health.seen}:${health.state}${health.skipped ? ":skipped" : ""}`,
        agent: APP,
        repoId: null,
        confidence: "high",
      });
    }
  }

  addOpenQuestion(question: string): void {
    const clipped = clip(question, BRIEF_LIMITS.statement);
    if (this.state.openQuestions.some((q) => normaliseText(q) === normaliseText(clipped))) return;
    this.state = {
      ...this.state,
      openQuestions: [...this.state.openQuestions, clipped].slice(0, BRIEF_LIMITS.questions),
    };
  }

  markCrossChecked(): void {
    this.state = { ...this.state, crossChecked: true };
  }

  /** Facts contributed by agents other than `agent` in `repoId` — what a cross-check needs to see. */
  factsFromOthers(repoId: string): BriefFact[] {
    return this.state.facts.filter((fact) => fact.source.repoId !== repoId);
  }

  toDto(): RunBriefDto {
    return this.state;
  }

  private addFact(input: {
    statement: string;
    evidence: string;
    agent: string;
    repoId: string | null;
    confidence: BriefFact["confidence"];
  }): void {
    const statement = clip(input.statement, BRIEF_LIMITS.statement);
    const duplicate = this.state.facts.some(
      (fact) =>
        normaliseText(fact.statement) === normaliseText(statement) || fact.evidence === input.evidence,
    );
    if (duplicate || this.state.facts.length >= BRIEF_LIMITS.facts) return;
    const fact: BriefFact = {
      id: `F${this.state.facts.length + 1}`,
      statement,
      evidence: clip(input.evidence, BRIEF_LIMITS.evidence),
      source: { agent: input.agent, repoId: input.repoId },
      confidence: input.confidence,
    };
    this.state = { ...this.state, facts: [...this.state.facts, fact] };
  }

  private markHypothesis(statement: string, status: BriefHypothesis["status"], note: string): void {
    const target = normaliseText(statement);
    const hypotheses = this.state.hypotheses.map((h) =>
      normaliseText(h.statement) === target || target.includes(normaliseText(h.statement))
        ? { ...h, status, note: clip(note, BRIEF_LIMITS.statement) }
        : h,
    );
    this.state = { ...this.state, hypotheses };
  }
}
