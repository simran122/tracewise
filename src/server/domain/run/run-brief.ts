import { TRIAGE_AGENT_NAME } from "../../../shared/constants.js";
import {
  BRIEF_LIMITS,
  type BriefChatNote,
  type BriefCheck,
  type BriefFact,
  type BriefHypothesis,
  type RunBriefDto,
} from "../../../shared/schemas/brief.js";
import type { EvidenceItem, RepoFindings, TriagePlan } from "../../../shared/schemas/rca.js";
import { unreachableCodeIn } from "../../data/source-health.js";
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

const CONFIDENCE_RANK: Readonly<Record<BriefFact["confidence"], number>> = { low: 0, medium: 1, high: 2 };

/**
 * What a fact is about: where it was seen + which check (run 97dbc07c stored one ECONNREFUSED three times, worded
 * differently by three agents). A connect failure is keyed by its source and code, whoever saw it and however they
 * put it; anything else by its source and reference.
 */
const factKey = (where: string, reference: string, text: string): string => {
  const code = unreachableCodeIn(`${text} ${reference}`);
  return `${normaliseText(where)}|${code ?? normaliseText(reference)}`;
};

const evidenceKey = (item: EvidenceItem): string =>
  factKey(item.dataSourceId ?? item.source, item.reference, item.excerpt);

/** Words of a question, order and punctuation aside: "Is the VPN on?" and "is the vpn on" are one question. */
const questionWords = (question: string): Set<string> =>
  new Set(normaliseText(question).match(/[\p{L}\p{N}_]{2,}/gu) ?? []);

/** One question repeats another when it asks nothing more: its words are all in the other. */
const asksNothingNew = (question: string, existing: string): boolean => {
  const words = questionWords(question);
  const other = questionWords(existing);
  return words.size > 0 && [...words].every((word) => other.has(word));
};

/**
 * Blackboard curated by the Lead. Agents contribute only through their validated findings; the brief keeps
 * de-duplicated, evidence-backed facts and is the only thing other agents ever see.
 */
