# Fast Lead chat: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans (native, in this session) to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** chatting with a run's Lead should feel like Claude Code:
- "Thinking…" appears the moment you press Enter;
- the answer streams in within seconds;
- you can stop it.

Today "hi" took 53.9 s: 1.5 s to start `claude` and reload the session, then 52.4 s of Opus thinking at High effort, with only typing dots on screen.

**Architecture:**
- **Effort:** chat turns get their own effort (default Low); investigations keep the run's effort.
- **Sending:** returns at once (202); the reply streams over the run's existing SSE stream.
- **Turn events:** each answer is bracketed by `leadTurnStarted` / `leadTurnEnded` events, which drive a "Lead · Thinking… 3s" row and a Stop button.
- **Live Lead process:** after a run finishes, the Lead's `claude` process stays open (`--input-format stream-json`), so each message goes into a warm session instead of starting `claude` again. It is closed after 15 idle minutes and resumed (`--resume`) on the next message.

**Tech stack:**
- Node + TypeScript, Fastify + zod (server);
- React 19 + TanStack Query (web);
- the Claude Code CLI 2.1.302 on your subscription (never the API);
- Vitest + Playwright.

**Spec:** this chat (2026-10-17) and the spike below; the context is `docs/PLAN.md` §8a-bis (Lead channel), §9.6 (modes) and the "▶ Resume here" block.

## Spike (done, 2026-10-17, claude 2.1.302, Haiku)

| Check | Result |
|---|---|
| One process, several messages | Each `{"type":"user","message":{"role":"user","content":…}}` line on stdin is one turn. Every turn emits its own `system/init` and `result`. The `session_id` stays the same across turns. |
| Warm second turn | First token after 0.99 s (first turn: 5.2 s including start-up) |
| Interrupt | `{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}` → `control_response` `success`. The turn ends with `result.subtype = "error_during_execution"`, and the session continues with its memory. |
| Close | stdin closed → the process exits with 0 about 4 s later |
| Resume in a new process | `--resume <id>` with stream-json input: same session id, memory intact, first token after 3.1 s |

## Result (2026-10-17, run d513d0ea, Opus at chat effort Low)

| Message | Accepted, "Thinking…" shows | First word | Done |
|---|---|---|---|
| "hello" (Lead opened: `claude` started, session resumed) | 0.3 s | 5.5 s | 6.7 s |
| "hi" (the same open Lead) | 0.26 s | 3.4 s | 4.6 s |

Before: 53.9 s with typing dots only. The server log shows one live session and two turns (6.5 s, 4.4 s).

## Global constraints

- All Claude use goes through the Claude Code CLI on your subscription: no Anthropic API, SDK calls or API key, and `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` stay stripped (`subscriptionEnv`).
- Every session keeps `--setting-sources project`, `--strict-mcp-config`, `autoMemoryEnabled: false` and `autoDreamEnabled: false`, and goes through `ClaudeCommandBuilder` + the session policy (permission bridge, deny rules).
- TypeScript strict with no `any`; external data is parsed with zod; lookup maps instead of 3+ branch conditionals; collaborators are created only in `src/server/container.ts`.
- UI copy is one short line; no toasts; no native controls; errors appear where they happened (in the chat).
- No deprecated APIs; paths and hosts come from config (Docker, PLAN §19).
- Done means `npm run check` and `npm run e2e` are green, every changed behaviour has a test, and `docs/PLAN.md` is updated.

## Review focus

1. **Two messages sent quickly:** they are answered in order. The second waits for the first, with one "Thinking…" row at a time and nothing lost. (Task 3, `lead-chat.test.ts`)
2. **The server restarts mid-answer:** the "Thinking…" row must not stay forever. At start-up, every open turn is closed as interrupted. (Task 2, `stores.test.ts`)
3. **Stop pressed when nothing is running, or twice:** 204, no error, no extra notice. (Task 2, `lead-chat.test.ts`)
4. **Fix it pressed while a live chat process is open:** the live process closes first, the fix runs, and the next chat message resumes the Lead with the fix state in its prompt. (Task 5, `lead-chat.test.ts`)
5. **Claude logs out, or the process crashes mid-answer:** the turn ends with the Lead's fallback line in the chat, the live process is dropped, and the next message starts a fresh one (resume). (Task 5, `live-session.test.ts`)

