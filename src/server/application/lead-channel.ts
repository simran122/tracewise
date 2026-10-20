import { type LeadAnswer, type StopHow, leadAnswerSchema } from "../../shared/schemas/lead.js";
import { type EffortLevel, TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import type { AgentCatalog } from "../agents/agent-catalog.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";
import { ClaudeCommandBuilder, type SessionSpec } from "../claude/session-spec.js";
import type { SessionResult } from "../claude/stream-json-adapter.js";
import { chatLease, type LeadSessions } from "./lead-sessions.js";
import type { SessionLimits } from "../core/config.js";
import {
  ClaudeSessionError,
  RunStoppedError,
  SessionLimitExceededError,
  errorMessage,
} from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import type { Clock } from "../core/system.js";
import {
  AgentMessageSent,
  LeadNoteUndelivered,
  LeadTurnEnded,
  LeadTurnStarted,
  type Participant,
  type RunEvent,
} from "../domain/run/run-events.js";
import type { LeadTurnEnd } from "../../shared/schemas/events.js";
import type { Run } from "../domain/run/run.js";
import type { RunBrief } from "../domain/run/run-brief.js";
import type { SessionPolicy } from "../orchestrator/session-policy.js";
import type { BrowserPolicy } from "../browser/browser-policy.js";
import type { StructuredSessionExecutor } from "../orchestrator/structured-session.js";
import type { SessionPermissionContext } from "../permissions/permission-sessions.js";

/** The run's evidence ledger as the Lead (the hub) sees it: every data check, with who made it. */
export interface LedgerSummary {
  summary(runId: string): string;
}

/** The Lead's live view of its run (`RunStatusDigest`): the `<run_status>` digest, and which agents still work. */
export interface LeadRunView {
  render(run: Run): string;
  runningLanes(runId: string): readonly string[];
}

/** Stops one agent of a live run, audited (`AgentControl`): the Lead does it only on your chat message. */
export interface AgentStopper {
  stop(runId: string, repoId: string, how: StopHow, by: "you" | "lead", actor: "dashboard"): Promise<void>;
}

/** Finds a live run (and its stop signal) by id. Implemented by the RunManager. */
export interface ActiveRunLookup {
  activeRun(runId: string): { readonly run: Run; readonly signal: AbortSignal } | null;
}

export interface LeadChannelOptions {
  readonly questionsPerAgent: number;
  /** Agents' questions to the Lead. */
  readonly sessionLimits: SessionLimits;
  /** One answer to your message: as broad as your question (a report can take dozens of queries). */
  readonly chatLimits: SessionLimits;
  /** Effort for your chat turns (Settings → Chat effort), read at each turn. */
  readonly chatEffort: () => EffortLevel | null;
  /** Model for your chat turns (Settings → Chat model). */
  readonly chatModel: () => "sonnet" | "opus";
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

  /** Notes waiting in a lane's inbox (the Lead's status digest shows the count). */
  unread(runId: string, repoId: string): number {
    return this.pending.get(`${runId}|${repoId}`)?.length ?? 0;
  }

  /** Forgets the run, handing back the notes nobody read, so they're reported instead of vanishing. */
  forgetRun(runId: string): { readonly repoId: string; readonly message: string }[] {
    const unread = [...this.pending].flatMap(([key, messages]) =>
      key.startsWith(`${runId}|`)
        ? messages.map((message) => ({ repoId: key.slice(runId.length + 1), message }))
        : [],
    );
    for (const map of [this.pending, this.seen]) {
      for (const key of map.keys()) if (key.startsWith(`${runId}|`)) map.delete(key);
    }
    return unread;
  }
}

const AGENT_FALLBACK =
  "The Lead could not answer right now. Continue your investigation and record this as an open question.";
const USER_FALLBACK = "The Lead could not answer right now. Try again in a moment.";
const LIMIT_REACHED = "This answer hit its limit before it finished. Ask a narrower question.";
/** After an answer is stopped at its limit: no more tools, only the answer from what was found. */
const WRAP_UP_LIMITS: SessionLimits = { maxToolCalls: 0, timeoutMs: 3 * 60_000 };
const STOPPED = "You stopped the answer.";
/** A live chat session's messages are written to it one by one; nothing is sent at start. */
const CHAT_PLACEHOLDER = "(each message is sent to the open session)";

/**
 * Way A messaging (hub-and-spoke): an agent asks its run's Lead; the Lead answers from its own resumed session
 * and the shared brief, and may forward notes to other agents' inboxes. Agents never talk to each other directly.
 * One Lead per run answers one question at a time; questions from other runs never reach it.
 */
export class LeadChannel {
  private readonly queues = new Map<string, Promise<unknown>>();
  /** The answer to you being written, per run: Stop aborts it. */
  private readonly turns = new Map<string, AbortController>();
  private readonly asked = new Map<string, number>();

  constructor(
    private readonly runs: ActiveRunLookup,
    private readonly inbox: LeadInbox,
    private readonly structured: StructuredSessionExecutor,
    /** Your chat when no agents run: the Lead stays open between messages and answers in streamed text. */
    private readonly leads: Pick<LeadSessions, "turn">,
    private readonly catalog: AgentCatalog,
    private readonly prompts: PhasePromptFactory,
    private readonly policy: SessionPolicy,
    /** Chrome for your chat turns with the Lead ("go to this site"); agents' questions don't get it. */
    private readonly browser: BrowserPolicy,
    /** What the run already checked: your chat with the Lead starts from it instead of re-querying. */
    private readonly ledger: LedgerSummary,
    /** Who is working on what, in every Lead prompt (never an agent's). */
    private readonly view: LeadRunView,
    private readonly stopper: AgentStopper,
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
    // Notes reach only agents still working (run 97dbc07c: 7 notes went to finished lanes, none read).
    const otherRepos = this.view.runningLanes(live.run.id).filter((id) => id !== repoId);
    const brief = live.run.brief;
    if (!brief) return "The Lead is not available yet.";
    this.announce(live.run, from, question);
    const prompt = this.prompts.leadQuestion(from, question, brief, otherRepos, this.view.render(live.run));
    return this.enqueue(live.run.id, () =>
      this.answer(live.run, live.signal, from, prompt, otherRepos).catch((error: unknown) => {
        this.logger.warn("The Lead could not answer", { runId: live.run.id, error: errorMessage(error) });
        return AGENT_FALLBACK;
      }),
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
    // Your message shows at once; the Lead's turn starts when its earlier answers are done.
    this.announce(run, you, text);
    const answer =
      !live || run.investigations.length === 0
        ? (turnSignal: AbortSignal) => this.chat(run, turnSignal, text, brief)
        : (turnSignal: AbortSignal) => {
            // Read when the turn starts (it may wait for earlier answers): only agents still working get notes.
            const working = this.view.runningLanes(run.id);
            return this.answer(
              run,
              turnSignal,
              you,
              this.prompts.userMessage(
                text,
                brief,
                run,
                working,
                this.browser.access(run.request, LEAD_SOURCE),
                this.ledger.summary(run.id),
                this.view.render(run),
              ),
              working,
              text,
            );
          };
    return this.enqueue(run.id, () => this.userTurn(run, signal, you, answer));
  }

  /** The Lead is answering one of your messages on this run (an RCA revision is proposed only then). */
  isAnsweringUser(runId: string): boolean {
    return this.turns.has(runId);
  }

  /** Stops the Lead's answer to you on this run. False when it isn't answering (nothing to stop). */
  stop(runId: string): boolean {
    const turn = this.turns.get(runId);
    if (!turn) return false;
    turn.abort(new RunStoppedError(STOPPED));
    return true;
  }

  /**
   * One answer to you, between `LeadTurnStarted` and `LeadTurnEnded`: the chat shows "Thinking…" in between and
   * offers Stop. A stopped or failed answer leaves one line from the Lead saying so.
   */
  private async userTurn(
    run: Run,
    signal: AbortSignal,
    you: Participant,
    answer: (signal: AbortSignal) => Promise<string>,
  ): Promise<string> {
    const stop = new AbortController();
    this.turns.set(run.id, stop);
    this.events.publish(new LeadTurnStarted(run.id, this.clock.now(), LEAD_SOURCE));
    let reason: LeadTurnEnd = "answered";
    try {
      return await answer(AbortSignal.any([signal, stop.signal]));
    } catch (error: unknown) {
      reason = signal.aborted || stop.signal.aborted ? "stopped" : "failed";
      if (reason === "failed")
        this.logger.warn("The Lead could not answer", { runId: run.id, error: errorMessage(error) });
      const line =
        reason === "stopped"
          ? STOPPED
          : error instanceof SessionLimitExceededError
            ? LIMIT_REACHED
            : USER_FALLBACK;
      this.events.publish(new AgentMessageSent(run.id, this.clock.now(), LEAD_SOURCE, lead(), you, line));
      return line;
    } finally {
      this.turns.delete(run.id);
      this.events.publish(new LeadTurnEnded(run.id, this.clock.now(), LEAD_SOURCE, reason));
    }
  }

  /** The question or message, in the chat as it's sent. */
  private announce(run: Run, from: Participant, text: string): void {
    this.events.publish(
      new AgentMessageSent(
        run.id,
        this.clock.now(),
        from.repoId ? { phase: "repoInvestigation", repoId: from.repoId } : { phase: "run" },
        from,
        lead(),
        text,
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

  /** The run ended: notes its agents never read are said once (`leadNoteUndelivered`) instead of vanishing. */
  forgetRun(runId: string): void {
    for (const note of this.inbox.forgetRun(runId)) this.undelivered(runId, note.repoId, note.message);
    this.queues.delete(runId);
    for (const key of this.asked.keys()) if (key.startsWith(`${runId}|`)) this.asked.delete(key);
  }

  private undelivered(runId: string, repoId: string, message: string): void {
    this.events.publish(
      new LeadNoteUndelivered(
        runId,
        this.clock.now(),
        { phase: "repoInvestigation", repoId },
        repoId,
        message,
      ),
    );
  }

  /** The Lead's answer from its own resumed session. Throws when it can't answer; callers decide what's said. */
  private async answer(
    run: Run,
    signal: AbortSignal,
    from: Participant,
    prompt: string,
    /** Agents still working: the only ones a note can reach. */
    otherRepos: readonly string[],
    /** Your message, when it's you asking: the Lead's conclusion is kept with it. */
    yourMessage: string | null = null,
  ): Promise<string> {
    const sessionId = run.triageSessionId;
    const brief = run.brief;
    if (!sessionId || !brief) return "The Lead is not available yet.";
    const { request } = run;

    // Keeps the run's model: this resumes the investigation, whose prompt cache another model can't read.
    const yours = from.role === "user";
    const builder = new ClaudeCommandBuilder(request.project.primaryRepo.localPath, prompt, request.model)
      .asAgent(TRIAGE_AGENT_NAME, this.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(request.project.primaryRepo.id), true)
      .useBrowser(yours ? (this.browser.access(request, LEAD_SOURCE)?.tools ?? null) : null)
      .resume(sessionId);
    const policySpec = this.policy.apply(builder, { run, source: LEAD_SOURCE, answersUser: yours }).value;
    // Your messages think at the chat effort; agents' questions keep the run's.
    const spec = yours
      ? ClaudeCommandBuilder.from(policySpec).effort(this.options.chatEffort()).value
      : policySpec;

    const validator = leadAnswerSchema.superRefine((answer, ctx) => {
      answer.forward.forEach((note, index) => {
        if (!otherRepos.includes(note.repoId)) {
          ctx.addIssue({
            code: "custom",
            path: ["forward", index, "repoId"],
            message: `must be one of: ${otherRepos.join(", ") || "(none: no agent is working)"}`,
          });
        }
      });
      // Only your message can stop an agent, and only one of this run that is still working.
      answer.stop.forEach((stop, index) => {
        if (!yours)
          ctx.addIssue({
            code: "custom",
            path: ["stop", index],
            message: "only the user can ask to stop an agent; leave stop empty",
          });
        else if (!otherRepos.includes(stop.repoId))
          ctx.addIssue({
            code: "custom",
            path: ["stop", index, "repoId"],
            message: `must be a working agent of this run: ${otherRepos.join(", ") || "(none)"}`,
          });
      });
    });

    const result = await this.structured.execute(spec, leadAnswerSchema, validator, {
      runId: run.id,
      source: LEAD_SOURCE,
      limits: yours ? this.options.chatLimits : this.options.sessionLimits,
      signal,
      onEvent: (event) => {
        this.events.publish(event);
      },
    });
    run.updateLeadSession(result.sessionId);
    const answer: LeadAnswer = result.value;

    for (const note of answer.forward) {
      // The lane may have finished while the Lead wrote: the note is reported, not left unread.
      if (!this.view.runningLanes(run.id).includes(note.repoId)) {
        this.undelivered(run.id, note.repoId, note.message);
        continue;
      }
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
    if (yours)
      for (const stop of answer.stop)
        await this.stopper
          .stop(run.id, stop.repoId, stop.how, "lead", "dashboard")
          .catch((error: unknown) => {
            this.logger.warn("The Lead couldn't stop an agent", {
              runId: run.id,
              error: errorMessage(error),
            });
          });
    if (answer.openQuestion) brief.addOpenQuestion(answer.openQuestion);
    // The chat after the run is a new session: what you concluded with the Lead now reaches it through the brief.
    if (yourMessage !== null && answer.conclusion)
      brief.addChatNote({
        at: this.clock.now().toISOString(),
        asked: yourMessage,
        concluded: answer.conclusion,
      });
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
  /**
   * Your chat when no agents run: a compact Lead of its own — a new session that gets the RCA and the brief with your
   * first message (not the investigation's 100k+ tokens), resumed for later chats — kept open between messages by
   * LeadSessions, on the chat model and effort. Later messages carry only the run's state line and your text.
   */
  private async chat(run: Run, signal: AbortSignal, text: string, brief: RunBrief): Promise<string> {
    const { request } = run;
    const resume = run.chatSessionId;
    const model = this.options.chatModel();
    const effort = this.options.chatEffort();
    const browser = this.browser.access(request, LEAD_SOURCE);
    const builder = new ClaudeCommandBuilder(request.project.primaryRepo.localPath, CHAT_PLACEHOLDER, model)
      .asAgent(TRIAGE_AGENT_NAME, this.catalog.definitions(model))
      .additionalDirectories(request.project.siblingRepoPaths(request.project.primaryRepo.id), true)
      .useBrowser(browser?.tools ?? null);
    // Its own lease: closing the chat Lead never frees a fix's sessions, and a fix ending never frees the Lead's.
    const context = { run, source: LEAD_SOURCE, lease: chatLease(run.id), answersUser: true };
    // What it runs with: when this changes (Settings, skills, the project), the open Lead is replaced.
    const setup = JSON.stringify([effort, this.policy.fingerprint(builder, context)]);
    // Built only when a session is started: a Lead kept open reuses its permission token and MCP config.
    const spec = (): SessionSpec =>
      ClaudeCommandBuilder.from(
        this.policy.apply(resume ? builder.resume(resume) : builder, context).value,
      ).effort(effort).value;
    const live = {
      runId: run.id,
      source: LEAD_SOURCE,
      onEvent: (event: RunEvent) => {
        this.events.publish(event);
      },
    };
    const { chatLimits } = this.options;
    const turn = (prompt: (opened: boolean) => string, limits: SessionLimits): Promise<SessionResult> =>
      this.leads.turn(run.id, setup, spec, live, prompt, signal, limits);
    const result = await turn(
      (opened) =>
        opened && !resume
          ? this.prompts.chatOpening(
              text,
              brief,
              run,
              browser,
              this.ledger.summary(run.id),
              this.view.render(run),
            )
          : this.prompts.chatTurn(text, this.view.render(run)),
      chatLimits,
    ).catch((error: unknown) => {
      // Stopped at its limit, the Lead hears "the user doesn't want to proceed" from Claude Code: the app says what
      // really happened, and the Lead answers from what it found instead of the chat showing an error.
      if (!(error instanceof SessionLimitExceededError)) throw error;
      return turn(() => this.prompts.chatWrapUp(error.limit, chatLimits), WRAP_UP_LIMITS);
    });
    run.recordChatSession(result.sessionId);
    const answer = result.text.trim();
    if (result.isError || !answer) throw new ClaudeSessionError("The Lead returned no answer", "");
    return answer;
  }
}
