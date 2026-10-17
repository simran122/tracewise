import { type LeadAnswer, leadAnswerSchema } from "../../shared/schemas/lead.js";
import { TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import type { AgentCatalog } from "../agents/agent-catalog.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";
import { ClaudeCommandBuilder, type SessionSpec } from "../claude/session-spec.js";
import type { SessionRunner } from "../claude/session-runner.js";
import type { SessionLimits } from "../core/config.js";
import { errorMessage } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import type { Clock } from "../core/system.js";
import { AgentMessageSent, type Participant, type RunEvent } from "../domain/run/run-events.js";
import type { Run } from "../domain/run/run.js";
import type { SessionPolicy } from "../orchestrator/session-policy.js";
import type { BrowserPolicy } from "../browser/browser-policy.js";
import type { StructuredSessionExecutor } from "../orchestrator/structured-session.js";
import type { SessionPermissionContext } from "../permissions/permission-sessions.js";

/** Finds a live run (and its stop signal) by id. Implemented by the RunManager. */
export interface ActiveRunLookup {
  activeRun(runId: string): { readonly run: Run; readonly signal: AbortSignal } | null;
}

export interface LeadChannelOptions {
  readonly questionsPerAgent: number;
  readonly sessionLimits: SessionLimits;
}

const LEAD_SOURCE = { phase: "triage" } as const;
const lead = (): Participant => ({ role: "lead", agent: TRIAGE_AGENT_NAME, repoId: null });

/** Per-run, per-repo mailbox of Lead → agent notes, read with `check_lead_messages`. Never repeats a note. */
export class LeadInbox {
  private readonly pending = new Map<string, string[]>();
  private readonly seen = new Map<string, Set<string>>();

  push(runId: string, repoId: string, message: string): boolean {
    const key = `${runId}|${repoId}`;
    const seen = this.seen.get(key) ?? new Set<string>();
    const normalised = message.trim().toLowerCase();
    if (seen.has(normalised)) return false;
    seen.add(normalised);
    this.seen.set(key, seen);
    this.pending.set(key, [...(this.pending.get(key) ?? []), message]);
    return true;
  }

  take(runId: string, repoId: string): string[] {
    const key = `${runId}|${repoId}`;
    const messages = this.pending.get(key) ?? [];
    this.pending.delete(key);
    return messages;
  }

  forgetRun(runId: string): void {
    for (const map of [this.pending, this.seen]) {
      for (const key of map.keys()) if (key.startsWith(`${runId}|`)) map.delete(key);
    }
  }
}

const AGENT_FALLBACK =
  "The Lead could not answer right now. Continue your investigation and record this as an open question.";
const USER_FALLBACK = "The Lead could not answer right now. Try again in a moment.";

/**
 * Way A messaging (hub-and-spoke): an agent asks its run's Lead; the Lead answers from its own resumed session
 * and the shared brief, and may forward notes to other agents' inboxes. Agents never talk to each other directly.
 * One Lead per run answers one question at a time; questions from other runs never reach it.
 */
export class LeadChannel {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly asked = new Map<string, number>();

  constructor(
    private readonly runs: ActiveRunLookup,
    private readonly inbox: LeadInbox,
    private readonly structured: StructuredSessionExecutor,
    /** Plain sessions: your chat with the Lead when no agents are running streams as text (no structured reply). */
    private readonly sessions: SessionRunner,
    private readonly catalog: AgentCatalog,
    private readonly prompts: PhasePromptFactory,
    private readonly policy: SessionPolicy,
    /** Chrome for your chat turns with the Lead ("go to this site"); agents' questions don't get it. */
    private readonly browser: BrowserPolicy,
    private readonly events: EventPublisher<RunEvent>,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly options: LeadChannelOptions,
  ) {}

  async ask(context: SessionPermissionContext, question: string): Promise<string> {
    const live = this.runs.activeRun(context.runId);
    const repoId = context.source.repoId;
    if (!live) return "This run is no longer active.";
    if (context.source.phase !== "repoInvestigation" || !repoId)
      return "Only repository agents can ask the Lead.";
    const asker = live.run.investigations.find((inv) => inv.repoId === repoId);
    if (!asker) return "No investigation for this repository in this run.";

    const key = `${context.runId}|${repoId}`;
    const count = (this.asked.get(key) ?? 0) + 1;
    if (count > this.options.questionsPerAgent) {
      return "Question limit reached. Continue with what you have and list the remaining questions in openQuestions.";
    }
    this.asked.set(key, count);

    const from: Participant = { role: "specialist", agent: asker.specialist, repoId };
    const otherRepos = live.run.investigations.map((inv) => inv.repoId).filter((id) => id !== repoId);
    const brief = live.run.brief;
    if (!brief) return "The Lead is not available yet.";
    return this.enqueue(live.run.id, () =>
      this.consult(
        live.run,
        live.signal,
        from,
        this.prompts.leadQuestion(from, question, brief, otherRepos),
        otherRepos,
        question,
        AGENT_FALLBACK,
      ),
    );
  }

  /**
   * You, talking to the run's Lead from the Conversation tab. Works during a run and after it finished;
   * notes can only be forwarded to agents while the run is live.
   */
  async fromUser(run: Run, signal: AbortSignal, text: string, live: boolean): Promise<string> {
    const brief = run.brief;
    if (!run.triageSessionId || !brief)
      return "This run has no Lead session to talk to (it ended before triage finished).";
    const you: Participant = { role: "user", agent: "you", repoId: null };
    const otherRepos = live ? run.investigations.map((inv) => inv.repoId) : [];
    const browser = this.browser.access(run.request, LEAD_SOURCE);
    return this.enqueue(run.id, () =>
      this.consult(
        run,
        signal,
        you,
        this.prompts.userMessage(text, brief, run, otherRepos, browser),
        otherRepos,
        text,
        USER_FALLBACK,
      ),
    );
  }

  private enqueue(runId: string, work: () => Promise<string>): Promise<string> {
    const previous = this.queues.get(runId) ?? Promise.resolve();
    const turn = previous.then(work);
    this.queues.set(
      runId,
      turn.catch(() => undefined),
    );
    return turn;
  }

  messages(context: SessionPermissionContext): string[] {
    const repoId = context.source.repoId;
    return repoId ? this.inbox.take(context.runId, repoId) : [];
  }

  forgetRun(runId: string): void {
    this.inbox.forgetRun(runId);
    this.queues.delete(runId);
    for (const key of this.asked.keys()) if (key.startsWith(`${runId}|`)) this.asked.delete(key);
  }

  private async consult(
    run: Run,
    signal: AbortSignal,
    from: Participant,
    prompt: string,
    otherRepos: readonly string[],
    question: string,
    fallback: string,
  ): Promise<string> {
    this.events.publish(
      new AgentMessageSent(
        run.id,
        this.clock.now(),
        from.repoId ? { phase: "repoInvestigation", repoId: from.repoId } : { phase: "run" },
        from,
        lead(),
        question,
      ),
    );
    const sessionId = run.triageSessionId;
    const brief = run.brief;
    if (!sessionId || !brief) return "The Lead is not available yet.";
    const { request } = run;

    const builder = new ClaudeCommandBuilder(request.project.primaryRepo.localPath, prompt, request.model)
      .asAgent(TRIAGE_AGENT_NAME, this.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(request.project.primaryRepo.id), true)
      .useBrowser(from.role === "user" ? (this.browser.access(request, LEAD_SOURCE)?.tools ?? null) : null)
      .resume(sessionId);

    const spec = this.policy.apply(builder, { run, source: LEAD_SOURCE }).value;
    if (from.role === "user" && otherRepos.length === 0) return this.reply(run, signal, spec, from, fallback);

    const validator = leadAnswerSchema.superRefine((answer, ctx) => {
      answer.forward.forEach((note, index) => {
        if (!otherRepos.includes(note.repoId)) {
          ctx.addIssue({
            code: "custom",
            path: ["forward", index, "repoId"],
            message: `must be one of: ${otherRepos.join(", ") || "(none)"}`,
          });
        }
      });
    });

    let answer: LeadAnswer;
    try {
      const result = await this.structured.execute(spec, leadAnswerSchema, validator, {
        runId: run.id,
        source: LEAD_SOURCE,
        limits: this.options.sessionLimits,
        signal,
        onEvent: (event) => {
          this.events.publish(event);
        },
      });
      run.updateLeadSession(result.sessionId);
      answer = result.value;
    } catch (error: unknown) {
      this.logger.warn("The Lead could not answer", { runId: run.id, error: errorMessage(error) });
      return fallback;
    }

    for (const note of answer.forward) {
      if (!this.inbox.push(run.id, note.repoId, note.message)) continue;
      const to = run.investigations.find((inv) => inv.repoId === note.repoId);
      this.events.publish(
        new AgentMessageSent(
          run.id,
          this.clock.now(),
          LEAD_SOURCE,
          lead(),
          { role: "specialist", agent: to?.specialist ?? "agent", repoId: note.repoId },
          note.message,
        ),
      );
    }
    if (answer.openQuestion) brief.addOpenQuestion(answer.openQuestion);
    this.events.publish(
      new AgentMessageSent(run.id, this.clock.now(), LEAD_SOURCE, lead(), from, answer.answer),
    );
    return answer.forward.length > 0
      ? `${answer.answer}\n\n(The Lead also asked ${answer.forward.map((f) => f.repoId).join(", ")} to check related points.)`
      : answer.answer;
  }

  /**
   * Your chat when no agents are running: nothing to forward, so the Lead answers in plain text and it streams into
   * the chat as it's written (its messages are the session's own text events), like Claude Code.
   */
  private async reply(
    run: Run,
    signal: AbortSignal,
    spec: SessionSpec,
    you: Participant,
    fallback: string,
  ): Promise<string> {
    try {
      const outcome = await this.sessions.run(spec, {
        runId: run.id,
        source: LEAD_SOURCE,
        limits: this.options.sessionLimits,
        signal,
        onEvent: (event) => {
          this.events.publish(event);
        },
      });
      run.updateLeadSession(outcome.result.sessionId);
      const text = outcome.result.text.trim();
      if (!outcome.result.isError && text) return text;
    } catch (error: unknown) {
      this.logger.warn("The Lead could not answer", { runId: run.id, error: errorMessage(error) });
    }
    this.events.publish(new AgentMessageSent(run.id, this.clock.now(), LEAD_SOURCE, lead(), you, fallback));
    return fallback;
  }
}