---

### Task 1: Chat effort (default Low)

**Files:**
- Modify: `src/shared/schemas/settings.ts` (add `chatEffort`)
- Modify: `src/server/container.ts` (settings defaults: `chatEffort: "low"`)
- Modify: `src/server/application/lead-channel.ts` (your chat turns use `chatEffort`; agents' questions keep the run's effort)
- Modify: `src/web/features/settings/SettingsPage.tsx` (a "Chat effort" row next to "Model effort")
- Test: `test/unit/application/lead-chat.test.ts` (new), `src/web/features/settings/SettingsPage.test.tsx`

**Interfaces:**
- Produces: `AppSettings.chatEffort: EffortLevel | null` (default `"low"` for stored settings that don't have it); `LeadChannel` gets `chatEffort: () => EffortLevel | null`.

- [ ] **Step 1: Failing test.** In `lead-chat.test.ts`, build `LeadChannel` with a `ScriptedSessionRunner` and `chatEffort: () => "low"` (the run's effort is `"high"`). `fromUser(run, signal, "hi", false)` must launch a spec with `effort === "low"`. `ask(...)` from an agent must keep `"high"`.
- [ ] **Step 2: Run** `npx vitest run --project server test/unit/application/lead-chat.test.ts`. Expected: FAIL (the effort is still "high").
- [ ] **Step 3: Implement.**
  - Schema: `chatEffort: z.enum(EFFORT_LEVELS).nullable().default("low")`, with the doc comment "Your chat with a run's Lead (`--effort`): the Lead has the run's context, so a quick answer needs little thinking."
  - In `consult`, after `this.policy.apply(...)`: `if (from.role === "user") spec = ClaudeCommandBuilder.from(spec).effort(this.chatEffort()).value`.
  - Container: `chatEffort: () => settings.get().chatEffort`.
  - Settings row: title "Chat effort", help "How hard the Lead thinks when you chat with it." (one line). Use the same `Select` as Model effort, with options Default + levels.
- [ ] **Step 4: Run** the server and web tests for these files. Expected: PASS.
- [ ] **Step 5: Commit** `feat: chat with the Lead at its own effort (default Low)`. Ask before committing (git rule: one step at a time).

### Task 2: Lead turn events, Stop, and start-up cleanup

**Files:**
- Modify: `src/server/domain/run/run-events.ts`: `LeadTurnStarted` (no fields) and `LeadTurnEnded(reason: LeadTurnEnd)`, with `type LeadTurnEnd = "answered" | "stopped" | "failed" | "interrupted"`.
- Modify: `src/shared/schemas/events.ts`: DTOs `leadTurnStarted`, `leadTurnEnded` with `reason`.
- Modify: `src/server/reporting/timeline-dto-visitor.ts`, `src/cli/console-timeline.ts` (visitors).
- Modify: `src/server/application/lead-channel.ts`:
  - `fromUser` publishes your message (`AgentMessageSent`, you → Lead) at once, so it appears in the chat right away;
  - `LeadTurnStarted` is published when its turn actually begins (after earlier turns of the run), so there is one "Thinking…" row at a time, and `LeadTurnEnded` in `finally`;
  - one `AbortController` per turn;
  - `stop(runId): boolean`.
- Modify: `src/server/persistence/stores.ts`: `RunEventLog.openLeadTurns(): string[]` returns runs whose last turn event is `leadTurnStarted`.
- Modify: `src/server/container.ts`: at start-up, publish `LeadTurnEnded("interrupted")` for each open turn (next to `failInterrupted`).
- Modify: `src/server/http/app.ts`, `src/server/application/debug-agent-facade.ts`: `POST /api/runs/:id/messages/stop` → 204.
- Test: `test/unit/application/lead-chat.test.ts`, `test/unit/persistence/stores.test.ts`, `test/integration/server-flow.test.ts`.

**Interfaces:**
- Produces: events `leadTurnStarted` / `leadTurnEnded { reason }`; `LeadChannel.stop(runId: string): boolean`; `facade.stopMessage(runId, actor): void`.

- [ ] **Step 1: Failing tests:**
  1. A chat turn publishes `LeadTurnStarted` then `LeadTurnEnded("answered")`.
  2. `stop()` during a turn aborts it and ends it with `"stopped"`; a chat notice says "You stopped the answer."
  3. `stop()` with nothing running returns false, and the route returns 204 with no event.
  4. `openLeadTurns()` returns a run whose last turn event is a start, and not one whose turn ended.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** as described above. "Stopped" adds `AgentMessageSent` from the Lead: "You stopped the answer." A crash adds the existing `USER_FALLBACK` line and ends with `"failed"`.
- [ ] **Step 4: Run** `npx vitest run --project server`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: mark each Lead answer as a turn you can stop`. Ask first.

### Task 3: Send returns at once; the chat shows the turn

**Files:**
- Modify: `src/shared/schemas/api.ts`: remove `chatMessageResponseSchema`; the route returns 202 with no body.
- Modify: `src/server/http/app.ts`, `src/server/application/debug-agent-facade.ts`:
  - `sendMessage` validates the run and that Claude is signed in (404 / 503 as before);
  - it starts the turn without awaiting it (errors are logged; the turn's own events tell the chat);
  - the route returns 202.
- Modify: `src/web/shared/api/queries.ts`: `useSendMessage` → `Promise<void>`; add `useStopMessage`.
- Modify: `src/web/features/runs/conversation.ts`:
  - `currentActivity` starts a lead "chat turn" at `leadTurnStarted` (doing "Thinking", and sessions inside the turn don't relabel it "Triaging") and ends it at `leadTurnEnded`;
  - `Activity` gets `turn: boolean`.
- Modify: `src/web/features/runs/ConversationTab.tsx`:
  - phase activity shows only while the run is live, and a chat turn always shows;
  - the `TYPING` row is removed;
  - while a turn is active the composer shows Stop.
- Modify: `src/web/features/runs/Composer.tsx`: an `onStop?: () => void` prop. When set, the send button becomes "Stop" (icon `circle-pause`, label "Stop the answer").
- Test: `src/web/features/runs/conversation.test.ts`, `src/web/features/runs/Composer.test.tsx`, `test/integration/server-flow.test.ts`, `test/e2e/dashboard.spec.ts` ("then the Lead answers in chat" now waits for the streamed answer).

**Interfaces:**
- Consumes: Task 2's events.
- Produces: `Activity.turn`; `useStopMessage(runId)`; the Composer prop `onStop`.

- [ ] **Step 1: Failing tests:**
  1. `currentActivity` shows the lead turn as "Thinking" after `leadTurnStarted`, even after the run succeeded, and drops it at `leadTurnEnded`.
  2. The POST returns 202 within 200 ms while the fake Lead is still answering, and the answer arrives as an event.
  3. The Composer shows Stop while `onStop` is set and calls it.
  4. Two messages in a row are answered in order (review focus 1).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** as described above.
- [ ] **Step 4: Run** `npm test` and `npx playwright test -g "Lead answers"`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: send chat messages at once and show the Lead thinking`. Ask first.

### Task 4: An interactive Claude process

**Files:**
- Modify: `src/server/core/process.ts`:
  - `InteractiveProcess { lines; exited; write(line: string): void; end(): void; kill(): void; stderrTail(): string }`;
  - `ProcessLauncher.launchInteractive(spec: InteractiveProcessSpec): InteractiveProcess`, where `InteractiveProcessSpec` is `Omit<ProcessSpec, "stdin">`;
  - `NodeProcessLauncher` keeps stdin open.
- Modify: `src/server/claude/session-spec.ts`: `ClaudeCommandBuilder.interactive()` → `--input-format stream-json`. `buildInteractive(claudeBin, baseEnv)` returns the spec without stdin; the prompt is not sent at start.
- Create: `src/server/claude/live-session.ts`: `ClaudeLiveSession`.
  - One process and one `StreamJsonAdapter`. Drafts are published as in `ClaudeSessionRunner`.
  - `send(text, signal): Promise<SessionResult>` writes one user line and resolves at that turn's `result`.
  - `interrupt()` writes the control request (spike).
  - `close()` ends stdin; the process exits in the background, with a kill after 15 s.
  - `alive: boolean` becomes false on exit or crash.
  - An account error throws `ClaudeUnavailableError`, as in the runner.
- Modify: `test/support/fake-claude.ts`: `FakeClaudeLauncher.launchInteractive`. Each written user line runs the behaviour as one turn of the same session (same `sessionId`). An interrupt line ends the current turn with `subtype: "error_during_execution"`.
- Test: `test/unit/claude/live-session.test.ts` (new), `test/unit/claude/session-spec.test.ts`.

**Interfaces:**
- Produces: `ClaudeLiveSession` (constructor: `spec: SessionSpec, launcher: ProcessLauncher, deps: { claudeBin, baseEnv, clock, logger, drafts }, context: Omit<SessionContext, "signal" | "limits">`); the methods `send`, `interrupt`, `close`, `alive`; `ClaudeCommandBuilder.interactive()`.

- [ ] **Step 1: Failing tests:**
  1. Two `send` calls on one session start one process, and each resolves with its own result.
  2. Events from both turns reach `onEvent`.
  3. `interrupt()` mid-turn resolves that turn with `isError` and the session stays alive.
  4. A crash (process exits mid-turn) rejects with `ClaudeSessionError`, and `alive` becomes false.
  5. `close()` ends stdin and doesn't kill.
  6. The builder adds `--input-format stream-json` and keeps the isolation flags.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** as described above. Reading uses one loop for the whole process: a `result` resolves the pending turn, and the process ending rejects it.
- [ ] **Step 4: Run** `npx vitest run --project server test/unit/claude`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep a Claude Code session open for several messages`. Ask first.

### Task 5: The Lead stays open after a run

**Files:**
- Create: `src/server/application/lead-sessions.ts`: `LeadSessions`, a registry of live Lead processes per finished run.
  - `turn(run, prompt, signal)` reuses the run's live session or starts one with `--resume <lead session>`, after the policy (permission token, MCP bridge) and the chat effort.
  - `stop(runId)` interrupts.
  - `close(runId)` / `closeAll()`.
  - An idle timer closes a session after `config.leadIdleMs` (default 15 min). On close it releases the run's tokens and workspace (`releaseRun`).
- Modify: `src/server/application/lead-channel.ts`: `reply` (no agents running) goes through `LeadSessions.turn` instead of a one-shot session. After each turn, `run.updateLeadSession(result.sessionId)`.
- Modify: `src/server/application/debug-agent-facade.ts`:
  - `sendMessage` for finished runs stops calling `releaseRun` after each message (`LeadSessions` does it on close);
  - `fixRun` calls `leadSessions.close(runId)` before the fix starts (review focus 4).
- Modify: `src/server/main.ts`: `leadSessions.closeAll()` on shutdown.
- Modify: `src/server/core/config.ts`: `leadIdleMs` (env `DEBUG_AGENT_LEAD_IDLE_MS`, default 900000).
- Test: `test/unit/application/lead-chat.test.ts`, `test/integration/server-flow.test.ts`.

**Interfaces:**
- Consumes: `ClaudeLiveSession` (Task 4), the turn events and `stop` (Task 2).
- Produces: `LeadSessions` (`turn`, `stop`, `close`, `closeAll`).

- [ ] **Step 1: Failing tests:**
  1. Two chat messages on a finished run start one `claude` process (`launcher.launched` grows by 1), and the second turn writes into it.
  2. After `leadIdleMs`, the process is closed (stdin ended) and the run's permission tokens are revoked.
  3. The next message resumes a new process with `--resume`.
  4. `fixRun` closes an open Lead first.
  5. Stop interrupts the live turn: it ends as `"stopped"` and the process stays open.
  6. A crash mid-turn ends it as `"failed"` with the fallback line, and the next message starts a fresh process (review focus 5).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** as described above.
- [ ] **Step 4: Run** `npm run check` and `npm run e2e`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep the Lead open between your messages`. Ask first.

### Task 6: Measure and record

- [ ] **Step 1:** restart the service. In the finished run d513d0ea, send "hello" then "hi" (two turns of your subscription, Opus at Low). From the server log and the events, record the time to the "Thinking…" row (should be under 0.3 s), the time to the first streamed word, and the total time.
- [ ] **Step 2:** write the before/after table into `docs/PLAN.md` (resume block) and this plan's spike section.

### Task 7: Compact chat Lead, Sonnet for chat, only your message per turn (your call, 2026-10-17)

Found after Task 6: a warm "hi" took 13.1 s (4.4 s six minutes earlier).
- The Lead's chat resumed the whole investigation session: 118,270 cached tokens.
- Every message re-sent the full Run Brief and instructions, adding about 5,000 tokens per turn.
- So each answer started from about 120,000 tokens, and how fast Claude's servers started answering varied a lot.

**Files:**
- Modify: `src/shared/schemas/settings.ts`: `chatModel: "sonnet" | "opus"` (default Sonnet); Settings row "Chat model".
- Modify: `src/server/persistence/database.ts`: migration 16 `ALTER TABLE runs ADD COLUMN chat_session_id TEXT`.
- Modify: `src/server/persistence/stores.ts` (save/restore `chat_session_id`), `src/server/domain/run/run.ts` (`chatSessionId`, `recordChatSession`).
- Modify: `src/server/agents/phase-prompts.ts`:
  - `chatOpening(...)`: the RCA, the brief, the fix state and your message, for a new chat session;
  - `chatTurn(...)`: one state line plus your message.
- Modify: `src/server/application/lead-channel.ts`: chat when no agents are running:
  - a new session (no resume of the investigation) at the chat model and effort, or a resume of the run's chat session;
  - the opening prompt only when a new session starts;
  - `run.recordChatSession(id)`.
- Modify: `src/server/application/lead-sessions.ts`: `turn(..., prompt: (opened: boolean) => string, ...)`.
- Test: `test/integration/server-flow.test.ts`, `test/unit/persistence/stores.test.ts`, `src/web/features/settings/SettingsPage.test.tsx`.

**Tests (RED first):**
1. The first chat message starts a new session (no `--resume`) with `--model sonnet`, and its prompt holds the RCA's title and root cause.
2. The second message in the same process carries only a state line and your text: no brief, under 1,000 characters.
3. After an idle close, the next message resumes the chat session (`--resume <chat session id>`), not the investigation.
4. `chatSessionId` survives save and restore.
5. Settings: Chat model defaults to Sonnet and can be changed.

**Result (2026-10-17, run d513d0ea, Sonnet at chat effort Low):** a new compact Lead answered "hi" in 5.6 s (1.7 s to start `claude`, 3.6 s to answer); the same open Lead answered the next "hi" in 3.2 s. Its context is 29k tokens (was 118k). Live-run messages still resume the investigation on the run's model: switching model there would re-read its whole context without the prompt cache.
