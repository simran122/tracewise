import { afterEach, describe, expect, it, vi } from "vitest";
import { LeadSessions, type LiveSession } from "../../../src/server/application/lead-sessions.js";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import type { SessionResult } from "../../../src/server/claude/stream-json-adapter.js";
import { ClaudeUnavailableError } from "../../../src/server/core/errors.js";

const IDLE_MS = 60_000;
const LIMITS = { maxToolCalls: 10, timeoutMs: 60_000 };

const answer = (text: string): SessionResult => ({
  sessionId: "chat-1",
  isError: false,
  subtype: "success",
  numTurns: 1,
  durationMs: 5,
  text,
  structuredOutput: undefined,
  permissionDenials: 0,
  terminalReason: null,
});

/** A Lead whose answers the test settles. Closing ends its input; like claude, it finishes its answer first. */
class FakeLead implements LiveSession {
  alive = true;
  closed = false;
  readonly answers: PromiseWithResolvers<SessionResult>[] = [];

  send(): Promise<SessionResult> {
    const turn = Promise.withResolvers<SessionResult>();
    this.answers.push(turn);
    return turn.promise;
  }

  close(): void {
    this.closed = true;
  }

  answer(text: string): void {
    this.answers.at(-1)?.resolve(answer(text));
  }
}

const setup = () => {
  const opened: FakeLead[] = [];
  const released: string[] = [];
  let checks = 0;
  const leads = new LeadSessions({
    open: () => {
      const lead = new FakeLead();
      opened.push(lead);
      return lead;
    },
    release: (runId) => released.push(runId),
    auth: {
      check: () => {
        checks += 1;
        return Promise.resolve({
          state: "signedOut" as const,
          message: "Claude Code is signed out.",
          email: null,
          plan: null,
          checkedAt: "2026-10-17T10:00:00.000Z",
        });
      },
    },
    idleMs: IDLE_MS,
  });
  const turn = (setupKey = "sonnet|low|chrome"): Promise<SessionResult> =>
    leads.turn(
      "run-1",
      setupKey,
      () => new ClaudeCommandBuilder("/repo", "(sent per message)", "sonnet").value,
      { runId: "run-1", source: { phase: "triage" }, onEvent: () => undefined },
      () => "hi",
      new AbortController().signal,
      LIMITS,
    );
  const lead = (index: number): FakeLead => {
    const found = opened[index];
    if (!found) throw new Error(`no Lead ${String(index)}`);
    return found;
  };
  return { leads, opened, released, turn, lead, checks: () => checks };
};

describe("LeadSessions", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one Lead for your messages and closes it after a quiet spell, freeing its resources", async () => {
    vi.useFakeTimers();
    const { opened, released, turn, lead } = setup();
    const first = turn();
    lead(0).answer("one");
    await first;
    const second = turn();
    lead(0).answer("two");
    await second;
    expect(opened).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(lead(0).closed).toBe(true);
    expect(released).toEqual(["run-1"]);
  });

  it("never lets a Lead closed mid-answer close the next one later", async () => {
    vi.useFakeTimers();
    const { leads, released, turn, lead } = setup();
    const first = turn();
    // Fix it closes the Lead while it answers; your next message opens a new one.
    leads.close("run-1");
    const second = turn();
    lead(0).answer("one");
    await first;

    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(lead(1).closed).toBe(false);
    expect(released).toEqual(["run-1"]);
    lead(1).answer("two");
    await second;
  });

  it("drops a Lead whose account was signed out, so the next message starts a new claude", async () => {
    const { opened, turn, lead, checks } = setup();
    const first = turn();
    lead(0).answers[0]?.reject(new ClaudeUnavailableError("Claude Code: authentication_failed"));
    await expect(first).rejects.toBeInstanceOf(ClaudeUnavailableError);
    expect(checks()).toBe(1);
    expect(lead(0).closed).toBe(true);

    const second = turn();
    expect(opened).toHaveLength(2);
    lead(1).answer("back");
    await second;
  });

  it("reopens the Lead when what it runs with changes (chat model, effort, Chrome, skills, the project)", async () => {
    const { opened, released, turn, lead } = setup();
    const first = turn("sonnet|low|chrome");
    lead(0).answer("one");
    await first;

    // You turned the browser off in Settings: the open Lead still has Chrome, so it's replaced.
    const second = turn("sonnet|low|off");
    expect(opened).toHaveLength(2);
    expect(lead(0).closed).toBe(true);
    expect(released).toEqual(["run-1"]);
    lead(1).answer("two");
    await second;
  });
});