export class RunBrief {
  /** Each fact's key, by position (not stored: a restored brief dedupes by statement and evidence). */
  private readonly factKeys: string[] = [];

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
      checked: [],
      chatNotes: [],
    });
    for (const item of plan.initialEvidence) {
      brief.addFact({
        key: evidenceKey(item),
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
    const brief = new RunBrief(dto);
    brief.factKeys.push(...dto.facts.map(() => ""));
    return brief;
  }

  /** Folds one specialist's validated findings into the brief. */
  absorb(findings: RepoFindings): void {
    if (findings.rootCauseCandidate) {
      this.addFact({
        key: `root|${normaliseText(findings.rootCauseCandidate.location)}`,
        statement: `Root-cause candidate: ${findings.rootCauseCandidate.mechanism}`,
        evidence: findings.rootCauseCandidate.location,
        agent: findings.specialist,
        repoId: findings.repoId,
        confidence: findings.confidence,
      });
    }
    for (const item of findings.evidence.slice(0, 4)) {
      this.addFact({
        key: evidenceKey(item),
        statement: item.excerpt ? `${item.kind}: ${item.excerpt}` : `${item.kind} evidence`,
        evidence: item.reference,
        agent: findings.specialist,
        repoId: findings.repoId,
        confidence: findings.confidence,
      });
    }
    for (const ruled of findings.ruledOut) this.markHypothesis(ruled.hypothesis, "refuted", ruled.how);
    for (const question of findings.openQuestions) this.addOpenQuestion(question);
  }

  /**
   * A cross-check round is worth it only when it can change the answer (run 97dbc07c: 75 s that re-checked what was
   * ruled out and produced the fix target nobody wanted): root-cause candidates in different repos, or one candidate
   * and a question another repo's specialist can settle about it. No candidate anywhere means no code to reconcile,
   * and questions only you can answer (product decisions) no agent can settle: both skip it.
   */
  needsCrossCheck(findings: readonly RepoFindings[]): boolean {
    if (this.state.crossChecked || findings.length < 2) return false;
    const rootRepos = new Set(
      findings.flatMap((f) => (f.rootCauseCandidate ? [repoOf(f.rootCauseCandidate.location)] : [])),
    );
    if (rootRepos.size === 0) return false;
    return rootRepos.size > 1 || findings.some((f) => f.askOtherRepos.length > 0);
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
        // Keyed like an agent's report of the same failure, so "ECONNREFUSED" is one fact however often it's seen.
        key: factKey(health.sourceId, health.state, health.code ?? health.detail ?? ""),
        statement: `${DATA_SOURCE_LABELS[health.kind]} '${health.name}': ${HEALTH_TEXT[health.state](health)} ${SEEN_TEXT[health.seen]}${skipped}${hint}.`,
        evidence: `source-health:${health.sourceId}:${health.seen}:${health.state}${health.skipped ? ":skipped" : ""}`,
        agent: APP,
        repoId: null,
        confidence: "high",
      });
    }
  }

  /** Adds a question unless one already asks it (same words, any order or wording around them). */
  addOpenQuestion(question: string): void {
    const clipped = clip(question, BRIEF_LIMITS.statement);
    if (this.state.openQuestions.some((q) => asksNothingNew(clipped, q))) return;
    // A fuller wording replaces the questions it covers.
    const kept = this.state.openQuestions.filter((q) => !asksNothingNew(q, clipped));
    this.state = { ...this.state, openQuestions: [...kept, clipped].slice(0, BRIEF_LIMITS.questions) };
  }

  /**
   * The evidence ledger's checks, curated for every agent ("Already checked"): one line per distinct check, the
   * newest kept.
   */
  recordChecks(checks: readonly BriefCheck[]): void {
    if (checks.length === 0) return;
    const byKey = new Map(this.state.checked.map((check) => [check.key, check]));
    for (const check of checks) {
      byKey.delete(check.key);
      byKey.set(check.key, check);
    }
    this.state = { ...this.state, checked: [...byKey.values()].slice(-BRIEF_LIMITS.checks) };
  }

  /** What you and the Lead concluded in chat while the run was live: the chat after the run starts from it. */
  addChatNote(note: BriefChatNote): void {
    const concluded = clip(note.concluded, BRIEF_LIMITS.statement);
    if (this.state.chatNotes.some((n) => normaliseText(n.concluded) === normaliseText(concluded))) return;
    this.state = {
      ...this.state,
      chatNotes: [
        ...this.state.chatNotes,
        { at: note.at, asked: clip(note.asked, BRIEF_LIMITS.evidence), concluded },
      ].slice(-BRIEF_LIMITS.chatNotes),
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

  /**
   * Adds a fact, or merges it into the fact about the same thing (same key, statement or evidence): the first wording
   * stays and the higher confidence wins.
   */
  private addFact(input: {
    key: string;
    statement: string;
    evidence: string;
    agent: string;
    repoId: string | null;
    confidence: BriefFact["confidence"];
  }): void {
    const statement = clip(input.statement, BRIEF_LIMITS.statement);
    const index = this.state.facts.findIndex(
      (fact, i) =>
        this.factKeys[i] === input.key ||
        normaliseText(fact.statement) === normaliseText(statement) ||
        fact.evidence === input.evidence,
    );
    const same = this.state.facts[index];
    if (same) {
      if (CONFIDENCE_RANK[input.confidence] > CONFIDENCE_RANK[same.confidence]) {
        const facts = [...this.state.facts];
        facts[index] = { ...same, confidence: input.confidence };
        this.state = { ...this.state, facts };
      }
      return;
    }
    if (this.state.facts.length >= BRIEF_LIMITS.facts) return;
    this.factKeys.push(input.key);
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
