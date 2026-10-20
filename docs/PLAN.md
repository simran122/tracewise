# Tracewise — Plan

> The app was called "Debug Agent" until 2026-10-16; internal names (`~/.debug-agent`, `DEBUG_AGENT_*`, the service label) keep the old name.

> Status: **approved 2026-10-16**.

> **Product principle (non-negotiable, user, 2026-10-18): Tracewise is built for mass users, not just its author.**
> Every feature must work for any user on any project out of the box. No project-specific hardcoding — the user's own
> project config and repo code drive all behavior (e.g. KMS: per-environment key, agent learns the ciphertext/AAD from
> the project's code, any DSP host the user approves). If a feature only makes sense for Parallel, it's wrong. The app
> may be open-sourced later, so keep code and docs clean and generic. When in doubt: "would a stranger's project use
> this unchanged?" If not, redesign it.

## ▶ Resume here (updated 2026-10-20)

Read this block first in a new session; the detailed history follows under "Progress".

**State:** everything is committed and pushed — run `git log -1` for the latest commit; the working tree should be clean. Green at that commit:
`npm run check` (typecheck, lint, unit/integration tests) and `npm run e2e` (Playwright tests, fake Claude CLI). The
database-container suite (`check:full`, Docker) is not run: no Docker here, `npm run check` is the bar. The app runs as a
launchd service at http://localhost:4317: `npm run service:install` once builds it and starts it at every login (it
restarts if it crashes); `npm run service:restart` after every change; logs in `~/.debug-agent/logs/server.log`.
Database at migration **27**. Your only real project is **Parallel** (plus the built-in **Tracewise (self-heal)**).

**Shipped 2026-10-20: wrong-RCA prevention (P4d run 97dbc07c, `~/.debug-agent/handoff/p4d-run1-findings.md` top fixes 1–2 + the safety bug):**
- **Source reachability is a precondition** (§8a): a pre-flight tests every data source of the run's environment in parallel before triage (`ConnectionTester.health`, 8 s each); an unreachable one pauses the run at **"Can't reach: X (server)" → Retry / Continue without** (`SourceCheckBroker`, status `awaitingSourceCheck`); it asks in Auto too and continues without after 2 min. Connect failures (`ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, SSH handshake timeout, Tracewise's 15 s connect deadline) are classified by a lookup map (`source-health.ts`) into `SOURCE_UNREACHABLE (<code>)` with a fixed "probably your VPN; record it as a gap, tell the user" hint; a failure mid-run never pauses. The per-run source-health map becomes brief facts. Optional per-source **Network note** (e.g. "Needs WireGuard"; migration 26 `data_sources.network_hint`). Protocol, triage and synthesis prompts: an unreachable source is never a symptom or a root cause.
- **Inconclusive RCAs, gated Fix:** `rootCause.kind: found | inconclusive` (required from agents, defaults to `found` on stored RCAs); the RCA tab shows an **Inconclusive** pill and what blocked it. Fix changes carry `kind: code | operational | none`; `fixTargets` takes only `code`. Fix it is off (with the reason) for inconclusive or low-confidence RCAs (`fixBlockReason`, shared server/web) and asks first in a small confirmation listing the repos with uncommitted / unpushed work (`GET /api/runs/:id/fix`, read-only git).
- **Safety:** with the run's sandbox on, a Bash call with `dangerouslyDisableSandbox` asks in every mode (`UnsandboxedCommandHandler`, `askAlways`, §9.2).
- **Fix-phase time discipline (top fix 3, 2026-10-20):** the fix prompt runs the repo's checks **once at HEAD first**, bounded (runner timeout flags), and reports checks that fail there for environmental reasons (local service, network, credentials, hangs) as `FixReport.preExistingFailures` instead of chasing them; after the change, no new failures. Fix sessions cap every Bash command at **3 min** (`fixTime.bashTimeoutMs` → `BASH_MAX_TIMEOUT_MS`, plus `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` so a command that hits it stops instead of going to the background). A **soft budget of 15 min** per repo (`fixTime.softBudgetMs`) stops the session and resumes it once with a wrap-up prompt: it returns its FixReport with `remaining`; the 60 min hard limit stays. Sandbox on: `network.allowLocalBinding: true`, so a local Redis/DB is reachable (macOS; Linux can't). Every session runs in its own process group, killed as a whole when it ends. `/fix` opens the same confirmation as Fix it. The disabled Fix it's reason sits under the actions (and describes the button).
- **Stop repeated work (top fixes 4–5 + leftovers, 2026-10-20):**
  - **Evidence ledger** (`EvidenceLedger`, per run, cleared when the run ends and when a finished run's chat Lead closes): every data-source read (connector reads, `kms_fetch`; never code/file reads, approved actions or confirmations) is recorded by the data-tool layer, keyed by tool + normalised arguments (defaults applied, key order and whitespace ignored; time-range arguments are part of them); value: seq, agent, time, a ≤200-char redacted and PII-masked digest or the error class (`SOURCE_UNREACHABLE (ECONNREFUSED)`). An exact repeat within `DEBUG_AGENT_LEDGER_FRESH_MS` (10 min) gets "Already fetched at HH:MM UTC (seq N) by <agent>: <digest>. Pass refresh:true if the data may have changed." (every evidence tool takes `refresh`). Cross-agent rule in §8a-bis.
  - **Brief:** "Already checked" lines (source · check · when · result, deduped by check, newest 12) curated from the ledger before each prompt; facts dedupe by source + check key (a connect failure by source + code: one `ECONNREFUSED` fact, the higher confidence kept); open questions dedupe by their words.
  - **Lead chat:** `userMessage` and `chatOpening` get the full ledger (Lead only), the chat conclusions from during the run (`leadAnswerSchema.conclusion` → `brief.chatNotes`, persisted, Lead prompts only) and "fetch only what may have changed since, and say why".
  - **Cross-check** only when root-cause candidates sit in different repos, or one does and another repo was asked something; no candidate anywhere skips it. It returns a delta (`findingsDeltaSchema`: keep / replace / withdraw the candidate, new confidence, a note, only new evidence / ruled-out / questions), merged by `RepoInvestigation.applyDelta`; the prompt says not to re-check what's refuted or already checked, and to propose no new fixes.
  - **Limits in the prompts:** findings (summary 1200, 8 evidence, excerpt 600, …), RCA (title 160, summary 1500, rootCause.summary 200, short lists 5) and delta limits, from `REPORT_LIMITS` / `DELTA_LIMITS`.
  - **Redis:** every tool takes `db` (0–15; a second connection per db, selected by the app); `data_sources_list` shows each Redis source's default db (from its URL, never the URL); `redis_info` has `errorstats`. No stored setting, so no migration for it.
  - **Eager core tools:** `dbg-data` lists the core tools of the run's source kinds (plus `data_sources_list`) with `_meta["anthropic/alwaysLoad"]: true`, which Claude Code 2.1.x reads as "never deferred behind ToolSearch" (checked in the installed CLI 2.1.304).
  - **Fix memory** never indexes an inconclusive RCA (migration 27 drops ones indexed earlier); `memory_search` and triage frame results as "past runs, may not apply" with date and confidence.
  - **Network guard:** `nc`/`ncat`/`telnet`/`socat` to localhost / 127.0.0.1 / ::1 pass on to the local rules; remote hosts are blocked with "agents reach other machines only through the app's data tools…" (no more "never over SSH").
- **The Lead sees, controls and updates (top fix 6 part 1, step 4, 2026-10-20; findings "Lead visibility + control"):**
  - **Visibility:** the "who is working on what" reducer moved to `src/shared/run-activity.ts` (`ActivityReducer`, used by the chat row and the server). `RunActivityTracker` (Observer, tracks only runs that go live, cleared when the run ends) keeps per lane: agent, phase, doing/since, session id, tool and edit counts, the last 5 tool calls (label + ≤60-char redacted target), waiting / auto-approved approvals, latest outcome; unread Lead notes come from the inbox. `RunStatusDigest.render()` → `<run_status>` (≤1500 chars; detail drops before it's cut): mode (Manual/Auto), sandbox, status + phase, RCA title, a lane-aware fix line ("fixing shop-web since 11:04 UTC, 18 edits, auto-approved"), one line per lane. In every Lead prompt (`userMessage`, `chatOpening`, `chatTurn`, `leadQuestion`), never a specialist's, cross-check's, fix's or verify prompt (tested). Each lane's findings go into the brief as it finishes. Fix sessions get `check_lead_messages` (the fix prompt: between edits). Notes go only to lanes still working; a note to a lane that ended, or unread at run end, becomes a `leadNoteUndelivered` event ("shop-api never read the Lead's note: …").
  - **Control:** `LaneControls` (per run|repo AbortController, `AbortSignal.any` with the run's) in investigation, cross-check and fix (`runInLane`). `StopAgentCommand` (`run.agent.stop`, audited with `how` and `by`) via `AgentControl`: **wrapUp** aborts the session and resumes it with "report now, no tools" plus its unread notes (1 tool call, 2 min); if that fails, or **stop**: investigation → `InvestigationFailed("Stopped by you")` (synthesis lists it under evidence gaps), fix → `failed` with its real git diff; other lanes go on. Entry points: the activity row's menu (**Report now / Stop**, new shared `Menu`), `/stop <repo>` (bare `/stop` still stops the run), `POST /api/runs/:id/agents/:repoId/stop`, and the Lead's `stop: [{repoId, how}]` in `leadAnswerSchema`, accepted only on your turns for a working lane of this run (an agent's question or another lane is rejected and corrected). The Lead prompt names the real controls.
  - **RCA revision from chat (replace, no versions):** the Lead answering you has the bridge tool `rca_propose_revision` (`rcaRevisionSchema`: the full RCA in the solo contract, `rootCause.kind` and fix kinds included, plus ≤5 "what changed" lines) — a tool because the post-run chat answers in plain text. It becomes an `rcaRevision` approval (no migration: `approvals.kind` is free text) shown as **"Update the RCA"** with what changed and a before → after of title, root cause, confidence and fixes; a newer proposal replaces a pending one; never auto-approved. Approve → `RcaReviseCommand` (`rca.revise`, audited) replaces `runs.rca_json` (`revisedFromChat: {at, whatChanged}`; verification dropped, related kept) and publishes `rcaReady` (fix memory re-indexed; an inconclusive one stays out). Refused while a fix runs ("A fix is running: approve this when it ends."). The RCA tab shows "Updated from chat · HH:MM"; the chat card says "RCA updated". Fix it and Draft to Jira read the new RCA. Prompt rule: "rca is still old" / "update the rca" means propose a revision from what's known (ledger, chat conclusions, brief), re-fetch only what may have changed and say why.
- **One live connection per browser (findings bug 3, 2026-10-20):** 3+ tabs each held 2 EventSources (per run + app-wide) over HTTP/1.1, using up Chrome's 6 connections per host, so fetches queued for 5–54 s. Now: one SSE `GET /api/stream` (`LiveStreams`) carries app-wide changes plus the runs added with `PUT/DELETE /api/stream/:streamId/runs/:runId` (`{after}` replays per run: run seqs are per run, so this replaces `Last-Event-ID`). In the browser, tabs elect a leader with a Web Lock (`StreamCoordinator`); only the leader opens the connection (`LiveConnection`, re-adds every run after a reconnect, backs off 1 s→30 s when EventSource gives up) and relays every message over a `BroadcastChannel`; each tab's `LiveCache` writes its cache. A closed or crashed tab's locks are freed by the browser: the next tab takes over (lists refresh once) and the leader drops a closed tab's runs. Without Web Locks/BroadcastChannel a tab keeps its own single stream. Rejected: SharedWorker (no port-close event, so closed tabs need heartbeats; Chrome Android only from 148) and local HTTP/2 (needs a trusted localhost cert, touching passkeys and launchd).
- **Small fixes (findings 10–13, 2026-10-20):** "Fix finished" counts the real per-repo outcomes ("1 applied, 1 not needed"); a repo that needed no change no longer holds the status at "partial". Root-cause `location` is `repoId:path[:line]` or "" (operational/inconclusive causes go in the summary); the UI shows it as a copyable file pointer only when it parses (`parseCodeLocation`), else as muted text. Open questions dedupe by near-same words (`uniqueQuestions`/`sameQuestion` in `shared/text.ts`, ≥80% of the shorter question's words), used by the brief and the RCA assembly. Evidence kinds gained `cache` and `metric`; an agent's "other" from a known data source takes its source's kind (`EVIDENCE_KIND_OF_SOURCE`, applied as triage, findings and cross-check output arrive). `impact.since` shows as "Started <time>" only when it's an exact ISO instant, else as words under Impact (the "Since …, 00:00" was the browser parsing prose); a date-only timeline entry stays as written. Relative times tick: one `TickingClock` per tab (30 s, paused while hidden), used by every `<TimeAgo>`. Permission denials show when the gate decides them (`DenialReports`); a session's end adds only those the gate never saw. Disabled buttons (every variant) are a dashed outline with muted text, no fill or fade; busy buttons keep their look.
- Next from the findings: the remaining medium/low items.

**Shipped 2026-10-19 (not folded into the phases below):**
- **KMS credential access** for agents: a per-environment master key in the Keychain; `kms_verify` (checks a ciphertext decrypts, returns length/shape only), `kms_allow_host` (you approve a host once, per project), and `kms_fetch` (decrypts and GETs a DSP API server-side — the agent never sees the token, hosts must be approved). Generic to any project/DSP.
- **Agent authority + git archaeology** in the protocol: the run owner's messages are instructions; agents name a missing tool and carry on; for a regression they use `git log -p` / `git blame` first.
- **Adaptive pipeline:** a single-repo run does recon + investigation + RCA in one session, then a **fresh agent independently verifies** the root cause (RCA shows a verified badge). Multi-repo keeps the parallel specialists. Benchmark: equal-work Tracewise (verified RCA) beats a single Claude Code session doing the same job.
- **Delete runs and delete projects** from the dashboard (projects clean up their runs, data sources + Keychain creds, and KMS key/hosts).
- **Crash notification + self-heal:** a marker file detects an unclean restart and shows a dismissible banner; "Run Self-heal" starts a run on Tracewise's own repo with its server log, and "Apply & restart" (your confirm) rebuilds + restarts, a failed build leaving the server untouched.
- **Chat:** smooth streaming scroll, readable report tables, a "needs you" dot on a lane waiting for approval.
- **Fix:** an unhandled ssh2 `'error'` no longer crashes the whole server.

| Phase | Status |
|-------|--------|
| P0 Spikes | ✅ done (spikes #1–#14 in `docs/spikes.md`) |
| P1 Foundation | ✅ done |
| P2 Safety + server | ✅ done |
| P3 Dashboard | ✅ built — only the browser acceptance run with you is open (see below) |
| P4 Data sources (M1–M5) | ✅ done — M5's acceptance run is the same open item |
| P4b Machines, fixes, skills (M1–M5) | ✅ done (diagnostics, Kubernetes, fix actions, code fixes + FixReport, skills + own SKILL.md upload) |
| P4c Run modes (Manual / Auto) + model effort | ✅ done |
| Browser: any site on request (asks in Manual), Lead chat gets Chrome | ✅ done (§9.2 rule 3) |
| **P4d Claude integration** | 🟡 **in progress** — steps 2 and 3 done, fast chat and the UX-test fixes done; only step 1's remaining real runs with you on Parallel are left |
| P5 Jira | 🟡 in progress — Jira **read path done**: `JiraGateway` (bugs only), **My work** page + start-from-ticket (`jiraPrepareRun`, ownership via accountId). **Direct Jira login built (2026-10-19, needs your one consent click):** Settings → **Jira** → Connect gives Tracewise its own read-only Atlassian OAuth login; reads then go straight to Atlassian's MCP server from Node, no model (`McpJiraGateway`, ~0.5 s per read, spike #15); without it the warm Claude proxy (`ClaudeJiraGateway`, cold ~15s / warm ~2.8s) is the fallback. **Approve-only Jira writes built (2026-10-20, §9.3):** a run started from a ticket drafts "In Progress" at start, "In Review" on success (fixed statuses, not a setting) and the RCA as a comment; "Draft to Jira" on any RCA tab; each draft waits in Approvals with its exact payload; Approve sends it through Tracewise's own Atlassian login (direct MCP, no model), failures show why with **Send again**. Needs your Reconnect in Settings → Jira to grant `write:jira` (the login is "Read only" until then); the first real approval is yours. **Bitbucket Pipelines dropped** (user doesn't use Bitbucket Pipelines, 2026-10-19). The Bitbucket connection is kept (access token in Keychain + Settings → Bitbucket panel + project `bitbucketWorkspace` / repo `bitbucketRepo` fields) for a future hosted Tracewise, where runs get their code from Bitbucket (§10 Bitbucket); not built now. **Agent use of per-env credentials: API tokens done (2026-10-20)** — `app_credentials_list` (id, label, kind, host; never a secret) and `app_request` (server-side HTTP with the token injected, only to the credential's host or the environment's app URLs, no redirects, echoed token scrubbed); an approved action under one policy (`APPROVED_ACTION_POLICIES` in `fix-actions.ts`, a verdict per environment, read by the chain and the data tool service): Manual asks, Auto approves on the record; **production asks you for every call, in Manual and Auto** (the deliberate exception to "production is read-only", your decision 2026-10-20; the approval reads `PRODUCTION · …`, responses PII-masked); fix actions stay refused there. Audited as `credential:app_request` with the environment, without the value or the response. **Login credentials done (2026-10-20, simple logins only; MFA, OTP, captcha and SSO not planned)** — an agent reads the app's login code and proposes a login recipe (`app_login_recipe_propose`: POST path, body field names, token JSON path, how the token is sent, optional lifetime; no secrets), a confirmation you approve in every environment and mode, audited as `confirm:app_login_recipe_propose` and shown read-only on the credential row (clearable); `app_request` then logs in server-side (password from the Keychain, only in the login body), keeps the token in memory per run (one login at a time per credential, reused until its lifetime, one re-login + retry on a 401, dropped when the run ends) and scrubs password and token from answers; same verdicts and guards as API tokens (§9.5). Migration 25 (`project_credentials.login_json`). Left: editing a comment draft before approving (follow-up) |
| P6 Slack | ⬜ not started |
| P7 Ops + hardening | ⬜ not started |
| P9–P13 Post-P7 backlog | ⬜ approved 2026-10-20, queued after P7 (§18a): P9 investigation depth → P10 proactive → P11 learning → P12 workflow → P13 Tauri, then hosted/team; P8 Docker dropped; no Confluence |

**Next step: P4d Claude integration.** Everything Claude does in Tracewise uses **your Claude subscription** through the
Claude Code CLI (`claude -p`, logged in with claude.ai) — **never the Anthropic API**: no API key, no Anthropic SDK calls,
and `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` stay stripped from every process (already enforced in `ClaudeCommandBuilder`).
1. **Real-Claude test runs** of everything built since P3 (the automated tests use a fake CLI):
   - a full RCA from the browser with Claude in Chrome on the sample shop (this is also the P3 / P4 M5 acceptance run)
   - Fix it, both Manual and Auto
   - an approved skill used by an agent
   - model effort reaching the session
   - a fix action on staging
   - a run's tool calls through the data bridge

   With you, on your subscription; fix what they find.
2. ✅ **Claude login health** (§10b, moved up from P7 for Claude) — done 2026-10-17:
   - `ClaudeAuthMonitor` runs `claude auth status` (same CLI, same subscription-only env as runs) at startup, every 5 minutes, and before starting a run, a fix or a chat with the Lead; a signed-out / non-claude.ai / missing CLI refuses with HTTP 503 `CLAUDE_UNAVAILABLE` and the reason ("Claude Code is signed out. Run claude in a terminal, then /login.").
   - Inside runs, a stream-json assistant message with an account `error` (`authentication_failed`, `rate_limit`, `billing_error`, …) ends the session as `ClaudeUnavailableError` with the CLI's own words, and `ClaudeAuthWatchSessionRunner` re-checks the sign-in at once.
   - Dashboard: a Claude chip in the rail (opens Settings) and Settings → **Claude** (account · plan, Check again); changes arrive over the live stream `/api/stream` (`claude` event), no polling.
   - Not built (deliberately): queueing new runs / pausing live runs until you sign back in (§10b table) — a run that can't start says why instead.

   Original scope:
   - **Detect:** `claude auth status` checked at startup, every 5 minutes and before every run (no model call, so no usage). Also catch the usage-limit and logged-out signals inside runs.
   - **Show:** a Claude chip in the dashboard and Settings → Integrations; a run that can't start says why instead of failing.
   - **Recover:** guided re-login (`claude` → `/login`), done by you.
3. ✅ **Claude inside the app** for small tasks — done 2026-10-17:
   - `QuickClaudeTasks.ask(runId, prompt, schema)`: Haiku through the same `ClaudeCommandBuilder`, session runner and structured-output checks as runs, with `--restricted --tools "" --disable-slash-commands` (spike: only `StructuredOutput` left, no skills; ~4 s on your subscription).
   - First use: `RunTitleWriter` gives a new run a title of ≤ 60 characters in the background (reports already that short are skipped); stored in `runs.title` (migration 15), announced as a `titled` event so lists refresh; the RCA's title still wins. A failure only logs a warning.

   Original scope:
   - always a short `claude -p --restricted` session on your subscription (Haiku), through the same `ClaudeCommandBuilder` and isolation rules as runs
   - never a direct API call

**From the first real run with you (2026-10-17):**
- ✅ **Live runs:**
  - agent text streams as it's written (`--include-partial-messages`, drafts never stored);
  - sessions answer as soon as the CLI prints its result (it takes ~1.4 s more to exit);
  - the Lead answers chat in plain streamed text when no agents run, and its prompt states the fix status;
  - the chat follows the bottom through the virtualizer with a "N new" button, and no longer flickers: TanStack Virtual's `anchorTo: "end"`, `scrollToEnd()` and `directDomUpdates` replaced the raw `scrollTop` writes that made it skip measuring new rows, so a row was painted at its 90 px estimate on top of the next one;
  - an e2e frame sampler replays a real-run burst: 19–20 overlapping frames before the fix, 0 after;
  - an activity row stays across a resumed session;
  - a live "who is working on what" row;
  - tool bursts as one line;
  - Auto approvals as a step mark;
  - batched list refreshes;
  - cross-check hand-offs labelled.
- ✅ **Safety:** paths in Bash commands are checked against the repos (`cd` and `..` included): denied in Auto, asked in Manual.
- ✅ **Fixes:**
  - fix diffs are limited to the repo folder (a repo inside a bigger git repo picked up unrelated changes);
  - forms opt out of the React Compiler (`register`/`reset` lost saved values); web tests now compile like the build.
- ✅ **Run speed:** the run took 6 m 37 s; the cause was known at 0:38 and about two-thirds went into writing JSON reports.
  - Lean output contracts (`*OutputSchema`): findings carry ≤ 8 evidence items with ≤ 600-character excerpts and no diff, keep "questions for you" (`openQuestions`) apart from "questions for another repo" (`askOtherRepos`), and have a stored superset so old runs load.
  - A cross-check runs only when root causes are in different repos, nobody found one, or a repo asked another (not for product questions).
  - The Lead writes only the RCA narrative; `assembleRca` adds the evidence, ruled-out hypotheses, questions and gaps from the checked findings.
  - Answer first: triage's `likelyCause` and each specialist's conclusion show in the chat as soon as they're known.
- ✅ **Fast Lead chat** (your go-ahead, 2026-10-17): plan in `docs/plans/2026-10-17-fast-lead-chat.md`.
  - Before: "hi" took 53.9 s (1.5 s start + 52.4 s Opus thinking at High), with typing dots only.
  - Measured after, on run d513d0ea with your subscription, Opus at chat effort Low:

    | Message | Accepted, "Thinking…" shows | First word | Done |
    |---|---|---|---|
    | "hello": Lead opened (`claude` started, session resumed) | 0.3 s | 5.5 s | 6.7 s |
    | "hi": same open Lead | 0.26 s | 3.4 s | 4.6 s |

  - Then a warm "hi" took 13.1 s: the chat resumed the whole investigation (118k cached tokens) and re-sent the brief every message.
  - Task 7 (your call: both): chat opens its own compact Lead on Sonnet (Settings → Chat model) with the RCA once; later messages send only a state line and your text. Measured on run d513d0ea, Sonnet at Low:

    | Message | "Thinking…" shows | Answer shows | Context |
    |---|---|---|---|
    | "hi": compact Lead opened (`claude` started, new session) | 0.44 s | 5.6 s | 29k tokens |
    | "hi": same open Lead | 0.30 s | 3.2 s | 29k tokens (24k cached) |

  - Tasks:
    1. Chat effort (default Low).
    2. Turn events + Stop.
    3. Send returns at once + "Thinking…" row.
    4. Interactive Claude process.
    5. The Lead stays open after a run (15 min idle).
    6. Measure.
    7. Compact chat Lead on Sonnet; only your message per turn.
  - Spike: one process handles several turns (warm turn: first token after 0.99 s), interrupt works, `--resume` works with stream-json input.
- ✅ **From your use on 2026-10-17/18:** New run opens straight to its form (Settings load with the app; buttons in the pinned footer; large dialogs 600px); data-source copy for unsaved environments; every empty state centred; the project picker follows the run you open; chat answers get 80 tool calls and wrap up from what they found at the limit; GitHub-flavoured Markdown (tables, section headings) in chat and in the RCA; your report opens the conversation; in a narrow window an open run gets the whole height.
- **Left in P4d (needs you, on Parallel):** a full RCA where agents use Claude in Chrome; Fix it in Manual and in Auto; an approved skill used by an agent; a fix action on staging (Parallel has production only: needs a staging environment).

Then **P5**. Before it, spike #9 needs you: run `claude`, then `/mcp`, and authenticate **Atlassian** (and **Slack**
for P6) so the Jira/Bitbucket tool names can be recorded.

**Open items:**
- **Acceptance run with you** (P3 + P4 M5; part of P4d step 1): a real RCA from the browser with Claude in Chrome, on Parallel.
- Optional, offered: a GitHub token for skill sources (5,000 requests/hour instead of 60).

**Working rules to keep** (also in `CLAUDE.md` and memory):
- **Git:** one step at a time, wait for your approval at each step; no AI/Claude wording; author Simran Singh Jatana.
- **Jira:** never write to Jira without your explicit permission.
- **Safety:**
  - production is read-only (one exception: each `app_request` there asks you, even in Auto; §9.5)
  - secrets are write-only (Keychain), never in argv, env, files, logs or tool output
  - never ask you to paste secrets
- **Runs:** independent of your own Claude Code (no user settings, CLAUDE.md, skills, plugins, MCP, hooks or auto-memory).
- **UI:**
  - no native selects or controls; no toasts
  - one-line copy; errors under their field
  - fixed-height modals
  - growing lists as full-height tables with pagination at the bottom
  - dropdowns sized to their longest option
- **Code:**
  - no `any`; no deprecated APIs
  - lookup maps over switches
  - two form fields per row
- Bash runs unsandboxed for this project.

> Progress:
> - ✅ **P0 spikes** (`docs/spikes.md`)
> - ✅ **P4 data sources** (milestones M1–M5 done; only M5's acceptance run with you is open; machines, fixes and skills followed as P4b)
>   - ✅ **M1 foundation:** data sources per environment (PostgreSQL, MongoDB, Redis, Coroot, SSH server) in the project editor with write-only credential fields (Keychain; "Saved ✓ · updated …", Replace, Clear; audited without values); migration 5; `dbg-data` MCP bridge in every agent session with `data_sources_list`; every result redacted (exact secrets + credential shapes) and size-capped; leak checks on argv, env, MCP config, API responses and audit log.
>   - **Design change vs §9.5 (2026-10-16):** secrets never leave the Tracewise server. `dbg-data` is a thin forwarder (like the approval bridge) that holds only the session token; the server reads the Keychain and runs every connector itself. Same guarantee (agents never see secrets) without the per-run socket, one-time tokens, or a second process holding credentials.
>   - ✅ **M2 databases:** read-only tools for PostgreSQL (schemas, tables, describe, indexes, query ≤100 rows, explain; SQL guard + `BEGIN READ ONLY` + timeout), MongoDB (collections, find, aggregate, count, explain, indexes, sample schema; no `$out`/`$merge`/server-side JS; secondary reads outside local) and Redis (fixed read-command allowlist, SCAN never KEYS, size caps). PII masking (fields/paths + detectors; always on in production), Test connection with "this user can write" warnings, one reused connection per source per run, drivers loaded on first use. Proven against real PostgreSQL 16, MongoDB 7 and Redis 7 in Docker (`npm run test:databases`), with superuser/root credentials so the app's own walls are what's tested.
>   - ✅ **M3 logs:**
>     - ✅ **Coroot (decision 2026-10-16):** use Coroot's **official MCP server** (`/mcp`, Coroot 1.20.2+; you run 1.27.4) instead of our own Coroot API client. The Tracewise server is the MCP client: a service account's API key (Keychain) as `Authorization: Bearer`, one session per source per run, pinned to the configured project (name or id) via `select_project`. Agents get 14 allowlisted read tools as `coroot_*` (apps, status, alerts, incidents, nodes, traces, metrics, logs); `resolve_alerts`, `investigate_anomaly` and project switching are never offered and refused in code. Results get PII masking (always in production) and redaction like the databases. Test connection reads the key's role and warns unless it's Viewer. Proven against a fake Coroot MCP server (bearer auth, per-session project, write-tool trap). PII detectors no longer mistake log timestamps and IPs for phone numbers.
>     - ✅ **Server logs over SSH:** `ssh2` in the server (key, key + passphrase, or password from the Keychain). The first Test connection shows the host key fingerprint (same as `ssh-keygen -l`); you trust it, a changed key blocks the connection, and a new host/port must be trusted again. Test connection then discovers Docker containers, PM2 apps, running systemd services and common log files; you switch on the ones agents may read (or add a file path; secret files such as `.env`, keys, `.ssh/` and `/etc/shadow` are refused). Host key and targets have their own audited endpoints and columns (migration 6). Agent tools: `server_log_targets` and `server_logs(target, since?, until?, contains?, lines ≤ 500)`; commands come only from `RemoteLogCommandBuilder` (branded type, every value single-quoted, control characters refused, `contains` as `grep -F`), with a 20 s timeout and 512 KB cap per command, then redaction and PII masking. Docker and journald apply the time window in UTC; PM2 and plain files return the newest lines with the server's UTC offset. Root logins get a "use a dedicated user" warning. Proven against real OpenSSH in Docker (`npm run test:databases`): trust flow, key and password sign-in, discovery, injection attempts (`'`, `$()`, backticks) leave the server untouched.
>     - Changed from §10 below: Coroot keeps its own `coroot_query_logs` (richer filters) instead of sharing one `logs_query` with servers, and `logs_tail` is `server_logs` without a window. Parsing timestamps inside plain log lines is left out.
>   - ✅ **M4 fix memory:** an SQLite FTS5 index (`fix_memory`, porter stemming) over each RCA's title, symptoms, root cause, files and fix; results join back to `runs.rca_json`, so nothing is stored twice. `FixMemoryIndexer` (Observer, subscribed after RunManager) indexes every `rcaReady`; migration 7 indexed the RCAs saved before it. Triage starts with the top 3 similar past RCAs of the project, fenced as data to verify; every agent has `memory_search(query, limit ≤ 5)`, scoped to its project and never returning its own run. Free text becomes quoted prefix terms (FTS syntax in the input is just words), ranked by bm25 with title and root cause weighted highest. `GET /api/memory` (search, filters for environment / severity / fix status, sort by best match / date / severity / title, server-side paging with a total) and the **Memory** page: a fixed-height table (sortable headers, filters, pagination at the bottom, view kept in the URL; follows the rail's project filter; refreshes on `rcaReady` without polling). `DataTable` + `Pagination` are shared components for the other lists.
>   - Also: no deprecated APIs anywhere (CLAUDE.md rule); `@typescript-eslint/no-deprecated` now type-checks `eslint.config.js` too, which moved from the deprecated `tseslint.config()` to ESLint's `defineConfig()`.
>   - **UI changes (your review, 2026-10-17):** typing `/` in the run composer opens a full-width command menu (replaces the command chips); no toasts anywhere (answers and failures appear in the chat, other results inline next to the control); the chat hides the CLI's `StructuredOutput` step and shows the RCA as a compact card; no usage meter in the run header; scrollbars hidden on scroll panes.
>   - ✅ **M5 Chrome + acceptance** (built; the acceptance run with you is the one open item):
>     - ✅ **Claude in Chrome runs:** a `BrowserPolicy` (Strategy) gives `--chrome` to triage and to the specialist of a **frontend** repo when the environment has app URLs; backend specialists and the RCA phase get none. Their prompts list the URLs they may open, how to load the browser tools (ToolSearch), to record browser evidence, and the login rule (never type passwords; stop and ask). Only debugging tools are granted; `file_upload`, `upload_image`, shortcuts and browser switching are always denied. Existing guards still apply: navigation only to the environment's URLs, interaction allowed on local / approved on staging / refused on production. Settings has a **Browser for frontend bugs** switch (on by default; off when Chrome isn't running).
>     - ✅ **Runnable fixture:** `npm run fixture:shop` serves the sample shop (web http://localhost:5180, API :3010, separate process) with the planted bug visible in the browser ("Cannot read properties of null (reading 'toFixed')").
>     - ✅ **Secret leak test (G5b):** canaries in every secret field of every source kind, real data tool calls, the agent repeating the answers; then argv, env and stdin of every CLI process, MCP configs, every SQLite table, server logs, both SSE streams and the API are searched: **0 hits**. A planted leak is reported with each place it appears. SSH key-parsing errors no longer quote key bytes.
>     - ✅ **Review changes (2026-10-17):** a **dev** environment between local and staging (same safety family as staging: browser interaction and machine fixes need approval; sandbox recommended); wider, shorter data-source dialog; collapsible sidebar; adjustable chat width.
>     - Next: the acceptance run with you (a real RCA from the browser, with Chrome).
>   - ✅ **One SSH key for every server (your request, 2026-10-17):** Settings → **SSH keys** saves a key once: picked from `~/.ssh` (the server reads the file; config `DEBUG_AGENT_SSH_DIR`) or pasted, with an optional passphrase. The key is parsed on save (a wrong passphrase, a public key or an unreadable file is refused with a fixed message, never ssh2's text) and only name, type and SHA256 fingerprint come back; the key and passphrase live in the Keychain (`ssh-keys/<id>/…`). Each server source picks a key (`sshKeyId`; new servers preselect the default; "this server only" keeps the old per-server key or password). Connectors get the saved key in place of the server's own; a key in use can't be removed (the error lists the servers). Migration 8, audited commands, real OpenSSH sign-in with a saved key, and the leak test covers a saved passphrase-protected key (0 hits).
> - ✅ **P4b machines, fixes, skills** (milestones: M1 diagnostics over SSH → M2 Kubernetes → M3 fix actions on local + staging → M4 code fixes + FixReport → M5 skills)
>   - ✅ **M1 machine diagnostics:** `server_diagnose(source, check, target?)` on every server source (saved SSH keys work): system (overview, memory, disk + inodes, top processes by name, open files, clock drift), OS (kernel log, OOM kills, failed units, unit state + restarts), network (listening ports, sockets), Docker (containers incl. exited, inspect with env values dropped, stats, events since T, Compose projects), runtimes (PM2 apps without env, `nginx -t`). A fixed catalog builds every command; the only variable part (container, unit, time) is validated and quoted; read-only, so no approval in any environment. New specialist **`dbg-infra-debugger`** (server icon) for problems below the app. Proven on real OpenSSH (checks run, Docker absence reported plainly, injection refused).
>   - ✅ **M2 Kubernetes (read-only):** a **Kubernetes** data source (kubeconfig in the Keychain and in server memory only; context + default namespace). Agent tools: `k8s_pods` (unhealthy first: CrashLoopBackOff, last exit OOMKilled), `k8s_events`, `k8s_describe` (pod, deployment, statefulset, daemonset, service, ingress, hpa, node; env names only, Secret references by name, exec-probe commands hidden), `k8s_logs` (incl. previous), `k8s_rollout_history`, `k8s_resource_usage` (requests/limits vs metrics API), `k8s_hpa`, `k8s_nodes`. Never reads `Secret` objects or ConfigMap contents; every call has a 20 s deadline. Test connection reports the version and pod count and warns when the credentials can delete pods, patch deployments, create pods or read Secrets (no warning for a `view` role). Proven on real k3s (testcontainers) with canaries in a Secret and an env value; the leak test covers a kubeconfig token. Data-tool errors now include their cause ("fetch failed: …").
>   - ✅ **M3 fix actions (local, dev, staging; each approved):** `server_fix` (restart/start a container, empty a container log, prune stopped containers + dangling images + build cache, restart/reload a systemd unit, restart/reload a PM2 app, stop a process with SIGTERM or kill it with SIGKILL as a separate approval, vacuum the journal) and `k8s_fix` (rollout restart, rollout undo, delete a pod that has a controller, scale 1–50 with the old count returned). The app builds every command; agent values are validated and quoted. The approval shows the action, the exact command (kubectl equivalent for Kubernetes) and how to undo it. Three walls: fix tools are never in `--allowedTools`; the chain's new **FixActionHandler** denies them in production and in investigate-only runs and asks in every other mode (auto-edits included); the data tool service runs one only against a matching approval it consumes once (same run, same arguments, within 10 min) and refuses production itself. Each run records the check before and after (`docker_inspect`, `unit_status`, `pm2_list`, `top_processes`, `disk`, new `docker_disk`; Kubernetes waits for the rollout or the replacement pod) and the real exit code, and is written to `audit_log` (who approved, approval id, command, result). Kubernetes Test connection now warns about write rights only in production (staging needs them for fixes). Proven on real OpenSSH (unapproved call refused, approved SIGTERM stops the process, exit code 127 reported, production refused) and real k3s (scale, rollout restart, rollout undo, delete pod). Not yet: config-file edits, ownership fixes, Mac launchd/brew actions, Compose recreate, custom command (38t).
>   - ✅ **M4 code fixes + FixReport (38q, 38r, 38u):** **Fix it** on the RCA tab or `/fix` in the chat, on a finished run whose RCA proposes a change. Each such repo's specialist **resumes its own investigation session** in that repo (`cwd`, its CLAUDE.md, other repos read-only), applies the change, runs the repo's own tests/lint/typecheck/build, re-checks the page in Chrome for frontend repos, and returns a schema-checked **`FixReport`** (outcome applied / partial / failed / notNeeded, checks with exact commands, UI before/after console errors, machine actions, rollback, risks). Edits go through the permission chain (Manual asks, Auto doesn't). **The diff comes from git, not the agent:** `git stash create` snapshots the working tree beforehand without touching files, so your own uncommitted work is never counted; new files are included. A crashed session is reported as failed with whatever it changed on disk. The app merges the reports into the RCA in code (`fix.status` applied / partial, real diffs, "Fix check (repo): …" verification lines that a later fix replaces) and the Lead posts a summary in the chat. New run status **`fixing`** (approvals suspend it like any phase); however it ends — done, failed, stopped, timed out, or the app restarting — the run returns to **succeeded** with its RCA. New phase `fix` (120 tool calls / 60 min), events `fixStarted` / `fixFinished` (hand-off card + outcome notice in the repo's lane), migration 10 (`repo_investigations.fix_json`), RCA tab "Fix it" / "Fix again" and per-repo fix reports. Tests: real git snapshot/diff, merge rules, states, orchestrator (resume, crash, stop), HTTP end to end on temporary git repos in Manual (Edit approved, file really changed, git diff in the RCA) and Auto (approved via `auto`).
>   - ✅ **M5 skills (38e–38i):** a **Skills** page (rail) and Settings → **Trusted skill sources** (GitHub `owner/repo`, defaults `anthropics/skills`, `obra/superpowers`). **Find** searches the sources' default branch (GitHub API unauthenticated: listings cached 10 min, trees once per commit; a source that can't be read is named, the rest still show). **Review** shows every file at one exact commit, SKILL.md first, with a warning when the skill bundles scripts (extension, shebang or executable bit). **Install** pins that commit to `~/.debug-agent/skills/<name>@<sha>/` (files never executable; only trusted sources; a name taken by another source is refused), audited (`skill.install` / `skill.change` / `skill.update` / `skill.remove`). You pick **all agents or specific ones** (Lead + each specialist) and can switch a skill off. **Spike #13** showed `AgentDefinition.skills` doesn't limit a main-thread agent, so each session gets its own `--plugin-dir` plugin (`tracewise-skills`) holding only its agent's skills, the `Skill` tool is granted, and the new **SkillScopeHandler** allows `Skill` only for `tracewise-skills:*` (the CLI's bundled skills are denied, in every mode); scripts still go through the chain as Bash. **Updates:** checked a minute after start and daily (and on demand); an update is offered only when the skill's folder changed (git tree id), shown as a diff to approve; runs keep the pinned version until then. **`skill_suggest(query, reason)`** lets an agent ask for a skill: it lands on the Skills page under "Asked for by agents" (with the run) instead of blocking the run on an approval; agents never install anything. **RCA:** skills an agent used are added to "Related" with source@sha. **Your own SKILL.md** (your request, 2026-10-17): Installed → "Add SKILL.md" (choose or drop a file up to 256 KB, preview, agents, Install); name and description from its front matter (errors under the file), pinned by its git blob id, listed as "Uploaded file", a re-upload replaces it, never checked for updates, a name taken by a GitHub skill is refused, audited as `skill.upload` with name, size and hash only. Migration 11. Proven against the real `obra/superpowers` (15 skills; systematic-debugging's executable `find-polluter.sh` flagged) and `anthropics/skills` (20); tests with a fake GitHub (listing, files, diff, rate limit), the catalog (pinning, assignment, update rules), session plugin + Skill scope, the HTTP API, and the page (review → install for chosen agents).
> - ✅ **P4c run modes + model effort (your request, 2026-10-17; §9.6, §9.7):** runs are **Manual** or **Auto** (Investigate / Ask first / Auto edits retired; migration 9 maps stored runs and the default to Manual). In Auto the gate answers every chain question itself: the approval is still created, approved at once via `auto` with "Approved automatically (Auto mode).", shown in the chat and the Approvals page, and never pauses the run; denials (production writes, secrets, `ssh`, destructive commands, out-of-scope paths and URLs, Jira writes) are unchanged. Fix actions in Auto run without asking and are audited with actor `auto`. `/mode manual|auto` switches a live or finished run (every session of the run follows from its next prompt; audited `run.mode`); the run header shows the mode (Auto highlighted) and model · effort. Settings → **Model effort** (Default, Low, Medium, High, Extra high, Max) is stored on each new run and passed to every session as `--effort`. Two runs never work in the same repos at once (the investigate-only exception is gone). Tests: Auto approvals recorded without pausing, every hard block still denied in Auto, fix action in Auto, `/mode` on every session of one run only, `--effort` flag, Settings effort saved; E2E stops its run so the next one can start.
> - ✅ **P3 dashboard** (built; your UX review was done through many rounds of feedback; only the browser acceptance run with you is open): `npm run check` (typecheck, lint incl. react-hooks 7 + jsx-a11y, **225 tests**, bundle budget) and `npm run e2e` (**6 Playwright tests**, fake Claude CLI) green.
>   - **Server:** settings, chat with a live or finished run's Lead, SSE resume via `Last-Event-ID`, dashboard hosting with SPA fallback (missing files stay 404), sign-in link, RCA as Markdown (`/api/runs/:id/rca.md`), history filters on `GET /api/runs` (environment, status list, trigger), `trigger` in run summaries.
>   - **Sandbox question (§14):** runs started without an answer wait in `awaitingSandboxChoice`; the Lead asks in chat with your last answer for the project pre-selected and a per-environment recommendation; Yes/No or `/sandbox on|off`. CLI runs fix it up front.
>   - **Fixes found on the way:** production read-only enforced in the project schema; runs are registered before execution starts (early events were missed); SSE frames parsed in the right shape; a chat message no longer gets the agent-facing fallback.
>   - **Web:** shell + rail, Overview, Runs (server-side filters, search, lanes per repo, Conversation / RCA / Evidence / Changes, approvals and sandbox cards inline, usage meter + limit in the header, copy RCA as Markdown), New run, Approvals, Projects + editor, Settings, ⌘K command palette, `n`, `g` + key, `?` shortcuts.
>   - **Components from scratch (WAI-ARIA):** Select, Tabs, SegmentedControl, Switch, Dialog, Toast, fields, palette combobox. Libraries: Floating UI, TanStack Virtual, react-markdown + rehype-sanitize. Shiki deferred.
>   - **Accessibility:** axe in component tests, and in the browser on every page in light and dark **including colour contrast**; light and dark tones retuned to WCAG AA.
>   - **Bundle:** main chunk 123 kB gzip (budget 150 kB, checked by `npm run size`); the New run form and the palette load on demand.
>   - **Projects:** ids are generated from names (unique, never typed; saved ids stay fixed); General holds the project and its repos. **App URLs belong to the project's environment**, each with a generic label ("Web app", "Admin panel", "API"), as many as needed; migration 3 converted the old per-repo URLs.
>   - **Sign-in (replaces the boot token):** first visit creates the one local account (username + password), then offers Touch ID; afterwards "Sign in with Touch ID" or the password. 30-day sessions survive restarts; Settings → Account adds/removes Touch ID, changes the password (signs out other browsers), signs out; `npm run account:reset` for a forgotten password. Migration 4 adds `account`, `passkeys`, `sessions`.
>   - **Background service (P7 item pulled forward):** `npm run service:install` installs a LaunchAgent (start at login, restart on exit, logs in `~/.debug-agent/logs`), so the server never needs a terminal; closing the lid only pauses it.
>   - **Deviations:** global SCSS partials with flat hyphenated class names instead of CSS Modules; code-based routes.
>   - **Moved:** Memory search to P4 (it needs the FTS5 index built there). Message reactions not built (no server concept for them yet).
> - ✅ **P2 safety + server**: typecheck + lint + **197 tests** green.
>   - **Real-run acceptance (Opus, subscription):** agents paused for approval, approved `node` reproductions ran, everything else was denied, and the RCA came back with **high** confidence and the correct root cause.
>   - **Leak check:** a planted secret appeared **0** times in stored events and approvals; the agent refused to read it.
>   - **Added during P2:**
>     - **Hub-and-spoke context:** Run Brief + one cross-check round (§8a-bis).
>     - **Way A messaging:** `ask_lead` / `check_lead_messages`, a de-duplicated inbox, per-agent question limit, every message in the timeline.
>     - **Cross-run safety:** two runs that may edit can't share a repo.
>     - **Read-only shell commands** are scoped to repo paths.
>   - **Permission chain:** 11 handlers.
>   - **Approvals:** the broker (timeout, stop, first decision wins) and the MCP approval bridge with per-session tokens.
>   - **Session policy:** guarded, with three layers: Claude Code deny rules + disallowed tools + our chain.
>   - **Environment profiles:** an Abstract Factory per environment.
>   - **Persistence:** SQLite with migrations, run/event/approval/audit stores.
>   - **Application:** CommandBus, RunManager, Facade.
>   - **HTTP:** Fastify API with token + origin guards, cookie session, SSE replay + live.
>   - **Keychain:** a service using `security -i` over stdin.
>   - **Design note:** projects are stored as one zod-validated JSON document per project for now; data sources and machines (P4) get their own tables then.
> - ✅ **P1 foundation**: typecheck + lint + 65 tests green. Real end-to-end RCA on `test/fixtures/sample-shop` (Opus, subscription): triage → shop-web + shop-api investigated in parallel in their own `cwd` → schema-valid RCA with the correct root cause (`shop-web:src/api/quote.js:6`), contributing factors, and honest *medium* confidence (repro commands denied: approvals arrive in P2). Awaiting your review.
>
> Decisions:
> - **Runs on your Mac** (primary platform)
> - **Opus** for all agents (Haiku only for gateway lookups)
> - Staging read-only by default
> - Coroot: one instance or one per environment, both supported
> - Read-only DB users recommended, not required
> - SSH key and password both supported; `root` allowed, `dbg-logs` user recommended
> - ~36 working days
> - Time zone = your Mac's zone
> - **App logins: design B of `LOGIN-DESIGN.md`** (your decision, 2026-10-20): Tracewise logs in server-side with an agent-proposed, user-approved login recipe; simple one-request logins only, no MFA/OTP/captcha/SSO.
> - **Jira writes: direct MCP executor, no model** (2026-10-20; replaces "one isolated `claude -p` allowed exactly one write tool"). The approved payload goes to Atlassian's MCP server from Node through Tracewise's own login, so what is written is deterministically the exact payload you approved: no LLM in the write path to paraphrase, retry or pick another tool, ~1 s instead of a Claude session, and no subscription use. Kept from the old design: one approved payload, a write-only allowlist, nothing without your Approve. Rejected: **`claude -p` with one write tool** (a model could still alter the body or call it twice; slow), **writing through the read client** (its allowlist must stay read-only), **a queue that sends on reconnect** (would send without a fresh click).
> - **Jira reads: Tracewise's own Atlassian login, direct MCP, no model** (your go-ahead, 2026-10-19). Tracewise registers itself with Atlassian's MCP OAuth server (dynamic client registration, public client, PKCE S256) and asks for read and search scopes (every `read:*` / `search:*` Atlassian's MCP server publishes, plus `read:me read:account email offline_access`; never `delete:` / `manage:`; Jira write only, since 2026-10-20, see the update below). The Jira-only set is shown on consent but Atlassian rejects Accept with `invalid_request` (2026-10-20). A login must grant `read:jira:agent-interface search:jira:agent-interface read:me offline_access` and nothing unrequested; a stored client registered for other scopes is registered again; you consent once in the browser; tokens live in the Keychain (chunked: `security -i` takes one ~4 KB line, the tokens are ~9 KB). Reads call `searchJiraIssuesUsingJql` / `getJiraIssue` / `atlassianUserInfo` / `getAccessibleAtlassianResources` directly and are parsed with zod (~0.5 s instead of 3–15 s, and no 5-minute hangs). A hard allowlist of those four tools refuses anything else before a request. Why: every read was a Claude turn through the warm proxy. **Update (your call, 2026-10-20): the token also carries Jira write** (`write:jira:agent-interface`, from the server's `scopes_supported`), for the approved Jira actions of §9.3; never `delete:` / `manage:` or another product's `write:`. It's optional: a grant without it still reads, and `GET /api/jira/connection` says `jiraWrite: false` (Settings shows "Read only"); anything unrequested is still refused and the tokens dropped. Adding it changed the registration scope stamp, so the stored client is registered again and you **Reconnect** once to get it. The guard is unchanged: the four-tool read allowlist, plus writes only through `JiraActionExecutor` after your Approve; no auto-approve exists. Rejected: **the Claude proxy as the only path** (slow, spends your subscription, model copies the accountId), **borrowing Claude Code's own Atlassian token** (not ours; refreshing it would break Claude Code's login; reads its Keychain item), **an Atlassian 3LO app** (needs a developer-console app with a client secret, which a local or open-source app can't keep), **an API token** (you'd have to paste a secret, it has your full write rights, and orgs often block them).

## 1. Context

A **personal** debugging app that runs on your Mac and is organised **by project**. Every run produces a **complete Root Cause Analysis (RCA)**, built by Claude agents running **inside the affected repo(s) on your machine**. Each project has its own repos (frontend, backend, …), deployed applications, **MongoDB, PostgreSQL, and Redis**, and Coroot apps or servers, in **local, staging, and production** environments. You enter each environment's URLs, connection strings, and passwords once in the app. They're stored encrypted in the macOS Keychain and **used by the app without ever being shown to any agent**.

For any bug, you pick a project and an environment and describe the bug, or start from a Jira ticket or a Slack DM. A triage agent hands the bug to the right specialist out of 8. The specialists can:

- read and fix code in your local repo
- read **backend logs, errors, and traces from Coroot**, or, where a project doesn't use Coroot, **directly from its servers over SSH** (Docker, PM2, systemd/journalctl, log files) through fixed read-only commands; agents never get a shell
- query **MongoDB, PostgreSQL, and Redis (always read-only)**
- recall **similar past bugs and fixes** in the same project
- reproduce **frontend bugs in your Chrome via Claude in Chrome**

Everything runs on your **Claude Code subscription** (headless CLI, no API key). You control it from a local **web dashboard** and from **Slack**.

**Pain today:** finding a bug means manually jumping between the Jira ticket, Bitbucket pipeline logs, Coroot logs, MongoDB, the browser console, and the code. Context gets copy-pasted, nothing is recorded, and Jira updates are manual.

## 2. Goals

| # | Goal | Measure |
|---|------|---------|
| G0 | **Proper RCA for every run** | Every finished run has a schema-validated RCA (all sections in §10a present), with evidence citing `file:line`, log lines, queries, or screenshots; specialists run with `cwd` = the affected repo on your machine |
| G1 | Project-scoped runs | Every run is bound to one project + one environment and can span **all the project's repos**; agents only see that project's repos, URLs, data sources, and servers |
| G2 | Three entry points | Dashboard, Jira ticket (assigned to you), and Slack DM all produce the same run type; run starts < 3 s after the trigger is accepted |
| G3 | Full-stack evidence | A run can combine code, logs (Coroot **or** server), traces, MongoDB/PostgreSQL reads, and the browser console/network in a single investigation; agents use **one logs tool** regardless of where logs come from |
| G4 | Live visibility | Every message, tool call, specialist hand-off, and approval is streamed to the dashboard live |
| G5 | Safety by construction | Production = read-only everywhere; MongoDB + PostgreSQL read-only everywhere; Coroot read-only by design; the browser is limited to the project's URLs; no edit or shell command outside the read-only allowlist without approval |
| G5b | Secrets never visible to agents | Passwords and connection strings never appear in prompts, CLI args, env vars, config files, tool results, logs, SQLite, SSE, Slack, or Jira, and the API never returns them; verified by a leak test that searches all of those for planted secret values |
| G6 | Only your work, only with your permission | Jira: only tickets assigned to you, and **zero Jira writes without your explicit Approve**; Slack: commands only from your user ID; an RCA goes to someone else only to a recipient you allowlisted, after your Approve of the exact message |
| G7 | Routing quality | Triage picks the right specialist on ≥ 7/8 fixture bugs |
| G8 | Bounded usage | Turn cap + wall-clock timeout per run; subscription rate-limit status visible; **when the limit is hit, runs pause and resume automatically at reset** |
| G9 | History & memory | Runs, events, approvals, RCAs, and audit persist in SQLite; follow-ups resume the same session; **past RCAs are searchable and the top matches are shown to triage** |
| G9b | One clock | Every timestamp (Coroot, server logs, DB, Jira, browser) is normalised and shown in your time zone, so evidence lines up on one timeline |
| G9c | Production data hygiene | Configured PII fields (email, phone, tokens, …) masked in production results **before** agents see them; raw run events auto-deleted after N days (RCAs kept) |
| G9d | Always on | Server + Slack bot start at login and restart on crash (launchd) |
| G10 | Code quality | Strict TS with zero `any`, OOP, DRY, SOLID, all patterns in §6 unit-tested; typecheck, lint, and tests all pass |

## 3. Scope

**In:** projects/environments management, 3 triggers (Bitbucket Pipelines dropped 2026-10-19), 3-phase RCA runs (triage → per-repo investigation → RCA synthesis), 9 agents (triage + 8 specialists), multi-repo runs, read-only connectors (Coroot, server logs over SSH, MongoDB, PostgreSQL, Redis), Claude in Chrome frontend debugging, approvals (dashboard + Slack), Jira read + approved writes, Bitbucket failed pipelines, Slack bot, past-fix memory, time-zone normalisation, PII masking, retention, pause-on-limit, launchd auto-start, history, audit.

**Machines:** any Linux host, Docker/Compose, Kubernetes, and your Mac, for any runtime. Diagnose everywhere; **fix on local + staging with approval**; production read-only (§10d). **Code fixes** run inside the affected repo on your Mac and report back to the Lead.

**Out (this horizon):** any change to production machines or data; deployments; multi-user / hosted mode; opening Bitbucket PRs; automatic fix branches / commits; writing to any database, Redis, Coroot, or server; automatic fixes in production; message queues and error trackers; non-Chromium browsers.

## 4. Tech stack

| Layer | Choice | Why |
|-------|--------|-----|
| Language | **TypeScript 6.0 (strict)** on **Node 26** | One language end to end. TS 7 isn't supported by `typescript-eslint` yet |
| Agent engine | **Claude Code CLI, headless** (`claude -p --output-format stream-json --verbose`) on your **subscription** | Verified on your Mac: `apiKeySource: none`, streams typed events. Anthropic's docs require API-key auth for apps built on the Agent SDK, so we drive your own Claude Code instead |
| Event types | `@anthropic-ai/claude-agent-sdk`, **type-only** | stream-json uses the SDK message schema |
| Browser debugging | **Claude in Chrome** (`--chrome`) | Your Chrome + logins, console + network + DOM + screenshots. Needs a subscription login, which you have |
| Data connector | **Own read-only `dbg-data` MCP server** (stdio, in this repo): **Coroot + MongoDB + PostgreSQL** tools in one process per run | One place enforces read-only and secret handling for every data source (DRY). Coroot tools forward to Coroot's official `/mcp` (1.20.2+) from the server, through a read-only allowlist (M3). Third-party DB MCP servers take credentials through env/args, which the agent could see with `ps eww` |
| DB drivers | **`mongodb`** (official driver), **`pg`** (node-postgres), **`redis`** (node-redis) | Mature, typed; used only inside `dbg-data` |
| Memory search | **SQLite FTS5** (built into `node:sqlite`) | Full-text search over past RCAs, with no extra service |
| Time zones | **`Intl` / `Temporal`-free ISO handling** + IANA zone from Settings (default: your Mac's zone) | No date library needed; every `LogEntry` carries an absolute instant |
| Auto-start | **launchd LaunchAgent** (`~/Library/LaunchAgents/…debug-agent.plist`) | Native macOS; `KeepAlive` restarts on crash |
| SSH | **`ssh2`** (pure-JS SSH client), used only inside `dbg-data` | Connects with credentials held in memory: no `ssh` subprocess, no key paths or passwords in argv/env; host-key pinning built in |
| Jira / Slack reads | **Your Claude Code MCP servers** (Atlassian, Slack) | Already authenticated |
| Approval bridge | `@modelcontextprotocol/sdk` stdio server with one `approve` tool | Target of `--permission-prompt-tool` |
| Slack bot | **`@slack/bolt`, Socket Mode** | Inbound DMs and buttons without a public URL |
| Secrets | **macOS Keychain** (`security` CLI), read **only by the server process**, handed to `dbg-data` over a per-run Unix socket | Encrypted at rest by macOS; never in files, SQLite, env, or argv (§9.5) |
| Server | **Fastify 5 + `fastify-type-provider-zod`** | Typed routes, boundary validation |
| Validation | **zod 4** | Runtime validation + shared types |
| Frontend | **React 19.3 + React Compiler 1.0 + Vite 8**, TanStack Router + Query + Virtual, react-hook-form, own from-scratch component library (see §4a) | Your choice; production-grade React practice |
| Styling | **SCSS** (`sass-embedded`, Vite built-in support); design tokens as CSS custom properties in one `tokens.scss` (light + dark); SCSS partials/mixins for layout and breakpoints; flat hyphenated class names (no BEM `__`); CSS Modules (`*.module.scss`) per component | Your choice; one token file is the single source of truth for colours and spacing |
| Storage | **SQLite, built-in `node:sqlite`** (WAL) | Your choice; verified on your Node 26 |
| Quality | **Vitest**, **ESLint** (`typescript-eslint` strict-type-checked), **Prettier** | |

## 4a. Frontend: production-grade React 19

**UI quality bar: best-in-class.** P3 starts with a dedicated design pass before any screen is built:
- **Design system:** type scale, colour tokens in light and dark, spacing, elevation, motion.
- **Component specs.**
- **High-fidelity layouts** for chat, timeline, RCA, approvals, and projects.

It must feel as polished as the best developer tools: dense but calm, keyboard-first (command palette, shortcuts), with clear status, smooth streaming, and no layout shift.

**It is an application, not a chat app.** Chat is one tab inside a run.
- **Shell:** a left navigation rail with **Overview, Runs, Approvals, My work, Projects, Machines, Integrations, Skills, Memory, Settings**, plus a project switcher and the theme switch. No integration chips or usage meter in the rail (removed at your request); they live on Overview and Integrations.
- **Run page:** tabs **Conversation** (the chat) · **RCA** · **Evidence** · **Changes**.
- **Projects → Environments & credentials:** per environment (Local / Staging / Production):
  - app URLs
  - data sources (MongoDB / PostgreSQL / Redis / Coroot) and machines (Linux SSH / Docker / Kubernetes / this Mac), each with **write-only credential fields** ("Saved ✓ · updated …", Replace / Clear / Test connection) that go to the Keychain
  - log source choice
- **Integrations page:** Claude, Atlassian (MCP server choice + Reconnect), Slack (MCP + bot tokens + your user ID), Chrome, Bitbucket.
- The prototype is in `docs/design/chat-prototype.html`.

**Themes:** light and dark, user-switchable (System / Light / Dark in the rail), all from one token file.

**Brand logos:** official logos from **Simple Icons** (CC0, package `simple-icons`, rendered as SVG files) wherever a technology appears: MongoDB, PostgreSQL, Redis, Docker, Kubernetes, Linux, Apple, Node, React, TypeScript, Python, Nginx, PM2, Jira, Bitbucket, Atlassian, Chrome, Claude, GitHub. Very dark or very light brand colours follow the text colour so they stay visible in both themes. Slack and Coroot aren't in Simple Icons, so they get neutral line icons (no imitation logos).

**No empty pages.** For example, Projects opens on an overview: environment cards (data, machines, health), repo cards, and recent runs; plain forms live under Settings.

**Visual direction (your reference, 2026-10-16): chat styling for the Conversation tab.**
- **Sidebar:**
  - Search, a `+` for a new run, and the project switcher at the top.
  - One row per run (chat): avatar of the lead agent, run title, last message preview, time, and status dot (running / needs approval / done / failed).
- **Agent avatars: classic role icons, no background, no faces.** Just a thin line icon in the agent's colour on a transparent background (Lucide SVG files rendered as `<img>`), with a status dot at the corner in the sidebar. Filled tiles were rejected too.

  | Agent | Icon |
  |-------|------|
  | Lead | compass |
  | Infra Debugger | server |
  | Error Detective | bug |
  | API | plug |
  | Frontend | app window |
  | Database | database |
  | Performance | gauge |
  | Test | flask |
  | Build | wrench |
  | Generalist | magnifier |

  Face avatars (varied blobs, then uniform circles) were tried and **rejected by you**.
- **Sidebar rows** show one avatar (the lead agent) with a status dot, never overlapping group avatars.
- **Chat pane:**
  - **Header:** avatar + run title; project · environment chips; status; usage meter; stop.
  - **Agent bubbles** (dark grey, rounded) on the left. **Your messages** are light bubbles on the right, with reactions.
  - **Progress summaries** as checklist bubbles: `✓ Read → quote.js`, `✓ Coroot → 12 errors in 15 min`, `⏸ Bash git log → needs your approval`. Each line expands to show the raw tool call and result.
  - **Hand-offs** as a centred divider: "Messages from 🟣 API Debugger and 🔵 Frontend Debugger". Inline coloured agent mentions in text.
  - **Rich cards** inline: browser screenshots, log excerpts, DB query results, approval cards (Approve / Deny), the sandbox question (Yes / No), and the RCA card (opens the full RCA).
- **Composer:** text input with slash commands (`/stop`, `/rca`, `/approve`…).
- Tokens (colours, radii, spacing, type) are taken from the reference into `tokens.scss`. A light theme is derived from the same tokens.

| Concern | Choice | Rule |
|---------|--------|------|
| Core | **React 19.3** (latest) + **React Compiler 1.0** (stable Babel preset via `@vitejs/plugin-react` `reactCompilerPreset`) | Automatic memoization: no hand-written `useMemo`/`useCallback`/`memo` unless the compiler bails out (reported by `logDiagnostics` in dev). Not the experimental Rust compiler |
| Routing | **TanStack Router** (file-based, type-safe) | Every route param and search param is zod-validated; route-level code splitting (`lazy`); per-route error + pending components |
| Server state | **TanStack Query v5** | All API data goes through query/mutation hooks; no `useEffect` fetching; live SSE messages are written into the query cache by a single `LiveCache` (Observer) per tab, so the UI re-renders from one source of truth |
| Local state | `useState` / `useReducer` / React 19 `useOptimistic` (approvals, chat send) | No global store library; nothing global beyond Query cache + router state |
| Forms | **react-hook-form + `@hookform/resolvers/zod`** with the **shared zod schemas** from `src/shared` | Same validation on client and server (DRY); secret fields are write-only components that never hold a value after submit |
| Lists | **TanStack Virtual** | Timeline, history, logs, and evidence lists virtualised (> 50 rows) |
| Components | **Own component library, built from scratch by default** in `src/web/shared/ui`: Select, Combobox, Menu, Popover, Dialog, Tabs, SegmentedControl, Switch, Checkbox, Radio, Tooltip, Toast, SecretField, CodeBlock, BrandLogo, AgentIcon. **No native browser controls** (`<select>`, native checkbox/radio/date/range/color/file pickers, `type="search"`). The only native elements are `<input>`/`<textarea>` for typing, fully styled | Your rule: never use built-in dropdowns or controls |
| Library fallback | **Use a library only when a from-scratch version can't be made properly.** Criteria (any one): correctness is hard and well solved elsewhere (positioning near viewport edges, virtualisation, syntax highlighting, Markdown sanitising, diffing); accessibility can't be matched with reasonable effort; or it would be a maintenance burden out of proportion to its value. **Prefer headless libraries** (no imposed styles) so the look stays ours. Each library is recorded in the decision log with its reason. Expected now: **Floating UI** (popover/menu positioning, collision handling), **TanStack Virtual** (long lists), **react-markdown + rehype-sanitize** (agent/RCA text), **Shiki** (code + diff highlighting) | Your rule: "if we can't make it properly, use a library" |
| Accessibility | Every component follows the **WAI-ARIA Authoring Practices** pattern (e.g. listbox for Select: ↑ ↓ Home End Enter Space Esc, type-ahead, `aria-activedescendant`); `eslint-plugin-jsx-a11y`; **axe checks in component tests** | Keyboard and screen-reader correct; visible focus; WCAG AA contrast in both themes |
| Styling | **SCSS** + CSS custom properties (`tokens.scss`), CSS Modules | No hardcoded hex outside tokens; flat hyphenated class names; every layout component sets its own `display` |
| Errors & loading | Route `errorComponent` + `<Suspense>` boundaries; toast on mutation failure | No blank screens; every failure shows what happened and a retry |
| Rendering untrusted text | Agent output / RCA Markdown via `react-markdown` + `rehype-sanitize`; **no `dangerouslySetInnerHTML`** | Agent and log text is untrusted |
| Security | **Sign-in:** Touch ID passkey (WebAuthn via SimpleWebAuthn, RP ID `localhost`) with a password backup (salted scrypt); random 256-bit session in an HttpOnly, SameSite=Strict cookie for 30 days, stored only as SHA-256; sign-in locks after 5 failures (1 min, doubling to 15); strict CSP + `X-Frame-Options`; same-origin API | Drive-by, XSS and guessing protections |
| Lint | `eslint-plugin-react-hooks` 7 (incl. compiler rules), `jsx-a11y`, `typescript-eslint` strict-type-checked | Zero warnings in CI |
| Testing | **Vitest + React Testing Library + MSW 2** (component/integration); **Playwright** (E2E: chat run, approve/deny, sandbox choice, secret field never re-displayed) | Tests by user-visible behaviour, not implementation |
| Performance | Budgets: LCP < 2.5 s, CLS < 0.1, INP < 200 ms; route chunks < 150 kB gzip; images with explicit size | Checked in CI with a bundle-size check |
| Structure | `src/web/app` (providers, router), `src/web/features/{projects,runs,chat,approvals,memory,settings}`, `src/web/shared/{ui,api,hooks,lib,styles}` | Feature folders own their routes, hooks, and components; `shared/ui` is presentation-only (no API calls) |

## 5. Engineering standards (enforced by tooling)

| Rule | Enforcement |
|------|-------------|
| **No `any`** | `strict`, `noImplicitAny`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`; ESLint `no-explicit-any` and all `no-unsafe-*` = **error**. External data enters as `unknown` and is narrowed with zod |
| **OOP + SOLID** | Domain logic in classes behind interfaces; constructor injection; one responsibility per class; new behaviour = new class, not new `switch` cases |
| **DRY** | One command pipeline for all entry points; one `Approval` model for tool calls *and* Jira writes; one event model rendered by visitors; zod schemas shared by server + UI; one constants module |
| **DI** | One **composition root** (`server/container.ts`) is the only place that instantiates collaborators. Every collaborator has an interface → tests use fakes |
| **Lookup maps over branching** | `Map<Key, Handler>` registries instead of `if/else`/`switch` with 3+ cases |
| **Errors & logs** | Typed `DomainError` subclasses; nothing swallowed; structured logs carrying `runId` / `projectId` |
| **Done** | typecheck + lint + tests green; docs updated |

## 6. Design patterns map

### Creational

| Pattern | Component | Why here |
|---------|-----------|----------|
| **Factory Method** | `abstract class RunTrigger { abstract createRunRequest(): Promise<RunRequest> }` → `DashboardTrigger`, `JiraTicketTrigger`, `SlackTrigger` | Each entry point builds a request differently; everything downstream sees one `RunRequest` |
| **Factory Method** (2nd use) | `DataSourceConnector.create(kind)` via a registry `Map<DataSourceKind, ConnectorFactory>` → `MongoConnector`, `PostgresConnector`, `CorootConnector`, `ServerConnector` | Adding a new data source kind (e.g. Redis) = one class + one registry entry |
| **Abstract Factory** | `EnvironmentFactory` → `LocalEnvironmentFactory`, `StagingEnvironmentFactory`, `ProductionEnvironmentFactory`, each creating a consistent family: `DataAccessPolicy`, `BrowserPolicy`, `PermissionProfile`, `QueryLimits` | Production must get read-only data + read-only browser + strict permissions **together**; a factory can't produce a mismatched set |
| **Builder** | `ClaudeCommandBuilder` (CLI argv), `McpConfigBuilder` (per-run `--mcp-config` JSON), `RunRequestBuilder`, `RemoteLogCommandBuilder` (safely quoted, length-capped server log commands) | Many optional parts; validation and construction in one place |
| **Singleton** | `Database`, `Logger`, `AppConfig`, `EventBus`, `Keychain` — one instance each, created only in the composition root, injected via interfaces | Shared resources; tests swap in fakes |

### Structural

| Pattern | Component | Why here |
|---------|-----------|----------|
| **Adapter** | `StreamJsonAdapter` (CLI messages → `RunEvent`); **`LogSource` interface** with `CorootLogSource` and `ServerLogSource` adapting both to one domain `LogEntry` (so agents use one `logs_query` tool everywhere); `CorootApiAdapter` (→ `TraceSummary`, `AppHealth`); `McpGatewayAdapter` (→ `Ticket`, `FailedPipeline`) | The domain stays independent of external formats; Coroot vs server is invisible to agents |
| **Decorator** | `TimeoutRunner`, `TurnLimitRunner`, `LoggingRunner` around `Runner`; `RetryingNotifier` around `Notifier`; `CachingCorootClient` around `CorootClient`; around every `DataSourceConnector`: **`RedactingConnector`** (secrets, hosts, credentials), **`PiiMaskingConnector`** (configured + detected PII, production and optionally staging), **`TimezoneNormalizingConnector`** (all timestamps → absolute instants) | Stackable behaviours without editing the connectors |
| **Facade** | `DebugAgentFacade`: `startRun`, `decideApproval`, `stop`, `followUp`, `listMyTickets`, project CRUD | HTTP routes and the Slack bot share one simple API (DRY across UIs) |
| **Proxy** | `AssignedToMeTicketProxy` (protection + 60 s cache) in front of `TicketService`; `PermissionGateProxy` in front of tool execution; **`ReadOnlyQueryProxy`** in front of each DB driver (rejects writes, multi-statements, `$out`/`$merge`; applies timeouts + row limits) | Ownership and read-only rules enforced in code |

### Behavioral

| Pattern | Component | Why here |
|---------|-----------|----------|
| **Observer** (health) | `IntegrationHealthMonitor` publishes `IntegrationStatusChanged` → status bar (SSE), `SlackNotifier`, `RunQueue` (pause/resume); approved Jira writes that fail while logged out wait for your **Send again** (no queue) | Logouts are handled in one place |
| **Observer** | `EventBus<RunEvent>` → `SseBroadcaster`, `RunEventStore`, `SlackNotifier`, `JiraDraftObserver`, **`FixMemoryIndexer`** (indexes each finished RCA), **`UsageLimitWatcher`** (pauses runs on `rate_limit_event` rejection) | New reactions to events without touching the runner |
| **Strategy** | `PermissionModeStrategy` (Manual / Auto, §9.6); `WorkspaceStrategy` (InPlace / GitWorktree); **`LogReadStrategy`** registry → `DockerLogStrategy`, `Pm2LogStrategy`, `JournalLogStrategy`, `FileLogStrategy` | Selected per run or per log target, with no scattered conditionals |
| **Command** | `StartRunCommand`, `ChooseSandboxCommand`, `SendChatMessageCommand`, `DecideApprovalCommand`, `StopRunCommand`, `RegenerateRcaCommand`, `ExecuteJiraActionCommand`, `SaveProjectCommand`, executed by `CommandBus` (audited); chat slash-commands are parsed into these same commands | Dashboard and Slack issue identical commands; every action is audited |
| **State** | `RunState`: `Queued` → **`AwaitingSandboxChoice`** → `Triage` → `RepoInvestigation` → `RcaSynthesis` → `RcaReady` → (on "fix it") **`Fixing`** → **`Verifying`** → `Succeeded`; side states `AwaitingApproval`, **`AwaitingUserReply`** (chat), **`PausedForUsageLimit`**, `Failed`, `Stopped`, `TimedOut` | The RCA phases and pause/resume become explicit; illegal transitions impossible |
| **Chain of Responsibility** | Permission chain (§9.2); HTTP guard chain `TokenGuard → OriginGuard → SchemaGuard`; Slack guard chain `UserIdGuard → DmOnlyGuard` | Each rule is a small, testable class |
| **Visitor** | `RunEventVisitor<T>` → `TimelineDtoVisitor`, `MarkdownReportVisitor`, `SlackBlocksVisitor`; `RcaBlockVisitor<T>` renders the RCA to Markdown (`MarkdownRcaRenderer`) / a Jira comment (`JiraCommentRenderer`, Markdown: Atlassian's v2 MCP takes no ADF) / Slack summary | One model, many renderings, no type-switches |

## 7. Domain model

```mermaid
classDiagram
    class Project {
      id; name; jiraProjectKey; bitbucketWorkspace
    }
    class Repo {
      id; name; role: frontend|backend|worker|shared
      stack: angular|react|node|python|go; localPath; bitbucketSlug
    }
    class Environment {
      id; kind: local|staging|production
      access: readWrite|readOnly
    }
    class DataSource {
      id; name; kind: mongodb|postgres|coroot|server
      config (non-secret: database, coroot project, host/port/user, pinned host key)
      secretRef (Keychain pointer only)
      secretStatus: set|missing; secretUpdatedAt
    }
    class LogTarget {
      id; name; type: docker|pm2|journal|file
      ref: container|pm2 app|systemd unit|path glob
    }
    class Deployment {
      url; corootAppId
    }
    class Run {
      id; trigger; problem; mode; model
      state: RunState; triageSessionId
    }
    class RepoInvestigation {
      id; repo; specialist; cwd: repo.localPath
      sessionId; status; findings
    }
    class RcaReport {
      summary; impact; timeline; reproduction; evidence
      rootCause; contributingFactors; fix; prevention
      related; ruledOut; confidence; openQuestions
    }
    class Approval {
      id; kind: tool|jiraComment|jiraTransition
      payload; status: pending|approved|denied|expired
      decidedVia: dashboard|slack
    }
    Project "1" --> "*" Repo
    Project "1" --> "*" Environment
    Environment "1" --> "*" DataSource
    Environment "1" --> "*" Deployment
    DataSource "*" --> "*" Repo : used by
    DataSource "1" --> "*" LogTarget : server only
    LogTarget "*" --> "1" Repo : logs of
    Repo "1" --> "*" Deployment
    Run "*" --> "1" Project
    Run "*" --> "1" Environment
    Run "1" --> "*" Approval
    Run "1" --> "*" RepoInvestigation
    Run "1" --> "0..1" RcaReport
    RepoInvestigation "*" --> "1" Repo
```

- **Deployment** = a repo deployed in an environment: its URL (frontend app URL or backend base URL) and its Coroot app ID.
- **DataSource** = one database, Coroot instance, or **server** in an environment (e.g. staging `orders` Postgres, staging `campaigns` MongoDB, prod `api-1` server). A project can have several per environment. Only non-secret config is stored in SQLite; the credential is a Keychain pointer.
- **LogTarget** = one log stream on a server (a Docker container, PM2 app, systemd unit, or log-file glob), linked to the repo whose logs it holds. Each environment picks its log source: Coroot, server(s), or both.
- **Environment** is about **data sources** (logs, DB, URLs). **Code fixes always happen in your local repo or a worktree**, never on a server.
- Production is always `readOnly`; local is `readWrite`; staging defaults to `readOnly` (configurable).

## 8. Architecture

```mermaid
flowchart TD
    subgraph Entry["Entry points"]
        WEB["React dashboard<br/>projects · runs · approvals · my tickets<br/>store: none"]
        SLK["Slack DMs<br/>start · approve buttons · notifications<br/>store: Slack"]
    end

    subgraph App["Tracewise server (127.0.0.1)"]
        HTTP["Fastify API + SSE<br/>Token → Origin → Schema guards<br/>store: —"]
        BOLT["Slack bot (Socket Mode)<br/>UserId → DmOnly guards<br/>store: Keychain tokens"]
        FAC["DebugAgentFacade<br/>store: —"]
        CMD["CommandBus<br/>store: SQLite audit_log"]
        TRIG["RunTrigger factories<br/>store: —"]
        ENVF["EnvironmentFactory<br/>Local / Staging / Production families<br/>store: —"]
        RUN["Runner + decorators<br/>RunState machine<br/>store: memory"]
        BLD["ClaudeCommandBuilder + McpConfigBuilder<br/>store: temp mcp-config file per run"]
        ADP["StreamJsonAdapter<br/>store: —"]
        BUS["EventBus<br/>store: —"]
        PERM["Permission chain + mode strategy<br/>store: SQLite approvals"]
        JIRA["JiraActionExecutor<br/>runs ONLY approved Jira writes<br/>store: —"]
        GW["McpGateway + AssignedToMe proxy<br/>store: memory cache"]
        VIS["Visitors: timeline · markdown · Slack · Jira ADF<br/>store: —"]
        DB[("SQLite runs.db")]
        KC[("macOS Keychain")]
    end

    subgraph Child["Per-run child processes (your subscription)"]
        CLI["claude -p stream-json [--chrome]<br/>triage + 8 specialists<br/>store: ~/.claude/projects"]
        BR["approve bridge MCP<br/>store: —"]
        DATA["dbg-data MCP (ours, read-only)<br/>Coroot · Server logs (SSH) · MongoDB · PostgreSQL<br/>store: secrets in memory only"]
        UMCP["Your MCPs: Atlassian · Slack<br/>store: —"]
        CHROME["Claude in Chrome<br/>your Chrome window<br/>store: —"]
    end

    REPO[("Local repo / worktree")]
    COROOT[("Coroot")]
    SRV[("Servers (SSH)<br/>Docker · PM2 · journald · files")]
    MONGO[("MongoDB + PostgreSQL<br/>local/staging/prod")]
    SB["SecretBroker<br/>per-run Unix socket, one-time token<br/>store: —"]
    APPS[("Project app URLs")]
    SaaS[("Jira · Bitbucket · Slack")]

    WEB -- "HTTP" --> HTTP
    HTTP -. "SSE" .-> WEB
    SLK <-. "Socket Mode" .-> BOLT
    HTTP --> FAC
    BOLT --> FAC
    FAC --> CMD
    FAC --> GW
    CMD --> TRIG --> RUN
    RUN --> ENVF
    ENVF --> BLD
    RUN -- "spawn" --> CLI
    CLI -- "stdout" --> ADP --> BUS
    BUS -. "notify" .-> HTTP
    BUS -. "notify" .-> DB
    BUS -. "notify" .-> VIS
    VIS -. "DM" .-> BOLT
    VIS -. "draft Jira action" .-> PERM
    CLI -- "permission prompt" --> BR
    BR -- "POST /internal/approvals (waits)" --> PERM
    PERM -. "approval request" .-> BUS
    PERM -- "approved Jira action" --> JIRA
    JIRA -- "claude -p, 1 write tool" --> UMCP
    KC --> SB
    SB -. "secrets over Unix socket (never via the CLI)" .-> DATA
    CLI -- "MCP tool calls (no secrets)" --> DATA
    DATA --> COROOT
    DATA -- "fixed read-only commands" --> SRV
    DATA --> MONGO
    CLI --> UMCP --> SaaS
    CLI --> CHROME --> APPS
    CLI -- "Read/Edit/Bash" --> REPO
    GW -- "claude -p --json-schema (haiku)" --> UMCP
```

**One flow for everything:** trigger → `createRunRequest()` → `StartRunCommand` → `EnvironmentFactory` builds the MCP config and permission profile → the 3-phase RCA run (§8a) → events → observers.

### 8a. RCA run: 3 phases, agents run in the specific repo

```mermaid
sequenceDiagram
    participant U as You (dashboard / Slack / Jira)
    participant O as RunOrchestrator
    participant T as Triage (claude -p, cwd = project workspace, --add-dir all repos, read-only)
    participant M as Fix memory (FTS5)
    participant F as Specialist in frontend repo (claude -p, cwd = ~/work/app-frontend)
    participant B as Specialist in backend repo (claude -p, cwd = ~/work/app-backend)
    participant S as RCA synthesis (claude -p --resume triage, --json-schema RcaReport)

    U->>O: StartRunCommand(project, env, problem)
    O->>M: search similar past RCAs
    O->>T: problem + env + top past matches
    T-->>O: TriagePlan {repos[], specialist per repo, hypotheses, time window}
    par each affected repo
        O->>F: dbg-frontend-debugger, its CLAUDE.md + .claude rules apply
        O->>B: dbg-api-debugger / dbg-database-debugger …
    end
    F-->>O: RepoFindings (evidence, file:line, proposed fix)
    B-->>O: RepoFindings
    O->>S: all findings + evidence
    S-->>O: RcaReport (schema-validated)
    O-->>U: RCA + proposed fixes (edits only with your approval)
```

- **Pre-flight** (before triage, 2026-10-20): every data source of the environment is tested in parallel with a short timeout. Unreachable ones pause the run ("Can't reach: … → Retry / Continue without"; Auto asks too and goes on without them after a timeout). The source-health map goes to triage's prompt and the brief as facts; a source failing later answers `SOURCE_UNREACHABLE` and becomes a fact, without pausing. An unreachable source is an evidence gap, never the root cause; when gaps block a conclusion the RCA is `inconclusive` and Fix it stays off.
- **Phase 1 — Triage** (read-only, whole project):
  - Reads the symptom, ticket, pipeline log, or Slack thread.
  - Gets the **top 3 similar past RCAs** from memory.
  - Quickly checks logs, the browser, and data.
  - Returns a typed `TriagePlan` (`--json-schema`): which repo(s), which specialist per repo, initial hypotheses, and the evidence time window.
- **Phase 2 — Repo investigation:** one `claude -p` **per affected repo**, with **`cwd` = that repo's local path**.
  - That repo's own `CLAUDE.md`, `.claude/` rules, and settings load, exactly as when you run Claude Code there yourself. Other project repos are read-only via `--add-dir` for cross-repo tracing.
  - Frontend and backend investigations run **in parallel**.
  - Each returns typed `RepoFindings`.
- **Phase 3 — RCA synthesis:** resumes the triage session with all findings and produces the `RcaReport` via `--json-schema`. A missing section → automatic re-ask (max 2), then marked incomplete.
- **Fixes:**
  - The RCA always contains the proposed fix (diff + verification steps).
  - In *approve* mode, applying it means approving each edit in the owning repo's session; in *investigate* mode, nothing is edited.
  - Verification evidence (tests run, before/after) is added to the RCA.

### 8a-bis. Agent isolation and shared context (hub-and-spoke)

**Rule (your direction, 2026-10-16): agents are isolated; context is shared only through the Lead.**

- **Isolation:**
  - Each agent runs in its own Claude Code session and its own repo folder.
  - No agent can read another agent's conversation, tool output, or raw findings.
  - Agents have no tool to message, spawn, or resume another agent (no `Agent`/`Task` tool).
  - No shared scratch files.
- **Run Brief (blackboard, curated by the Lead):** a small, schema-validated document per run, persisted with the run and shown in the UI. It holds:
  - the problem and environment constraints
  - the triage summary
  - hypotheses (open / supported / refuted)
  - **facts**: a statement, its evidence reference (`repo:path:line`, log, query), the agent and repo that established it, and a confidence
  - open questions

  It is size-capped and de-duplicated, so it stays small and cheap.
- **Flow:**
  1. Triage creates the brief.
  2. Specialists receive the brief, never each other's output.
  3. The Lead absorbs their findings into the brief.
  4. **Cross-check round (at most 1):** only when it can change the answer (root-cause candidates in different repos, or one candidate and a question for another repo; none anywhere skips it), each specialist's **own** session is resumed with the updated brief and returns a **delta** (what changed only), merged into its findings.
  5. Synthesis uses the brief plus all findings.
- **Continuity:** each agent keeps its own context by resuming its own session (triage → RCA synthesis; investigation → cross-check → fix).
- **Messaging (way A, your choice):**
  - **Agent → Lead mid-task:** `ask_lead(question)` (bridge tool). The question is fenced as data; the Lead answers from its own resumed session and the brief. The Lead answers one question at a time per run, and each agent can ask at most 3 times.
  - **Lead → agent mid-task:** the Lead can forward notes to other agents of the same run that are still working (investigation or fix). They land in that agent's inbox, read with `check_lead_messages` (fix sessions too, between edits), and are never repeated; one nobody read is reported as `leadNoteUndelivered`.
  - **Lead → agent after the task:** resume that agent's own session (cross-check, follow-up, fix).
  - Every message appears in the run's timeline. Every message has the Lead on one side; agents never message each other.
- **Runs are separate teams:** each run has its own Lead, agents, brief, inboxes, approvals, and tokens; nothing crosses between runs except the read-only memory of past RCAs. Two runs that may edit cannot share a repo at the same time; investigation-only runs can run side by side.
- **Why:** prevents context pollution and cross-agent prompt injection (one compromised or confused agent can't steer the others directly). Every shared fact carries evidence, so the RCA stays traceable.
- **Lead visibility and control (2026-10-20):** the Lead (the hub) gets a `<run_status>` digest of its run in every prompt: metadata only (lanes, steps, tool names with short redacted targets, counts, approvals, outcomes, unread notes), never tool output or agent prose, and never in a specialist's, cross-check's or fix's prompt. On your request only, the Lead can stop an agent (`stop` in its answer); agents can't get each other stopped. Its notes reach only agents still working; unread ones are reported (`leadNoteUndelivered`). It can propose an RCA revision that replaces the RCA after your Approve.
- **Evidence ledger and isolation (2026-10-20):** the ledger holds only digests (≤200 characters, redacted, PII-masked) or error classes, never raw tool output. On an exact repeat within the freshness window: the agent that made the check and the Lead (the hub, which sees the full ledger) get the digest; **another specialist gets it only once the check has been curated into the brief** ("Already checked", done before each prompt); before that its repeat simply runs (no note, no hint of what another agent saw), so a specialist never learns anything the brief doesn't show it. The full ledger and the chat's conclusions go into Lead prompts only, never into specialist, cross-check or fix prompts.

### 8b. RCA template (schema-enforced)

| Section | Content |
|---------|---------|
| Summary | 2–3 sentences: what broke, why, fixed or not |
| Impact | Environment, users/features affected, since when, severity |
| Timeline | First occurrence → detection → each investigation step, **in your time zone** |
| Reproduction | Exact steps / request / URL; screenshot if from the browser |
| Evidence | Log lines (source + time), traces, DB/Redis query + masked result, console/network entries, code refs `repo:file:line` |
| Root cause | The defect at its origin: `repo:file:line` + mechanism; or `inconclusive` with what blocked it (unreachable sources, missing access), titled "Inconclusive: …" |
| Contributing factors | Why it wasn't caught (missing test, validation, alert, config drift…) |
| Fix | Proposed/applied diff per repo + verification evidence; each change is `code`, `operational` or `none` (Fix it applies only `code`) |
| Prevention | Tests, validation, monitoring/alerts, guardrails to add |
| Related | Similar past RCAs (memory), sibling defects, Jira/pipeline links |
| Evidence gaps | Sources that were unavailable (logged-out integration, unreachable server, missing credential) and what that leaves unverified |
| Ruled out | Hypotheses disproved and how |
| Confidence & open questions | High / Medium / Low + what's still unknown |

## 9. Safety model

### 9.1 Permission matrix by environment

| Capability | Local | Staging | Production |
|-----------|-------|---------|------------|
| Read code, grep, git log/diff | ✅ auto | ✅ auto | ✅ auto |
| Edit code in local repo / worktree | approve (Auto mode: runs) | approve (Auto mode: runs) | approve (Auto mode: runs) |
| Shell: read-only commands (allowlist) | ✅ auto | ✅ auto | ✅ auto |
| Shell: other commands | approve | approve | approve; **non-GET requests to prod hosts denied** |
| Coroot logs / errors / traces / health | ✅ auto (read-only tool) | ✅ auto | ✅ auto |
| Server logs (Docker / PM2 / journald / files) via `dbg-data` | ✅ auto (fixed read commands) | ✅ auto | ✅ auto |
| Shell on a server / arbitrary remote command | ❌ no such tool | ❌ | ❌ |
| Machine diagnostics catalog (Linux, Docker, Kubernetes, local, runtimes) | ✅ auto | ✅ auto | ✅ auto |
| Attach-to-process diagnostics (`py-spy`, `jcmd`) | approve | approve | approve (rate-limited) |
| Machine fix actions (restart, free disk, stop process, config edit, k8s rollout restart/undo, …) | approve (Auto mode: runs) | approve (Auto mode: runs) | ❌ not available |
| Custom fix command | approve (exact command shown) | approve (exact command shown) | ❌ not available |
| Deploy / delete data / delete volumes / change prod anything | ❌ | ❌ | ❌ |
| `ssh` / `scp` / `sftp` / `rsync` from your Mac, reading `~/.ssh` | ❌ denied | ❌ denied | ❌ denied |
| MongoDB find / aggregate / count / explain / indexes | ✅ auto | ✅ auto | ✅ auto |
| PostgreSQL `SELECT` / `EXPLAIN` / schema introspection | ✅ auto | ✅ auto | ✅ auto |
| Redis `GET` / `TTL` / `TYPE` / `SCAN` / `HGETALL` / `LRANGE` / `INFO` (limited) | ✅ auto | ✅ auto | ✅ auto |
| PII in DB / Redis / log results | shown | masked (configurable) | **masked** |
| Any DB / Redis write (insert/update/delete/DDL, `$out`/`$merge`, `SET`/`DEL`/`FLUSH*`/`EVAL`) | ❌ impossible (no such tool + read-only proxy + read-only transaction / command allowlist) | ❌ | ❌ |
| See passwords / connection strings | ❌ never | ❌ never | ❌ never |
| **WebSearch** (generic error text, library names/versions) | ✅ auto, query-guarded | ✅ auto, query-guarded | ✅ auto, query-guarded |
| **WebFetch** on trusted docs domains (GitHub, npm, MDN, Stack Overflow, official framework docs + your list) | ✅ auto | ✅ auto | ✅ auto |
| WebFetch on any other domain | approve | approve | approve |
| Browser: navigate, read page, console, network, screenshot | ✅ project URLs only | ✅ project URLs only | ✅ project URLs only |
| Browser: click, type, fill forms, run JS | approve | approve | **❌ denied** |
| Browser: any non-project domain | ❌ denied | ❌ denied | ❌ denied |
| Jira read (your tickets) | ✅ | ✅ | ✅ |
| **Jira write** (comment / transition) | **only after your Approve** | **only after your Approve** | **only after your Approve** |
| Slack read thread | ✅ | ✅ | ✅ |

### 9.2 Permission chain (Chain of Responsibility, first match wins)

1. `SecretAccessHandler`: deny anything that could reveal secrets — `security` CLI, Keychain files, `~/.debug-agent/**`, `~/.ssh/**`, the broker socket, env/process dumps (`env`, `printenv`, `ps e…`, `/proc`), debuggers (`lldb`, `dtrace`) → **deny**
1. `RemoteAccessHandler`: deny `ssh`, `scp`, `sftp`, `rsync` (remote), `mosh`, `telnet`, `nc` to servers, `kubectl exec` — your Mac's SSH keys give root on servers, so agents must only reach servers through `dbg-data` → **deny**
1. `JiraWriteBlockHandler`: any Jira write tool from a run → **deny** (writes only via approved `JiraActionExecutor`)
2. `ProductionGuardHandler`: in production, deny browser interaction tools and non-GET network commands to prod hosts
3. `BrowserScopeHandler`: the project's URLs for the environment open directly; other web pages ask; non-web addresses → deny. **Other sites** (your call, 2026-10-17, replacing a short-lived per-environment "look only" list): agents may open any web page you ask for or they need (docs, dashboards); the project's app URLs open directly, any other site asks you first in Manual mode and opens without asking in Auto. Only http/https (no `file:`, `chrome:`, `javascript:`). Using a page follows the environment's rules (local runs, dev/staging ask in Manual, production look-only). Your chat turns with the Lead get Chrome too, so "go to this site" works in chat. Migration 14 drops the saved `sites` lists.
4. `PathScopeHandler`: file access outside the project's repos/worktree → deny
5a. `WebQueryGuardHandler`: WebSearch queries containing known secret values, PII (emails, phone numbers, tokens), internal hostnames, or project URLs → **deny**, with a message telling the agent to search generic terms
5b. `WebFetchDomainHandler`: WebFetch to a trusted documentation domain → allow; any other domain → human approval; URLs carrying query data that looks like secrets/PII → deny
5. `DangerousCommandHandler`: `rm -rf`, `git push --force`, `git reset --hard`, `DROP`, `kill -9`, package publish… → deny
5c. `UnsandboxedCommandHandler`: the run uses the sandbox and a Bash call sets `dangerouslyDisableSandbox` → **ask in every mode** (`askAlways`; run 97dbc07c auto-approved one in Auto)
6. `ReadOnlyAllowlistHandler`: read tools, read-only shell, Coroot/Mongo read tools → allow
7. `ModePolicyHandler`: delegates to the run's `PermissionModeStrategy`
8. `HumanApprovalHandler`: creates an `Approval`, waits for dashboard/Slack (timeout → deny)

Read-only shell commands only run without asking when every absolute path they name is inside the project's repos (added after a real run showed agents reading parent folders). Reading anywhere else on your Mac asks first.

Defence in depth: rules 1–3 are also expressed as `--disallowedTools` so the CLI blocks them before the chain is even asked.

### 9.3 Jira hard rule

Agents only ever have **read** Jira tools (the chain's `JiraWriteBlockHandler` denies any other Atlassian tool). **No auto-approve exists:** Auto run mode never applies (`ApprovalBroker.approveAutomatically` refuses non-tool kinds; `JiraDrafts.decide` refuses `auto`), and no setting enables it.

- **Drafts** are `Approval(kind=jiraComment|jiraTransition)` rows whose `input` is exactly what is sent: `{issueKey, body}` (Markdown) or `{issueKey, toStatus}`. `JiraDrafts` keeps them in the store, not the broker: they never pause a run, never time out, survive restarts, and a newer draft of the same kind for the same run + ticket replaces a pending older one (expired: "Replaced by a newer draft."). Decisions go through the same `DecideApprovalCommand` / endpoint (`ApprovalDecisions` routes by kind).
- **Who drafts:** `JiraDraftObserver` on the run `EventBus`, for runs with `trigger_kind = 'jira'`: a move to *In Progress* at triage and to *In Review* on success (fixed: `JIRA_STATUS_ON_RUN_START` / `JIRA_STATUS_ON_RUN_SUCCESS` in `src/shared/constants.ts`, nothing to configure; a ticket whose workflow has no such transition fails that draft with the reason when sent), and the RCA comment (`JiraCommentRenderer`: Summary, Impact, Root cause, Contributing factors, Fix without diffs, Prevention, Open questions; no Evidence excerpts; ≤ 30,000 chars) on `rcaReady`; once per run per purpose. Manually: **Draft to Jira** on any RCA tab (`POST /api/runs/:id/jira-drafts`, `jira.draft`), ticket key asked for when the run wasn't started from one; the ticket must be assigned to you.
- **Execution:** Approve runs `ExecuteJiraActionCommand` (`jira.execute`, audited) → `JiraActionExecutor`, which refuses unless the approval is an approved Jira draft, its payload's SHA-256 matches the one drafted, and a conditional `UPDATE jira_actions SET state='sending' … WHERE state=…` claims it (migration 23; one approval → at most one write per click, double clicks and races included). Right before writing it checks the login is connected and has Jira write, and re-checks the ticket is still assigned to you (`requireOwnTicket`, accountId compare). Then `AtlassianJiraWriter` — its own allowlist on the shared MCP session: `addOrEditJiraIssueComment` (Markdown, never `commentId`), `transitionJiraIssue` (`transitionId` only), and `executeRead` pinned to `listJiraIssueTransitions` — sends exactly that payload. Writes are never retried on a connection error. The read client (`AtlassianMcpClient`) keeps its four-tool read allowlist.
- **Failure:** the action is marked failed with the reason ("Reconnect in Settings → Jira to allow writes.", "No 'In Review' transition from 'Done'", Atlassian's own error) and shown on the approval with **Send again** (`POST /api/approvals/:id/send`, audited, `sendAgain`). Nothing retries by itself; a send cut off by a restart is marked failed on startup.
- **Timeline:** drafted = `approvalRequested` (with `kind`), decided = `approvalResolved`, sent/failed = `jiraActionFinished`. The chat shows a Jira card that doesn't mark the lane "waiting"; `/approve` in chat skips Jira drafts. Deny → nothing written.
- Tracewise's own Atlassian token carries `write:jira:agent-interface` (your call, 2026-10-20); the token is not the guard, the approval is.

### 9.4 Other guards

- **Runs are independent of your own Claude Code** (your rule, 2026-10-17): no user settings, `~/.claude/CLAUDE.md`, user skills, plugins, agents, MCP servers, hooks or auto-memory ever reach a run (`--setting-sources project`, `--strict-mcp-config`, `autoMemoryEnabled: false`, `autoDreamEnabled: false`; spike #14). Only the app's agents, approved-skills plugin and bridges, plus the repo's own `CLAUDE.md` / `.claude/`.
- Server binds `127.0.0.1`, requires a signed-in session (Touch ID or password), and checks `Origin`. Pages opened on 127.0.0.1 redirect to `localhost` (passkeys need a host name).
- Slack events are accepted only from your user ID, in DMs only.
- `ANTHROPIC_API_KEY` is stripped from every child process, so runs can't fall back to API billing.
- The global MongoDB plugin's tools are disallowed in runs, so the agent only uses the project/env-scoped `dbg-data` connectors.

### 9.5 Secrets: "the app uses them, the agents never see them"

**How you enter them:** Projects → Environment → Data sources. Each credential field is a password input (connection string, username, password).
- On save, the value goes straight to Keychain (service `debug-agent`, account `<projectId>/<env>/<dataSourceId>`).
- The UI then shows only **"Saved ✓ · updated 16 Oct"**, with **Replace**, **Clear**, and **Test connection**.
- No API returns a secret, not even to the dashboard. You never paste secrets into a chat with Claude.

**How a run uses them without the agent seeing them:**

1. At run start, the server creates a **per-run Unix socket** (`0600`, in a private temp dir) and a **one-time token**.
2. `--mcp-config` contains only: the `dbg-data` command, the socket path, the token, and **data source IDs**. No secret is in argv, env, or any file.
3. `dbg-data` starts, connects to the socket, presents the token, and receives credentials **into memory**. The token is consumed and the socket is closed and deleted immediately.
4. Agents call tools by **data source name** (e.g. `pg_query(source: "orders", sql: …)`) and never handle a host, user, or password.
5. Every connector is wrapped by `RedactingConnector`, so results and errors are scrubbed of hosts, usernames, passwords, and URIs before they reach the agent.
6. `SecretAccessHandler` (chain step 1) and `--disallowedTools` block the agent's other routes to secrets: Keychain CLI, env/process dumps, the socket, and app files.
7. A `SecretRedactor` observer scrubs any known secret value from events before SQLite / SSE / Slack / Jira (defence in depth).
8. The run ends → `dbg-data` exits → credentials are gone from memory.

**Strongest guarantee:** use **read-only database users** for staging and production. The app enforces read-only anyway (no write tools, `ReadOnlyQueryProxy`, `BEGIN READ ONLY` for Postgres), but a read-only DB role makes a write impossible even if every app check failed. The Test connection button warns if a production credential has write privileges.

**App API tokens (per environment, 2026-10-20):** saved from each environment card (Keychain account `project-credentials/<id>/secret`). Agents see them only through `app_credentials_list` (no values) and use them only through `app_request`: the server injects the token (default `Authorization: Bearer`, or `key_as` from the app's code), sends only to the credential's host or the environment's app URLs, never follows redirects, scrubs an echoed token and caps the answer. Manual asks per call, Auto approves on the record. **Production is the deliberate exception to "production is read-only"** (your decision, 2026-10-20): `app_request` runs there, but every call (any method) needs your explicit approval of that exact call, even in Auto; the approval reads `PRODUCTION · Call the app …` with the undo note, and the response goes through `PiiMasker` as well as the token scrubber. `app_credentials_list` works there too (labels only). Each use is audited (credential id, method, URL, environment) without the value.

**App logins (email + password, per environment, 2026-10-20; design B of `LOGIN-DESIGN.md`):** a `login` credential is usable once it has a **login recipe** (`loginRecipeSchema` in `src/shared/schemas/credential.ts`, stored in `project_credentials.login_json`): POST path (relative to the app's origin), the body's username and password field names (default `email` / `password`), the token's JSON path (e.g. `data.accessToken`), how the token is sent (`keyPlacementSchema`, default `Authorization: Bearer`) and an optional lifetime in seconds. No secret in it. You never fill a form: an agent reads the app's login code and calls `app_login_recipe_propose`, a confirmation that asks you every time (any environment, any mode) with the recipe shown plainly; saved only on your yes, audited, shown read-only on the credential row with a clear button. With a recipe, an approved `app_request` logs in server-side first (the password from the Keychain, only in the login request's JSON body, to the approved call's origin), reads the token by its path and keeps it in memory for that run only (`AppLoginSessions`: never persisted, logged or returned; one login at a time per credential; reused until the lifetime ends; on a 401 one re-login and one retry, never a loop; dropped when the run ends). The login is part of the approved call, so it needs no approval of its own; every `app_request` guard and verdict above applies unchanged, and both the password and the token are scrubbed from answers and errors. **Simple logins only** (one request in, a token out): MFA, OTP, captchas and SSO are not handled and not planned; a failing login says so in its error.

**Web-app logins:** Claude in Chrome uses the sessions already logged in in your Chrome. Agents never type passwords into login forms; if a login page appears, the run pauses and asks you to log in yourself.

### 9.6 Run modes: Manual and Auto (your decision, 2026-10-17)

The Lead (and every specialist it starts) runs in one of two modes. They replace Investigate / Approve each / Auto-edits.

| | **Manual** (default) | **Auto** |
|---|---|---|
| Read-only actions (reads, read-only shell, data tools, diagnostics) | run | run |
| Anything the chain would ask about (repo edits, other shell commands, untrusted WebFetch, browser clicks on dev/staging, **fix actions** on local/dev/staging) | asks you (dashboard / Slack) | **runs without asking**; recorded as an approval decided via `auto` (chat + Approvals page); fix actions also in `audit_log` (actor `auto`) |
| Hard blocks (chain **deny**) | denied | **still denied** |

**What Auto never unlocks** (these are deny verdicts, not questions, so no mode changes them):
- **Production stays read-only:** no fix actions, no browser interaction, no non-GET requests to production hosts. The one exception is `app_request` (§9.5): it runs in production only after you approve that exact call; Auto never approves it for you.
- **Secrets:** Keychain, `~/.ssh`, `.env` files, env/process dumps.
- **No `ssh`, `scp` or `kubectl exec` from your Mac.**
- **Destructive commands:** `rm -rf`, `git push --force`, `git reset --hard`, `DROP`, …
- **Scope:** files outside the project's repos, browser outside the project's URLs.
- **Web search guard:** queries carrying secrets or personal data.
- **Jira writes (§9.3):** drafts still wait for your Approve in both modes.
- **Leaving the sandbox:** with the run's sandbox on, a command asking to run outside it waits for you in both modes (§9.2 5c).
- **Unreachable sources** (§8a pre-flight): "Can't reach … → Retry / Continue without" is a precondition, not an approval, so Auto asks too; it goes on without them after 2 minutes and says so.

**How it works:**
- `RUN_MODES = ["manual", "auto"]`.
- The chain is unchanged: in Auto, `PermissionGate` answers its "ask" verdicts itself (`ApprovalBroker.approveAutomatically`: an approval created and approved at once, decided via `auto`); "deny" verdicts never become questions.
- **Fix actions:** in Auto the gate still grants the call to the data tool service (`FixApprovals`, via `auto`). Its server-side check still applies: the call runs once and never in production.
- **Choosing a mode:**
  - New run form: mode (default from Settings → "Default run mode", Manual unless changed).
  - Chat: `/mode manual|auto` switches the live run. It applies from the next permission prompt (the session registry holds the mode); pending approvals stay pending.
  - Header: a mode pill.
- **Migration:** stored runs map `investigate`, `approve` and `autoEdits` to `manual`. `FixActionHandler` drops its investigate-only rule; `InvestigateStrategy` and `AutoEditsStrategy` are removed.

### 9.7 Model effort (your request, 2026-10-17)

- **Settings → Model effort:** Default (no flag; the CLI decides), Low, Medium, High, Extra high, Max.
- The level is stored on each new run (like the model) and every session of that run (triage, Lead, specialists, RCA, chat turns) gets `--effort <level>` via the session policy. A Settings change applies to new runs.
- The setting's hint says "Higher is slower and uses more of your plan limits."
- The chosen effort is recorded on each run (`runs.effort`) and shown in the run header next to the model.

## 10. Integrations

### `dbg-data` MCP server (ours: `src/mcp/data`): one process per run, read-only, secrets via broker
Agents only see the run's environment's data sources, listed by name via `data_sources_list`.

**Coroot**
- **Tools:** `coroot_list_apps`, `coroot_app_health`, `coroot_app_logs(app, from, to, severity?, search?, limit)`, `coroot_app_errors(app, from, to)`, `coroot_traces(app, from, to, status=error, limit)`, `coroot_trace(traceId)`
- **Auth:** Coroot login from the broker → session cookie, refreshed on expiry. Only GET endpoints are implemented.
- **Window:** defaults to the last 30 min, or the ticket/pipeline timestamp ±15 min. Results are truncated and summarised.

**MongoDB** (official `mongodb` driver)
- **Tools:** `mongo_list_collections`, `mongo_find(filter, projection, sort, limit≤100)`, `mongo_aggregate(pipeline)`, `mongo_count`, `mongo_explain`, `mongo_indexes`, `mongo_sample_schema`
- **Read-only:** `ReadOnlyQueryProxy` rejects `$out`/`$merge` and any write op; `maxTimeMS` applies; `readPreference: secondaryPreferred` on staging/prod.

**PostgreSQL** (`pg`)
- **Tools:** `pg_list_schemas`, `pg_list_tables`, `pg_describe_table`, `pg_query(sql, limit≤100)`, `pg_explain(sql, analyze=false)`, `pg_indexes`
- **Read-only:**
  - Every query runs as `BEGIN READ ONLY; SET LOCAL statement_timeout; … ROLLBACK`.
  - Single statement only (extended protocol). A parser rejects anything other than `SELECT`/`WITH`/`EXPLAIN`.
  - `EXPLAIN ANALYZE` is off on production.

**Redis** (`redis`)
- **Tools:** `redis_get`, `redis_ttl`, `redis_type`, `redis_scan(pattern, count≤1000)`, `redis_hgetall`, `redis_lrange`, `redis_smembers`, `redis_zrange` (all size-capped), `redis_info(section)`, `redis_memory_usage(key)`
- **Read-only:** `ReadOnlyQueryProxy` command allowlist; no `KEYS *`, no `MONITOR`, no writes, no `EVAL`.
- **Databases:** every tool takes `db` (default: the URL's, shown by `data_sources_list`); `redis_info` also has `errorstats`.

**Fix memory**
- **Tool:** `memory_search(query, limit≤5)`, scoped to the run's project. Returns past RCA summaries, root causes, `repo:file:line`, and fix descriptions.
- Indexed automatically by `FixMemoryIndexer` when an RCA is saved. Triage also receives the top 3 matches up front.

**Time zones**
- Your zone comes from Settings (default: your Mac's zone, e.g. `Asia/Kolkata`).
- Query windows are converted to UTC for Coroot and servers:
  - `docker logs --timestamps` (RFC 3339)
  - `journalctl -o short-iso`
  - each server's zone is detected at Test connection (`date +%z`) for plain log files without zone info
- Every `LogEntry` / event carries an absolute instant and is displayed in your zone.

**PII masking**
- Per data source: a list of field names / JSON paths (e.g. `email`, `phone`, `user.address`) plus built-in detectors (emails, phone numbers, card numbers, JWTs/Bearer tokens, API keys).
- Applied by `PiiMaskingConnector` **before** results reach the agent. Always on in production, optional in staging.

**Server logs over SSH** (`ssh2`, for environments without Coroot)
- **Setup per server:** host/IP, port, user (e.g. `root`).
  - **Auth:** a private key (pasted, or chosen from `~/.ssh`, then imported into Keychain; passphrase optional) or a password. Both go to Keychain.
  - **Host-key pinning:** on the first Test connection you confirm the server's fingerprint. A changed key afterwards blocks the connection.
- **Log targets:** Test connection **discovers** them: `docker ps` names, `pm2 jlist` apps, systemd services, and common log paths. You tick which ones belong to which repo.
- **Agent tools:**
  - `logs_targets()`
  - `logs_query(target, from, to, contains?, level?, lines≤500)`, the **same tool used for Coroot logs**
  - `logs_tail(target, lines≤200)`
- **Commands are built by the app, never by the agent.** `RemoteLogCommandBuilder` + `LogReadStrategy`:

  | Type | Command |
  |------|---------|
  | Docker | `docker logs --since … --until … --tail N <container>` |
  | PM2 | `tail -n N ~/.pm2/logs/<app>-{out,error}.log` |
  | systemd | `journalctl -u <unit> --since … --until … -n N --no-pager -o short-iso` |
  | Files | `tail -n N` / `zcat -f` on the configured glob |

  - `contains` is passed only as a single-quoted fixed string (`grep -F`).
  - Target names must match configured targets.
  - There is no tool that runs anything else.
- **Limits:** command timeout, output cap (lines + bytes), and one SSH connection reused per run. Log output is scrubbed of tokens, passwords, and connection strings before agents see it.
- **Recommendation:** a dedicated `dbg-logs` user on each server (in the `adm` / `systemd-journal` groups + PM2 log read access) instead of `root`. The app works with `root`, but no agent can ever reach that shell.

**P0 spike:** Coroot API paths on your version; confirm the broker handshake works for a stdio MCP server spawned by `claude`; SSH to one of your servers with `ssh2` and run each of the 4 log strategies.

### Frontend debugging (Claude in Chrome)
- Runs whose project has a frontend repo get `--chrome`. A visible tab group opens in your Chrome and uses your logins.
- `frontend-debugger` reproduces the bug at the environment's Deployment URL and reads console, network, and DOM; screenshots are attached to the run.
- **Full-stack flow:** failing network call in the browser → request ID / timestamp → Coroot logs for the backend app → MongoDB state → code.
- **P0 spike:** confirm `--chrome` works in `-p` mode and that browser permission prompts reach `--permission-prompt-tool`. **Fallback if not:** Playwright MCP (headless, isolated profile) for the same tools.

### Jira (Tracewise's own Atlassian login; your Atlassian MCP as fallback)
- **Reads (2026-10-19):** with Settings → Jira connected, Tracewise is its own MCP client of `https://mcp.atlassian.com/v2/mcp` (streamable HTTP, `@modelcontextprotocol/sdk`), with its own OAuth 2.1 login: `KeychainOAuthProvider` (client registration, tokens, PKCE verifier in the Keychain; background reads refresh but never open a consent page), `AtlassianMcpSession` (one lazy session shared with the Jira writer, reconnects once for reads, refreshes a minute before expiry, 20 s timeout) under `AtlassianMcpClient` (read-tool allowlist), `McpJiraGateway` (zod over Jira's JSON; ADF/HTML bodies to plain text). `ConnectionAwareJiraGateway` picks it per read when the login exists and falls back to `ClaudeJiraGateway` otherwise, so connect/disconnect apply at once.
- **Connect:** `POST /api/jira/connect` (signed-in session) opens the consent page in your browser (`UrlOpener`, macOS `open`); `GET /api/jira/oauth/callback` finishes it. The returning browser may not carry the dashboard cookie (`SameSite=Strict`, maybe another browser), so the callback is proven by a **single-use, 10-minute `state`** bound to the one pending flow, plus PKCE; it answers with a tiny page (no code, state or token). `GET /api/jira/connection` → `{ connected, jiraWrite, site?, accountEmail?, error? }` (`accountEmail` is usually absent: the v2 `atlassianUserInfo` answers only `accountId`); `DELETE` deletes every Keychain item. Changes push as the `jira` app event. Audited `jira.connect` / `jira.authorize` / `jira.disconnect`, never with a value. Narrowed or extra scopes are refused by name; Jira write is optional and recorded with the profile at grant time (a refresh answer may omit `scope`). Redirect URL and MCP URL come from config (`DEBUG_AGENT_ORIGIN`, `DEBUG_AGENT_ATLASSIAN_MCP_URL`); a native app swaps the opener/redirect (`tracewise://`) and the `SecretStore`.
- **My tickets:** `assignee = currentUser() AND issuetype = Bug AND statusCategory != Done ORDER BY updated DESC` (one `myBugsJql` for both gateways; the project key is validated before it goes into JQL).
- **Start from ticket:** the project is resolved from the ticket's Jira project key; ownership is re-checked by the proxy; the request includes summary, description, comments, and attachment names.
- **Writes:** see §9.3. Status moves are fixed: run started → *In Progress*, run succeeded → *In Review* (not a setting). The transition is looked up by target status name when sending; a missing one fails the draft with the reason ("No 'In Review' transition from 'Done'"), and a ticket already in that status needs no write. Tools on `/v2/mcp` (checked 2026-10-20): `addOrEditJiraIssueComment` (Markdown or HTML, no ADF), `transitionJiraIssue` (by transition id), transitions via `executeRead` `listJiraIssueTransitions` (`{data:{transitions:[{id, to:{name}}]}}`).

### Bitbucket
- **Pipelines dropped** (user doesn't use Bitbucket Pipelines, 2026-10-19): no failed-pipelines list, no start-from-pipeline.
- **Kept:** the Bitbucket connection (access token in the Keychain via Settings → Bitbucket; project `bitbucketWorkspace`, repo `bitbucketRepo`) for a **future hosted Tracewise** (you, 2026-10-19). Online there are no local repos, so a run gets its code from Bitbucket:
  - a `RepoSource` interface: `LocalRepoSource` (today: the repo's `localPath`), later `BitbucketCloneRepoSource` (clones `bitbucketWorkspace`/`bitbucketRepo` into a per-run temp dir, with the `SecretStore` access token passed through a git credential helper, never in argv/env/URL). Commit/blame history then comes from that clone.
  - Not built now. The token will then need **Repositories: read** (today's token was made for Pipelines: read).

### Slack (Bolt bot + your Slack MCP)
- **Notify:** DM on run started / approval needed / finished (`SlackBlocksVisitor`).
- **Start:** DM text, a Jira key, or a thread link → `SlackTrigger`. The project is taken from the Jira key, or `project:<name>`, or your default project.
- **Approve:** buttons → `DecideApprovalCommand`; the first decision (Slack or dashboard) wins.
- **Thread as input:** the agent reads the thread through your Slack MCP.

## 10b. Integration health & re-login (when Atlassian / Slack / Claude log out)

Logouts will happen (expired OAuth, password change, a new Mac). The app **detects them, keeps working where it can, tells you, and reconnects with one click**. Nothing is lost.

**Detect** (`IntegrationHealthMonitor`)
- On startup, **every 5 minutes**, and **before every run**, it runs:
  - `claude auth status`: JSON with `loggedIn` + `authMethod: "claude.ai"` (your subscription)
  - `claude mcp list`: per-server status, e.g. `! Needs authentication`, parsed by `McpListAdapter`

  Neither makes a model call, so they cost no subscription usage.
- During runs it also reads `system/init.mcp_servers[].status` from every run (Observer) to catch a logout mid-run immediately.
- Each integration has a `State`: `Connected` → `NeedsAuth` / `Failed` / `NotConfigured`.

**Pick one server per integration:** you currently have 3 Atlassian and 2 Slack MCP servers. Settings → Integrations lets you choose which server provides Jira, Slack threads, and (optionally) Coroot. Runs only get that server's tools; the duplicates are blocked.

**Notify**
- A status bar in the dashboard shows chips: `Claude ✓ · Atlassian ⚠ · Slack ✓ · Chrome ✓`.
- A banner shows on affected pages.
- The Slack bot DMs you, e.g. "Atlassian logged out. Reconnect: <link>". The bot uses its own tokens, so it still works when the Slack MCP is logged out.

**Reconnect (one click)**
- **Reconnect** runs `claude mcp login <server>` (or `claude auth login` for your subscription), which opens the normal browser login.
- After you approve, the monitor re-checks within seconds and the chip turns green.
- If the browser can't open, it falls back to `--no-browser`: the login URL is shown in the dashboard.

**Keep working while logged out**

| Logged out | Still works | Paused / degraded | When reconnected |
|------------|-------------|-------------------|------------------|
| **Atlassian** | Normal runs, RCA, logs, DBs, Chrome, Slack | My tickets + start-from-ticket show "Reconnect Atlassian"; Jira drafts stay pending; **an approved Jira write fails with "Reconnect in Settings → Jira…" and is NOT sent automatically** | It waits under Approvals → "Jira updates not sent"; your **Send again** on each is the "send now?" confirmation (Jira hard rule) |
| **Slack MCP** | Bot notifications, start by DM, approval buttons | "Slack thread as input" disabled | Re-enabled automatically |
| **Claude subscription** | Dashboard, history, RCAs, settings | New runs queue as `Queued (Claude logged out)`; running runs pause | Queued runs start automatically |
| **Coroot MCP** (if official) | Everything else | Logs fall back to server logs if configured; otherwise the RCA lists **"Evidence gaps: Coroot unavailable"** | Re-enabled automatically |
| **Chrome extension** | Non-frontend runs | Frontend runs ask: reconnect Chrome, or fall back to Playwright | Re-enabled automatically |

**Never silent:** any source unavailable during a run is recorded in the RCA under *Evidence gaps*, so an incomplete RCA is never mistaken for a complete one.

## 10c. Debugging skills from online (review → approve → pin)

Agents can get better at debugging with **skills** (`SKILL.md` instructions, sometimes with scripts) from online sources. A skill is effectively code plus instructions that agents will follow, so **nothing from the internet reaches a run without your review**.

**Sources:** trusted skill sources configured in Settings, e.g.
- `anthropics/skills`
- `obra/superpowers` (systematic-debugging, root-cause tracing, …)
- GitHub repos or marketplaces you add

`SkillSourceAdapter` per source (Adapter) → one domain `SkillCandidate`.

**Discover**
- **Skills page:** search and browse candidates (name, description, source, stars, last update).
- **During a run:** an agent that hits a gap (e.g. an unfamiliar framework) can call `skill_suggest(query, reason)`. This creates an **approval card** ("Install *angular-debugging* from X?"). Agents can never install anything themselves.

**Review & approve**
- The card shows the full `SKILL.md`, every bundled file, and a warning if it contains scripts.
- Approving runs `InstallSkillCommand` (Command, audited), which pins the skill to the **exact commit SHA** and stores it in `~/.debug-agent/skills/<name>@<sha>/`.

**Use**
- Approved skills are packaged as one app-managed local plugin, loaded into runs with **`--plugin-dir`**.
- You assign skills per agent: all agents, or specific specialists. This maps to `AgentDefinition.skills`.
- Scripts inside skills still go through the permission chain like any other Bash command.

**Update:** a daily check for new commits shows a **diff** to approve; until you approve, runs keep using the pinned version. You can disable or remove a skill at any time.

**In the RCA:** the skills used in a run are listed under *Related*, for traceability.

## 10d. Machines: diagnose everywhere, fix on local + staging

The app debugs **and fixes** any kind of machine and application: Linux servers (VM / EC2), Docker / Compose, Kubernetes, your Mac, and any runtime (Node/TypeScript, Python, Go, Java, PHP, and others), plus frontends via Claude in Chrome.

**Rules (your decision, 2026-10-16):**
- **Diagnose:** everywhere, read-only, automatic.
- **Fix machines:** **local (your Mac) and staging only**, every action with your **Approve**. You see the exact command, the target, the expected impact, and how to roll it back.
- **Production:** **read-only**, no machine fix actions exist there (the tool refuses, the chain denies). Fixes for production are proposed in the RCA for you to apply.

### Targets (configured per project × environment, credentials in Keychain)

| Target kind | Connection | Discovered automatically |
|-------------|-----------|--------------------------|
| `linuxHost` | SSH (`ssh2`, in memory, host key pinned) | systemd services, PM2 apps, listening ports, Docker if present |
| `dockerHost` | SSH to the host, or the local Docker socket on your Mac | containers, Compose projects, networks, volumes |
| `kubernetes` | kubeconfig held **in memory** by `@kubernetes/client-node` (never written to disk); a read-only `view` RBAC role is recommended | namespaces, deployments, pods, services, ingresses |
| `localMachine` | your Mac, run directly by `dbg-data` | processes, ports, Docker Desktop containers, local dev servers |

**Workloads** (the generalisation of log targets): a container, pod/deployment, systemd unit, PM2 app, process, or log file. Each is linked to the repo it runs and its **runtime** (node, python, go, java, php, other), which selects the runtime checks below.

### Diagnostic catalog (Command + Strategy: agents pick a check by name, the app builds the command)

Agent tools: `machines_list()`, `workloads_list(machine)`, `diagnose(target, check, args)`, `logs_query(…)` (unchanged). Each check is a `DiagnosticCommand` with validated args, a per-target-kind `DiagnosticStrategy`, an output cap, and redaction. **There is no raw-shell tool.**

| Area | Checks (read-only) |
|------|--------------------|
| System | overview (OS, kernel, uptime, load), CPU, memory + swap, disk + inodes, top processes (args redacted), open file descriptors, ulimits, clock / NTP drift |
| Kernel / OS | `dmesg` tail (OOM kills, segfaults), systemd unit status + recent restarts, failed units, cron last runs |
| Network | listening ports + owning process, connection states, DNS resolution, reachability of a configured host:port, TLS certificate expiry for configured domains, local HTTP health check (**GET only**, to 127.0.0.1 or configured health URLs) |
| Docker | ps (incl. exited), inspect (**env values redacted**), stats snapshot, logs, events since T, health-check history, restart count + exit codes / OOMKilled, image + tag drift between environments, networks, compose ps |
| Kubernetes | pods + status, events, describe-equivalent (no Secrets), logs (incl. `--previous` for crash loops), rollout history, resource requests/limits vs usage (metrics API), probe failures, evictions, HPA status. **Never reads `Secret` objects; ConfigMaps redacted** |
| Runtime: Node | PM2 describe/metrics, heap and event-loop stats from an existing metrics or health endpoint (GET), unhandled-rejection / crash patterns in logs |
| Runtime: Python | gunicorn/uvicorn worker status, tracebacks in logs; **`py-spy dump` stack snapshot: approval required** (it briefly attaches to the process) |
| Runtime: Go | goroutine/heap profile via an existing `/debug/pprof` endpoint (GET, localhost only), panic patterns |
| Runtime: Java | **`jcmd Thread.print` / `GC.heap_info`: approval required** (attaches to the JVM), GC log tail |
| Runtime: PHP / web servers | PHP-FPM status page + slow log, Nginx/Apache error log and config test (`nginx -t` is read-only) |

**Approval tiers:**
- **Auto:** every read-only check above, in every environment.
- **Approve:** checks that attach to a live process (`py-spy`, `jcmd`), with a warning that the process may pause for milliseconds. In production they need approval each time and are rate-limited.
- **Approve, local + staging only:** remediation actions (below).
- **Not available in production:** anything that changes a machine.

### Remediation catalog (fix actions: local + staging, each approved)

Agent tool: `remediate(target, action, args)`. Each action is a `RemediationCommand` with:
- **preview:** exact command, target, environment, impact
- **pre-check:** the diagnostic that justifies it
- **backup / rollback**, where applicable
- **post-check:** the diagnostic re-run automatically to prove the fix worked

| Target | Actions |
|--------|---------|
| Docker / Compose | restart / start a container, recreate a Compose service (`compose up -d <svc>`), prune stopped containers, dangling images and build cache (shows reclaimable space first), truncate an oversized container log |
| Linux host | restart / reload a systemd service, PM2 restart/reload, stop a runaway process (SIGTERM, then SIGKILL only on a second approval), free disk (`journalctl --vacuum-time`, rotate logs, clear configured temp paths), fix ownership/permissions on a configured path, **edit a config file** (diff preview, backup copy first, service reload) |
| Your Mac | the same for local processes, Docker Desktop, launchd services, and local dev servers; install a missing dev dependency (brew/npm/pip) with approval |
| Kubernetes (staging) | `rollout restart`, `rollout undo`, delete a crash-looping pod (its controller recreates it), scale a deployment (original replica count recorded for rollback) |
| **Custom command** | local + staging only, when no catalog action fits. You see the exact command with a risk note, and it runs only after Approve. Never in production |

Every action is written to `audit_log` (who approved, command, output, post-check result) and included in the RCA's fix section.

### Code fixes: the agent runs in that repo on your Mac

Code is always fixed **inside the project's repo on your Mac** (`cwd` = repo path), so that repo's `CLAUDE.md`, `.claude/` rules, and conventions apply exactly as when you run Claude Code there yourself.

1. After the RCA (or when you say "fix it" in chat), the **Lead** hands each affected repo's fix to that repo's specialist. It resumes the same investigation session, so it keeps the full context.
2. The fix agent edits code (each edit approved, or auto-accepted in auto-edits mode), runs the repo's own tests, lint, and build, and for UI bugs re-checks the page in Chrome (console, network, screenshot before/after).
3. Machine-level fixes go through the remediation catalog above.
4. The fix agent returns a typed **`FixReport`** to the Lead:
   - repo and files changed, with the diff
   - every command run, with exit code and summary
   - test / lint / build results
   - UI verification (URL, console errors before/after, screenshots)
   - machine actions taken
   - rollback steps and remaining risks
5. The Lead merges the reports, updates the RCA (`fix.status: applied`, verification evidence), and tells you in chat what changed and how it was verified.
6. **Time discipline (2026-10-20):** baseline at HEAD first (bounded; environment failures go to `preExistingFailures`, not chased), every Bash command capped at `fixTime.bashTimeoutMs` (3 min), and after `fixTime.softBudgetMs` (15 min) the session is stopped and resumed once to wrap up (`remaining` lists what's left). The hard `sessionLimits.fix` (60 min) stays.

### Redaction specific to machines
- Process arguments, container env values, k8s env/ConfigMap values, and command lines are scrubbed for secrets (`KEY=…`, `password`, tokens, connection strings) before agents see them.
- Kubernetes `Secret` objects are never read.

### New specialist: `dbg-infra-debugger` (icon: server)
Covers:
- resource exhaustion (CPU, memory, disk, inodes, file descriptors)
- OOM kills, crash loops, and restart policies
- port conflicts, DNS, TLS expiry, clock skew
- image/tag and config drift between environments
- k8s probes, limits, and evictions

Triage assigns it alongside code specialists when the evidence points below the application (e.g. "500s since 11:02" + "container restarted 14 times, OOMKilled").

## 11. Agent catalog

All agents share one debugging protocol (reproduce → evidence → trace to origin → one hypothesis at a time → fix at origin → regression test → verify → report). Names are prefixed `dbg-` to avoid clashing with your `~/.claude/agents`.

| Agent | Role | Main tools |
|-------|------|------------|
| `dbg-triage` (phase 1 + 3) | Classify the symptom, check memory + quick evidence, produce the `TriagePlan`; later synthesise the `RcaReport` | Read, Grep, `memory_search`, `logs_*`, read-only data tools, Chrome (read) |
| `dbg-error-detective` | Logs/traces: first failure, error groups, timeline | `logs_*` (Coroot or server), Coroot traces, Read, Grep |
| `dbg-api-debugger` | HTTP status/body, auth, CORS, contracts | Read/Edit/Bash (curl), Coroot, MongoDB, PostgreSQL |
| `dbg-frontend-debugger` | Angular/React rendering, state, console, network | Claude in Chrome, Read/Edit |
| `dbg-database-debugger` | Wrong data, slow queries, indexes, locks, cache inconsistency | MongoDB + PostgreSQL + Redis (read-only), Read |
| `dbg-performance-debugger` | Latency, memory, N+1, bundle size, Web Vitals | Coroot traces, Chrome performance, Bash profilers |
| `dbg-test-debugger` | Failing/flaky tests | Read/Edit/Bash (test runners) |
| `dbg-build-debugger` | Compile, dependency, Docker, CI | Read/Edit/Bash, pipeline log |
| `dbg-infra-debugger` | Machines and containers: resources, OOM, crash loops, ports, DNS, TLS, drift, k8s | `diagnose`, `logs_*`, Read |
| `dbg-debugger` | Fallback generalist when the area is unclear | All in-scope tools |

**Model:** Opus for all agents by default; per-agent override in Settings (open question 1). The gateway uses Haiku.

## 12. Persistence (SQLite `~/.debug-agent/runs.db`)

| Table | Columns |
|-------|---------|
| `projects` | id, name, jira_project_key, bitbucket_workspace, created_at, updated_at |
| `repos` | id, project_id, name, role, stack, local_path, bitbucket_slug |
| `environments` | id, project_id, kind, access |
| `data_sources` | id, environment_id, name, kind (mongodb/postgres/coroot), config_json (non-secret: database, coroot project/base URL), secret_ref, secret_updated_at |
| `data_source_repos` | data_source_id, repo_id |
| `log_targets` | id, data_source_id (server), name, type (docker/pm2/journal/file), ref, repo_id |
| `deployments` | id, environment_id, repo_id, url, coroot_app_id |
| `runs` | id, project_id, environment_id, trigger_kind, trigger_ref, problem, mode, model, status, triage_session_id, paused_until, num_turns, started_at, ended_at, error |
| `repo_investigations` | id, run_id, repo_id, specialist, cwd, session_id, status, findings_json, started_at, ended_at |
| `rca_reports` | run_id, schema_version, report_json, confidence, complete, created_at |
| `fix_memory` (FTS5) | project_id, run_id, title, symptoms, root_cause, files, fix, tags |
| `run_events` | run_id, seq, type, payload_json, created_at — PK (run_id, seq) |
| `approvals` | id, run_id, kind, tool_name, payload_json, status, decided_via, reason, created_at, decided_at |
| `audit_log` | id, at, actor, command, payload_json, outcome |
| `settings` | key, value_json (time zone, retention days, PII defaults, model per agent, Slack user ID, run concurrency) |

**Retention:** a daily in-process job deletes `run_events` older than N days (default 30) and runs `VACUUM`. `runs`, `rca_reports`, `fix_memory`, and `audit_log` are kept.

Secrets live in Keychain under service `debug-agent`, account `<projectId>/<env>/<dataSourceId>` and `slack/<bot|app>`. SQLite stores only the reference and the "updated at" time, never a value.

## 13. API (all `/api/*` except sign-in require a signed-in session)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | Preflight: `claude` version, login, Chrome extension, Keychain, Slack |
| GET | `/api/integrations` | Status of Claude login + each integration (+ SSE `integration_status` events) |
| PUT | `/api/integrations/:kind/server` | Choose which MCP server provides Jira / Slack / Coroot |
| POST | `/api/integrations/:kind/reconnect` | Start `claude mcp login` / `claude auth login`; returns the login URL in `--no-browser` fallback |
| POST | `/api/jira/queued/send` | Confirm sending Jira writes queued during a logout |
| GET/POST | `/api/projects` | List / create projects |
| GET/PUT/DELETE | `/api/projects/:id` | Project with repos, environments, deployments |
| GET/POST | `/api/projects/:id/environments/:env/data-sources` | List / add data sources (non-secret fields + `secretStatus` only) |
| PUT/DELETE | `/api/data-sources/:id` | Edit / remove a data source |
| PUT | `/api/data-sources/:id/secret` | Write the credential to Keychain. **Write-only: the response is `{ status: "set", updatedAt }`** |
| DELETE | `/api/data-sources/:id/secret` | Clear the credential |
| POST | `/api/data-sources/:id/test` | Test connection (+ warn if a prod credential can write); for servers, returns the host fingerprint to confirm + discovered log targets; secrets redacted |
| POST | `/api/data-sources/:id/host-key` | Confirm / pin the server host-key fingerprint |
| GET/PUT | `/api/data-sources/:id/log-targets` | List / save the server's log targets and their repo links |
| POST | `/api/projects/:id/environments/:env/test` | Test all data sources + URL reachability |
| GET | `/api/runs?projectId&status` | Run history |
| POST | `/api/runs` | Start a run (dashboard trigger) |
| GET | `/api/runs/:id` | Run detail |
| GET | `/api/stream` | **SSE**, one per browser (tabs share it): `ready {streamId}`, app-wide `change`/`claude`/`jira`, and `run-event`/`draft` for the runs added to it |
| PUT/DELETE | `/api/stream/:streamId/runs/:runId` | Add a run (`{after}`: replay stored events after it, then live) / remove it |
| POST | `/api/runs/:id/stop` | Stop |
| POST | `/api/runs/:id/messages` | Follow-up (`--resume`) |
| GET | `/api/runs/:id/diff` | Git diff per repo |
| GET | `/api/runs/:id/rca` | RCA (`?format=json|markdown`) |
| GET | `/api/runs/:id/investigations` | Per-repo investigations + findings |
| GET | `/api/memory/search?projectId&q` | Search past RCAs |
| GET | `/api/approvals?status=pending` | Pending approvals (tool + Jira) |
| POST | `/api/approvals/:id/decision` | Approve / deny (+ reason) |
| GET | `/api/jira/my-tickets?projectId` | Your open tickets |
| POST | `/api/jira/tickets/:key/runs` | Start a run from a ticket |
| GET/DELETE | `/api/jira/connection` | Tracewise's own Atlassian login: `{ connected, site?, accountEmail?, error? }` (never tokens) / disconnect (deletes every Keychain item) |
| POST | `/api/jira/connect` | Open Atlassian's consent page in your browser (202); the result arrives as the `jira` app event |
| GET | `/api/jira/oauth/callback` | Atlassian's redirect back; no session needed, proven by the single-use `state` + PKCE; returns a small HTML page |
| GET/PUT/DELETE | `/api/bitbucket` | Bitbucket token: connected or not / save / forget (never returned) |
| GET/PUT | `/api/settings` | Defaults, Slack user ID, model overrides |
| GET | `/api/audit` | Audit log |
| POST | `/internal/approvals` | Bridge only (per-run secret, not browser-reachable) |

## 14. UI screens

1. **Projects:** list; editor tabs:
   - *General:* name, Jira key, Bitbucket workspace
   - *Repos:* role, stack, local path, slug
   - *Environments:* Local / Staging / Production. For each:
     - **Domains/URLs** (frontend, backend API)
     - **Data sources** (MongoDB / PostgreSQL / Coroot / **Server**: name, database or host/port/user, password-type credential fields shown as **"Saved ✓ · updated …"** with Replace / Clear / **Test connection**)
     - For servers: confirm the host fingerprint, then tick the discovered log targets (Docker / PM2 / systemd / files) and link each to a repo
     - **Log source** for the environment: Coroot, Servers, or both
     - Repo ↔ data source links
   - *Deployments:* URL + Coroot app per repo × env
2. **New run:** project → environment → entry (describe / Jira ticket) → specialist (Auto) → mode → workspace → model.
3. **Run = chat thread.** You talk to the run's agent like Claude Code in the terminal.
   - You type the bug or instructions; the agent replies, asks questions, and acts on your commands. Tool calls, approvals, and findings appear inline as cards.
   - Each message you send resumes the same session (`--resume`). While the agent waits for your answer, the run is in `AwaitingUserReply`.
   - **Sandbox question:** at the start of every run, the agent asks **"Run with Claude Code's sandbox?"** with Yes / No buttons, your last choice for that project pre-selected, and a one-line recommendation. On = `--settings {"sandbox":{"enabled":true}}`, off = `false`. The app's permission chain, approvals, and read-only connectors apply either way.
   - **Chat commands:** `/stop` (the run) or `/stop <repo>` (one agent; also "Report now" / "Stop" on its activity row), `/rca` (regenerate the RCA), `/approve` · `/deny <reason>` (latest pending approval), `/sandbox on|off` (applies to the next turn), `/status`. The same chat continues in the Slack DM thread.
   - Header: project · env · phase (Triage → Repos → RCA) · status · rate limit / paused-until · Stop
   - Tabs:
     - **RCA** (the default once ready; copy as Markdown, draft to Jira → approval)
     - *Timeline* (one lane per repo investigation; messages, collapsible tool calls, screenshots; times in your zone)
     - *Evidence* (all logs, queries, and browser captures)
     - *Approvals*
     - *Changes* (git diff per repo)
   - Follow-up input
3b. **Memory:** search past RCAs per project; open the original run.
4. **Approvals inbox:** all pending items across runs (tool calls and Jira drafts, with the exact payload).
5. **My work:** your Jira tickets per project, with **Debug this**.
6. **History:** filter by project, environment, status, and trigger.
7. **Settings:** defaults (incl. **default run mode** Manual/Auto and **model effort**), **time zone**, **retention days**, **PII defaults**, run concurrency, Slack setup + user ID, Jira login, model per agent, **auto-start at login** toggle, preflight status.

## 15. Testing strategy

| Level | What | How |
|-------|------|-----|
| Unit | Every pattern class: each permission handler, strategies, state transitions, builders, visitors, proxy, decorators | Vitest + fakes from interfaces |
| Contract | `StreamJsonAdapter`, `CorootApiAdapter`, `McpGatewayAdapter` | Recorded real outputs (P0) as fixtures |
| Integration | Runner + chain + approvals end to end | A **fake `claude` binary** that replays recorded stream-json and calls the bridge, so tests are deterministic and use no subscription |
| API | Routes + guards | Fastify `inject` |
| Security (remote) | Command-injection tests on `RemoteLogCommandBuilder` (quotes, `;`, `$()`, backticks, newlines in `contains` and target names); a host-key change blocks the connection; `RemoteAccessHandler` denies every `ssh`/`scp` variant | Vitest + a local SSH container (Docker + PM2 + log files) |
| Security | **Secret leak test:** plant canary secrets → run full flows → search argv, env of every child, mcp-config, SQLite, logs, SSE, Slack/Jira payloads, and tool results for the canaries (must be 0 hits). Read-only tests: every write attempt against Mongo/Postgres test containers must fail | Vitest + local Mongo/Postgres containers |
| RCA quality | Every fixture run's RCA validates against the schema; evidence entries resolve to real `file:line` / log lines; a full-stack fixture produces one RCA spanning frontend + backend repos | Vitest over recorded runs + manual review |
| Web guards | WebSearch queries with canary secrets / emails / internal hosts are denied; WebFetch to trusted vs untrusted domains; prompt-injection page fixture does not change agent behaviour | Vitest + recorded fixtures |
| Resilience | Simulated logouts (recorded `claude mcp list` / `auth status` outputs + init events): status flips, runs queue / pause / resume, Jira writes queue and require reconfirmation, RCA lists evidence gaps | Vitest with fake CLI outputs |
| Data hygiene | PII masking (field list + detectors) on Mongo/Postgres/Redis/log samples; time-zone conversion across UTC/IST/server-local inputs; retention job deletes only expired events; pause → resume after a simulated `rate_limit_event` | Vitest |
| E2E (manual checklist) | Fixture project (frontend + backend repos) with 9 planted bugs (frontend, API, Mongo, Postgres, Redis, logs, perf, test, build) | Run each; G7 routing score |

## 16. Delivery phases (working days)

> The scope now exceeds the default 30 days: **~47 working days** (code + machine fixing adds ~4 days) (web research + online skills +2 days; machine diagnostics for Linux / Docker / Kubernetes / local + runtimes +5 days, all in P4). If you need 30, the candidates to move later are Bitbucket (P5) and Slack approval buttons (P6).

| Phase | Days | Scope | Acceptance criteria | Gate |
|-------|------|-------|---------------------|------|
| ✅ **P0 Spikes** | 1–2 | ✅ stream-json recorded · approval bridge round-trip · `--chrome` in `-p` · Coroot API paths · secret-broker handshake with a `claude`-spawned MCP server · Atlassian/Bitbucket tool inventory · Slack app | `docs/spikes.md` with findings and fallbacks chosen | You review |
| ✅ **P1 Foundation** | 3–8 | Tooling, core singletons, domain (Project, Run + phase State, RepoInvestigation, RcaReport schema, Approval), events + visitors, builders, StreamJsonAdapter, Runner + decorators, agents, **RunOrchestrator (3 phases, per-repo `cwd`, parallel)** | Smoke RCA run on the fixture project via CLI entry, with frontend + backend repos investigated in their own `cwd`; RCA validates; 0 `any`; tests green | Domain + prompts + RCA template review |
| ✅ **P2 Safety + server** | 9–13 | EnvironmentFactory families, permission chain + strategies + bridge, CommandBus, Facade, Fastify + guards, SSE, SQLite, Keychain | curl: start → approve/deny → stop; prod-guard and Jira-block unit tests pass | Security review |
| ✅ **P3 Dashboard** (acceptance run open) | 14–19 | Projects editor, new run, run view (RCA tab, per-repo lanes, evidence), approvals inbox, memory search, history, settings | End-to-end RCA run from the browser on the fixture project | UX review |
| ✅ **P4 Data sources** (+ P4b, P4c) | 20–26 | SecretBroker, `dbg-data` server (Coroot, **server logs over SSH**, MongoDB, PostgreSQL, **Redis** connectors + read-only proxies + redaction + **PII masking** + **time-zone normalisation**), unified `logs_*` tools, **fix memory** (FTS5 + indexer + `memory_search`), Claude in Chrome runs, full-stack flow | Fixture bugs found using browser + logs (Coroot **and** SSH) + Mongo + Postgres + Redis evidence on one timeline; PII masked in prod; **secret leak test 0 hits**; every write and injection attempt rejected | Security review |
| ⬜ **P4d Claude integration** (next) | ~3 | Real-Claude test runs of everything since P3 (incl. the P3/P4 acceptance run in Chrome), Claude login health (§10b for Claude: `claude auth status`, dashboard chip, guided re-login), in-app small tasks via `claude -p --restricted` on your subscription — never the Anthropic API | Each feature passes a real run on your subscription; a logged-out CLI shows in the dashboard and blocks new runs with a clear reason | Run with you |
| ⬜ **P5 Jira** | 27–30 | Gateway, ticket proxy, My work, triggers, Jira drafts → approve → execute (Bitbucket Pipelines dropped 2026-10-19) | Ticket run → approved comment lands; a ticket that isn't yours is rejected; denied draft writes nothing | Review |
| ⬜ **P6 Slack** | 31–33 | Bot, guards, notifier, Slack trigger, approval buttons | Start by DM, approve in Slack, finish DM; DMs from another user ignored | Review |
| ⬜ **P7 Ops + hardening** | 34–36 | **launchd auto-start**, **pause-on-usage-limit + auto-resume**, **retention job**, fixture routing test, failure modes (CLI missing, logged out, Chrome off, Coroot down, SSH unreachable), README + Slack manifest | Survives reboot; simulated limit → pause → resume; G7 ≥ 7/8; all checks green | Final sign-off |

## 17. Risk matrix

| Risk | L | I | Mitigation |
|------|---|---|------------|
| Destructive action on real code or data | Med | High | Chain + env factories + read-only DB/Coroot + prod guard; worktrees; no bypass mode |
| Agent browses unrelated sites with your logins | Med | High | BrowserScopeHandler: project URLs only; prod read-only; visible tab group |
| `--chrome` unsupported in `-p` | Med | Med | P0 spike; Playwright MCP fallback behind the same `BrowserPolicy` |
| Coroot API differs by version / session expiry | Med | Med | P0 path check; adapter isolates; auto re-login; contract tests |
| Prod data exposure in run logs | Med | Med | Result truncation; row limits; history stays local on your Mac |
| Docker: Claude login or secrets baked into the image | Low | High | Login and secrets live only in volumes / Docker secrets; image stays stateless; leak test runs in the container |
| Docker: repo paths differ from the Mac | Med | Med | Mount at the same absolute paths or store container paths per project; mount check before a run starts |
| Agent obtains a DB password / connection string | Low | High | Secrets only in Keychain → broker → `dbg-data` memory; never in argv/env/files/results; `SecretAccessHandler`; redaction; canary leak test in CI; read-only DB users recommended |
| A DB credential with write rights is used on prod | Med | High | Test connection warns on write privileges; app-level read-only (no write tools, proxy, `BEGIN READ ONLY`) |
| Malicious or changed online skill injects instructions/scripts | Med | High | Review full content before install; pin to commit SHA; updates need diff + re-approval; trusted sources only; skill scripts still pass the permission chain; agents can only suggest, never install |
| Web research leaks data or injects instructions | Med | High | Query guard (secrets/PII/internal hosts), WebFetch limited to trusted docs domains (others need approval), web content treated as untrusted data, `curl`/`wget` always blocked so the web is only reachable through the guarded tools |
| A machine fix makes things worse | Med | High | Local + staging only; exact command preview + approval; backups before config edits; recorded rollback (e.g. original replicas); automatic post-check; audit log |
| A diagnostic leaks secrets (process args, container env, ConfigMaps) | Med | High | Machine-specific redaction before agents see output; k8s Secrets never read; canary leak test extended to every diagnostic |
| Attaching a profiler pauses a production process | Low | Med | Attach checks need approval with a warning; rate-limited in production; read-only checks never attach |
| Kubernetes credentials with write access | Med | High | Read-only `view` RBAC recommended (Test connection warns otherwise); the app exposes no write verbs; kubeconfig only in memory |
| Agent gets root on a server (via your SSH keys or command injection) | Low | **Critical** | `RemoteAccessHandler` blocks `ssh`/`scp`/… and `~/.ssh`; `dbg-data` exposes no shell tool, only app-built commands; strict quoting + injection tests; recommended non-root `dbg-logs` user |
| Server logs contain tokens / PII | Med | Med | Log redaction (Bearer/JWT/passwords/URIs) + PII masking; output caps; retention; history stays local |
| Shallow or hallucinated RCA | Med | High | Schema-enforced sections; evidence must cite real `file:line` / log lines (checked); specialists run inside the repo with its own rules; confidence + open questions are mandatory |
| Parallel repo investigations exhaust usage faster | Med | Med | Concurrency setting (default 2 investigations); pause-on-limit with auto-resume; Haiku for gateway lookups |
| Wrong time window from mixed time zones | Med | Med | `TimezoneNormalizingConnector`; server zone detected at setup; tests across UTC/IST/server-local |
| Server host key changes (MITM or rebuild) | Low | High | Pinned fingerprint; mismatch blocks the connection until you re-confirm in Settings |
| Unwanted Jira write | Low | High | Agents hold no write tools; approval-only executor; audit; writes queued during a logout need a second confirmation |
| Atlassian / Slack / Coroot / Claude logs out | **High** | Med | Health monitor (5 min + before every run + run init events), status chips + Slack DM, one-click `claude mcp login` / `claude auth login`, graceful degradation table (§10b), *Evidence gaps* section in the RCA |
| Wrong one of the duplicate MCP servers used | Med | Med | One server per integration chosen in Settings; the others are disallowed in runs |
| Someone else drives your Mac via Slack | Low | High | User ID + DM-only guard chain |
| Subscription limits drained | Med | Med | Turn cap, timeout, Haiku gateway, cache, one concurrent run, rate-limit display |
| Claude Code update changes formats / tool names | Med | Med | Adapters, recorded fixtures, tested version pinned in README |
| Over-abstraction slows delivery | Med | Med | Every pattern tied to a need in §6; nothing speculative |

## 18. Backlog

Sizing: S ≤ ½ day · M ≈ 1 day · L ≈ 2 days.

- **E0 Spikes:** 1 stream-json ✅ (S) · 2 approval bridge (S) · 3 `--chrome` in `-p` (S) · 4 Coroot API (S) · 5 Mongo read-only (S) · 6 Atlassian/Bitbucket tools (S) · 7 Slack app (S)
- **E1 Foundation:** 8 tooling (S) · 9 core singletons + container + errors (M) · 10 Project/Repo/Environment/Deployment domain (M) · 11 Run + State + RunRequest builder (M) · 12 RunEvent + visitors (M) · 13 agents + protocol (M) · 14 ClaudeCommandBuilder + McpConfigBuilder (M) · 15 StreamJsonAdapter (M) · 16 Runner + decorators + workspaces (M)
- **E2 Safety & server:** 17 EnvironmentFactory ×3 (M) · 18 permission handlers ×10 (incl. web query + web fetch domain guards) + strategies ×3 (L) · 18a trusted docs domain list in Settings (S) · 19 approve bridge (M) · 20 CommandBus + commands (M) · 21 Facade (S) · 22 Fastify + guards + routes + SSE (L) · 23 SQLite schema + stores (M) · 24 Keychain service (S)
- **E3 Dashboard:** 25 projects editor (L) · 26 new run (M) · 27 run view timeline (L) · 28 approvals inbox (M) · 29 changes + report (M) · 30 history (S) · 31 settings + preflight (M)
- **E4 Data sources:** 32 SecretBroker + Keychain write-only endpoints (M) · 33 `dbg-data` server skeleton + connector registry + redaction decorator (M) · 34 Coroot connector (L) · 35 MongoDB connector + read-only proxy (M) · 36 PostgreSQL connector + read-only proxy + SQL guard (M) · 36a Server connector: ssh2 + host-key pinning + discovery (M) · 36b LogReadStrategy ×4 + RemoteLogCommandBuilder + injection tests (M) · 36c unified `LogSource` adapter + `logs_*` tools (S) · 37 Chrome run wiring + browser handlers (M) · 38 secret leak + read-only tests (M)
- **E5 Jira & Bitbucket:** 35 gateway (M) · 36 ticket proxy + My work (M) · 37 Jira drafts + executor (M) · ~~38 pipelines + worktree trigger (M)~~ dropped 2026-10-19
- **E6 Slack:** 39 bot + guards + Keychain (M) · 40 notifier + visitor (S) · 41 trigger (M) · 42 approval buttons (M)
- **E1+ RCA orchestration:** 16a RcaReport + TriagePlan + RepoFindings zod schemas (M) · 16b RunOrchestrator: 3 phases, per-repo `cwd`, `--add-dir`, parallel investigations (L) · 16c RCA re-ask on missing sections (S)
- **E4+ Data extras:** 38a Redis connector + allowlist (M) · 38b PII masking decorator + detectors (M) · 38c time-zone decorator + server zone detection (M) · 38d fix memory FTS5 + indexer + `memory_search` (M)
- **E4+ Fixing:** 38q `FixReport` schema + fix phase (resume the repo session, edits per mode, tests/lint/build) (M) · 38r UI fix verification in Chrome (before/after) (M) · 38s RemediationCommand catalog + preview/backup/post-check, local + staging only, prod hard-denied (L) · 38t custom fix command with approval (S) · 38u RCA merge of fix reports (S)
- **E4+ Machines:** 38j Target + Workload domain, discovery (M) · 38k DiagnosticCommand catalog + strategies for linuxHost / dockerHost / localMachine (L) · 38l Kubernetes target via `@kubernetes/client-node` in memory (M) · 38m runtime checks Node / Python / Go / Java / PHP + attach-approval tier (M) · 38n machine redaction + leak tests (M) · 38o `dbg-infra-debugger` agent + triage routing (S) · 38p test rigs: Docker + kind (local k8s) fixtures with planted OOM / crash-loop / disk-full bugs (M)
- **E4+ Skills:** 38e spike: `--plugin-dir` skills + `AgentDefinition.skills` in `-p` mode (S) · 38f SkillSourceAdapter (GitHub) + search (M) · 38g review/approve/pin flow + `InstallSkillCommand` + `skill_suggest` tool (M) · 38h per-agent assignment + plugin packaging (S) · 38i update check + diff approval (S)
- **E4+ Modes & effort (P4c):** 38v `RunMode` manual/auto + migration + `AutoStrategy` + remove investigate/auto-edits strategies (M) · 38w auto-approved chat card + audit actor `auto` + `/mode` command + mode pill + new-run field (M) · 38x Settings → model effort + `--effort` on every session + `runs.effort` (S)
- **E7 Ops:** 45a IntegrationHealthMonitor + `McpListAdapter` + auth-status adapter + integration State (M) · 45b status chips + banner + Settings → Integrations (server choice, Reconnect) (M) · 45c reconnect commands + `--no-browser` fallback (S) · 45d queued Jira actions + "send now?" confirmation (S) · 46a launchd install/uninstall scripts + Settings toggle (S) · 46b UsageLimitWatcher + PausedForUsageLimit + auto-resume (M) · 46c retention job (S)
- **E7 Hardening:** 43 fixture project ×8 bugs (M) · 44 fake-`claude` integration tests (M) · 45 failure modes (M) · 46 README + Slack manifest (S)

## 18a. Post-P7 backlog

Post-P7 backlog (approved 2026-10-20 by the user: agents build all of it, in order P9 → P13 after P7; P13 = Tauri Mac app, then hosted/team).

**These rules apply to every item below:**
- Generic only: project, environment, repo, service, request/job/entity ID, logs, DB, events, time window.
- Claude only via the Claude Code CLI on your subscription; never the API.
- Production is read-only.
- Agents never see secrets (§9.5).
- Jira and Slack writes happen only after your explicit **Approve** of the exact payload. No auto-approve exists, in Auto mode either.
- Not planned: PRs, fix branches or commits, message queues, error trackers, Bitbucket Pipelines, Confluence (not used).

| Phase | Days | Scope | Acceptance criteria | Gate |
|-------|------|-------|---------------------|------|
| ⬜ **P9 Investigation depth** | ~11 | Usage dashboard (10), "Why didn't it happen?" (4), Trace one ID (5), Reproduce first (7) | Missing-effect fixture: the stopping step is named; an ID timeline spans ≥ 2 log sources + 1 DB in your zone; a fix is only `applied` after the app sees fail → pass; usage per session matches the CLI's `result` | Review |
| ⬜ **P10 Proactive watch** (needs P6 + P7) | ~9.5 | Investigate mode, alert-triggered runs (1), deploy regression watch (2), nightly health digest (3), incidents (8) | 50 alerts in 5 min start ≤ 1 run; a planted regression is flagged within 45 min with its suspect commits; one digest DM per watched environment per day; unattended runs never wait on an approval | Review + 1 week of real use |
| ⬜ **P11 Learning loop** | ~3.5 | Recurring bugs (6), RCA feedback (9), fix → skill (14) | 3 similar RCAs show "Happened 3×"; 👍/👎 per specialist is visible; a skill draft only installs through the existing review | Review |
| ⬜ **P12 Workflow (approval-gated)** (needs P5 writes + P6) | ~4 | Duplicate finder (11), RCA → new Jira bug (12), share an RCA with a Slack user (18), long Slack payloads (17 → P6 story 42) | Zero writes without Approve (tested per kind); the payload is checked by hash at send time; shared RCAs are masked | Security review |
| ⬜ **P13 Platform (Tauri, then hosted/team)** | Mac ~6.5 · hosted ~9 | Tauri Mac app (15); hosted / team Tracewise (16) | Mac: a signed app starts at login with the Node helper and passes `npm run check`'s leak test. Hosted: cross-tenant leak test finds 0 | Your go-ahead first |

### P9 Investigation depth

**10. Usage dashboard** · M · deps: none (do it first: proactive runs spend your subscription unattended)
- **Goal:** time and subscription usage per run, per agent and per day, taken from what the CLI reports.
- **Builds on:** `resultMessageSchema` and `rateLimitEventSchema` (`stream-json-messages.ts`), `StreamJsonAdapter`, `repo_investigations`, `DataTable` + `Pagination`.
- **New:**
  - `resultMessageSchema` extended with `usage` (input, output, cache read, cache creation tokens), `modelUsage` and `duration_api_ms`.
  - `SessionUsageRecorder`, an Observer that writes one `session_usage` row per session: run, agent, phase, model, tokens, turns, duration, and the 5-hour/7-day utilisation before and after.
  - A **Usage** page in the rail.
- **Accept:**
  - Every finished session has one row.
  - The totals equal the CLI's `result` numbers.
  - A run's share of the 5-hour window is shown.
  - `total_cost_usd` is never shown as money: it's API-price fiction on a subscription.
- **Safety:** numbers only; no prompts or results are stored.

**4. "Why didn't it happen?"** · L · deps: none
- **Goal:** you give a cause, the expected effect and a window ("order 812 paid at 14:05, no email went out"); the agent shows the step where the chain stopped.
- **Builds on:** `RunRequestBuilder`, `RunBrief`, `phase-prompts.ts`, the single-repo path + independent verify, logs/DB/Coroot tools, git archaeology protocol, Settings `timeZone` (G9b), `RcaSectionVisitor` renderers.
- **New:**
  - `RunRequest.expectation { cause, expectedEffect, ids[], window }` and a New run entry, "Something didn't happen".
  - `effectChainSchema`: steps `{ name, repo:file:line, evidence[], status: happened | notFound | failed | notReached }` plus `stoppedAt`.
  - An optional `chain` section in the RCA, and a `ChainBlock` for the RCA tab, Markdown and Slack.
- **Accept:**
  - On 3 fixture bugs (a dropped job, a swallowed error, a false condition), `stoppedAt` names the right step.
  - Every `happened` step cites evidence.
  - All times are in your zone.
- **Safety:** an ordinary run, so the permission chain and PII masking are unchanged; read-only in production.

**5. Trace one ID** · L · deps: none
- **Goal:** any request, order, job, user or message ID, found across every log source, DB and event store in the environment, on one timeline.
- **Builds on:**
  - `coroot_query_logs` and `server_logs` (`contains` is passed as `grep -F`), plus `k8s_logs`
  - DB read tools, `Redactor`, `PiiMasker`
  - Settings `timeZone` (G9b)
- **New:**
  - `IdLogSweep`: server-side and without a model. It searches every log source of the environment in parallel, ±window, and returns `TimelineEntry[]` as absolute instants.
  - An optional "Dig deeper" run in which agents add DB rows and events (`idTimelineSchema`).
  - A **Trace** view: one column, a source chip per row.
  - Lines without a parseable timestamp go under "untimed"; their time is never guessed.
- **Accept:**
  - The sweep returns in under 15 s on fixture logs.
  - Entries from Coroot, Docker and a plain file merge in the right order.
  - With dig-deeper on, matching rows from ≥ 1 DB appear.
  - The ID is validated (≤ 200 characters, no control characters) before it goes into any command.
- **Safety:** reads only, and the ID is quoted by `RemoteLogCommandBuilder`. In production the results are masked, but the ID itself stays visible.

**7. Reproduce first** · L · deps: P4b M4 (`FixOrchestrator`)
- **Goal:** before fixing, the agent writes a failing test that reproduces the bug. The fix counts as `applied` only when that test goes from failing to passing, and the app checks this itself.
- **Builds on:** `FixOrchestrator` (resumes the repo session), `GitRepoChanges` (snapshot + diff), `fixReportSchema`, `merge-fixes.ts`.
- **New:**
  - A reproduce step before the fix prompt, returning `ReproductionReport { testFiles[], command }`.
  - `TestCommandCatalog`, a registry per stack: `npx vitest run <file>`, `npm test -- <file>`, `pytest <file>`, `go test ./pkg -run <name>`, and others.
  - `ReproductionVerifier`. The app runs the catalog command itself after the reproduce step (it must fail) and after the fix (it must pass). It also checks that the reproduce step's git diff touches only test files.
  - A `reproduction` field on `FixReport` (`verified | notReproducible + reason | unverified`).
- **Accept:**
  - Fail → pass is required for `applied`; otherwise the outcome is `partial` with the reason.
  - A reproduce step that edits non-test files is refused.
  - "Not reproducible" needs a reason and is shown on the RCA.
- **Safety:** the app runs only catalog commands with a validated file argument. Anything else goes through the permission chain as Bash. Local repo only, as today.

### P10 Proactive watch

**1. Alert-triggered runs** · L · deps: P6 (DM), P7 46b (pause on usage limit), story 55
- **Goal:** a Coroot alert (error spike, SLO breach, latency) starts an investigate-only run and DMs you the RCA.
- **Builds on:**
  - `CorootConnector`'s server-side MCP session: `list_alerts`, `list_incidents`, `get_incident_details`
  - `RunTrigger` (Factory Method), `RunManager`, the P6 `SlackNotifier` + `SlackBlocksVisitor`
  - `UsageLimitWatcher`, `ClaudeAuthMonitor`
- **New:**
  - A **Watch alerts** switch per environment (off by default).
  - `AlertWatcher`: polls every 2 min per watched environment with no model call; `watch_state` stores the last-seen alert keys.
  - `ProactiveRunGate`, a Chain of Responsibility, stopping at the first match:
    1. `WatchEnabledGuard`
    2. `ClaudeReadyGuard`
    3. `StormWindowGuard`: alerts within 10 min in one environment go into one run.
    4. `DedupGuard`: same alert key while a run is open or within a 6 h cooldown joins that run or incident.
    5. `RateLimitGuard`: default ≤ 3 runs per hour and ≤ 10 per day per project.
    6. `UsageBudgetGuard`: 5-hour utilisation < 60% and not paused.
    7. `BusyEnvironmentGuard`
  - `AlertTrigger`; `TRIGGER_KINDS` gains `alert`.
  - A skipped alert is recorded with its guard's reason, and the digest lists it.
- **Accept:**
  - A replay of 50 alerts in 5 min starts ≤ 1 run.
  - A repeat within the cooldown starts 0.
  - The RCA DM arrives ≤ 1 min after `rcaReady`.
  - After the Mac wakes, alerts older than 30 min don't start runs.
- **Safety:** `investigate` mode (story 55): every "ask" becomes deny, so nothing waits and nothing edits. No Chrome (no tabs open while you're away) and no sandbox question. You can take over with `/mode manual`. Production is read-only as always.

**2. Deploy regression watch** · M · deps: story 55, story 57, P6
- **Goal:** after a deploy, compare errors and latency before and after. If they got worse, start a run that names the suspect commits.
- **Builds on:** `k8s_rollout_history`; Coroot `query_metrics` / `get_application_status` and `server_logs`, called server-side; `GitRepoChanges`; the git archaeology protocol; `ProactiveRunGate`.
- **New:**
  - Per repo × environment: `deploy { branch?, remote? }`.
  - `DeployDetector` with two `DeploySource`s:
    - `GitRefDeploySource`: `git ls-remote` every 5 min. A new head triggers `git fetch <remote> <branch>`, which only updates `refs/remotes/*` and never the working tree, branches or stash. The deploy time is when the new head is first seen plus a CI delay (default 10 min).
    - `KubernetesRolloutDeploySource`: a new rollout revision, with its real time.
  - `RegressionComparator`: 30 min before vs 30 min after. Flagged when errors are ≥ 2× and ≥ +20, or p95 latency is ≥ 1.3× (configurable). Uses Coroot when it exists; otherwise counts log lines matching `error|exception|fatal`.
  - A flag starts a run through the gate (`TRIGGER_KINDS` gains `deploy`), with the brief carrying `old..new` and `git log old..new`.
- **Accept:**
  - A planted regression on the fixture is flagged within 45 min.
  - A no-change replay flags 0.
  - The RCA's Related section lists the suspect commits with their SHAs.
- **Safety:** the comparison is read-only and uses no model. Git runs as you, the app runs it, and it never pushes.

**3. Nightly health digest** · M · deps: P6
- **Goal:** one Slack summary per watched environment ("3 new error types on staging").
- **Builds on:**
  - `get_application_status` log patterns, `list_alerts` / `list_incidents`
  - `k8s_pods`, `server_diagnose` (disk, failed units)
  - P6 `SlackNotifier`, the retention job's daily timer
- **New:**
  - `HealthDigest`: a deterministic sweep at a set time (default 07:30 in your zone; it catches up after the Mac wakes).
  - `health_baselines` stores yesterday's log-pattern hashes, so only new error types count.
  - One `DigestBlock` rendered to Slack and the Overview page.
- **Accept:**
  - Exactly one DM per environment per day.
  - A planted new error type appears in it.
  - Zero Claude sessions are spent.
- **Safety:** reads only; production results are masked; it never starts a run by itself (each line has a "Debug this" button).

**8. Incidents** · L · deps: story 56 (auto-join); manual grouping works without it
- **Goal:** group several runs into one incident, with a shared timeline and one RCA.
- **Builds on:** `TimelineDtoVisitor`, `rca-assembler.ts`, `rcaReportSchema`, `MarkdownRcaRenderer`, `DedupGuard`.
- **New:**
  - `incidents` (id, project, environment, title, opened/closed) and `incident_runs`.
  - "Group as incident" on Runs; alert runs with the same alert key join automatically.
  - `IncidentTimeline`: the runs' events merged by instant.
  - `IncidentRcaWriter`: one structured session over the member RCAs, giving an RCA with `incidentId`.
- **Accept:**
  - 3 runs make 1 incident with a timeline in order.
  - The incident RCA validates against the schema.
  - Removing a run updates the incident.
- **Safety:** works only from stored RCAs, so nothing new is read.

### P11 Learning loop

**6. Recurring-bug detection** · M · deps: M4 fix memory
- **Goal:** flag a bug that has happened N times and propose a permanent fix.
- **Builds on:** `FixMemory`, `FixMemoryIndexer`, `memory_search`, Memory page.
- **New:**
  - A `fix_memory.signature` column: root-cause `repo:file` plus the error class, normalised. Recurrence is a `GROUP BY` on it, with no new table.
  - `RecurrenceDetector`, an Observer that runs after the indexer and emits `recurrence { count, runIds }` when count ≥ 3 within 90 days.
  - An RCA badge, "Happened 3×", and a "Plan a permanent fix" run whose brief carries all N RCAs. Its output goes into Prevention.
  - A **Recurring** filter on Memory.
- **Accept:**
  - 3 fixture RCAs with the same root cause raise the badge.
  - Different files don't.
- **Safety:** reads only.

**9. RCA feedback** · S+M · deps: none
- **Goal:** 👍/👎 plus a note per RCA, which feeds prompt tuning and a per-specialist usefulness view.
- **Builds on:** RCA tab, `repo_investigations.specialist`, `FixMemory` triage top 3.
- **New:**
  - `rca_feedback` (run, vote, note, at).
  - `runs.prompt_version`: a hash of `phase-prompts.ts` + `agent-catalog.ts`.
  - A usefulness view: 👍 rate by specialist × prompt version.
  - 👎 RCAs are left out of triage's top-3 past fixes.
- **Accept:**
  - The vote is stored and shown.
  - The view groups by specialist and version.
  - A 👎 RCA is no longer handed to triage.
- **Safety:** local only. Prompts are changed by you; nothing tunes itself.

**14. Fix → runbook/skill** · M · deps: story 64, M5 skills
- **Goal:** turn a repeated fix into a reusable skill after you review it.
- **Builds on:** `QuickClaudeTasks.ask` (Sonnet, `--restricted`), the existing **Add SKILL.md** flow (preview, agents, Install, `skill.upload`, pinned by blob id).
- **New:**
  - `SkillDraftWriter`: from the recurring RCAs and their applied fixes, it drafts a SKILL.md (front matter; symptoms, checks, fix pattern, verification).
  - "Make a skill" on a recurring group opens the draft in the upload review.
  - Source label: "From fixes".
- **Accept:**
  - The draft passes the upload parser.
  - Nothing installs without Install.
  - An installed skill shows under Related in later RCAs.
- **Safety:** the draft is shown in full. It's run through `Redactor` and `PiiMasker` first, so no hosts or values end up in a skill.

### P12 Workflow (approval-gated)

**11. Duplicate finder** · M · deps: P5 read path
- **Goal:** on a ticket, show similar past bugs and their fixes.
- **Builds on:** `McpJiraGateway` (`searchJiraIssuesUsingJql`, already allowlisted), `FixMemory`, My work, triage brief.
- **New:**
  - `DuplicateFinder`. It takes keywords from the summary deterministically (stopwords removed, quoted for JQL) and runs `project = <key> AND issuetype = Bug AND text ~ "<terms>" AND key != <key>`, plus memory search.
  - A "Possible duplicates" panel on My work, and the top 3 in the triage brief.
- **Accept:**
  - Runs in under 2 s with the direct login.
  - A fixture duplicate ranks in the top 3.
  - JQL injection attempts in a summary are neutralised.
- **Safety:** reads only. "Mark as duplicate" is a `jiraComment` draft, so it waits for your Approve.

**12. RCA → new Jira bug** · M · deps: P5 Jira writes
- **Goal:** a draft ticket for a related defect a run found.
- **Builds on:**
  - `JiraDrafts`, `AtlassianJiraWriter`, `JIRA_WRITE_TOOL`, `assertWritePathCall`
  - `APPROVAL_KINDS`, payload hash
  - RCA Related (sibling defects), `JiraCommentRenderer`
- **New:**
  - The `jiraCreate` approval kind, with payload `{ projectKey, issueType: Bug, summary, description }`.
  - `createJiraIssue` added to the write path only.
  - A "Draft Jira bug" button per sibling defect.
- **Scope:** check on consent whether `write:jira:agent-interface` covers create. If Atlassian needs more, add only that scope to the optional write set and **Reconnect** once.
- **Accept:**
  - Deny or timeout creates nothing.
  - A changed payload is refused by hash.
  - One create per Approve, never retried.
- **Safety:** agents never call it; only the button creates the draft. No auto-approve.

**18. Share an RCA with a Slack user** · M+S · deps: P6 bot (stories 39–40)
- **Goal:** from a run's RCA tab, pick a teammate and send them the RCA summary.
- **Placement:** after P6, not inside it. P6 keeps G6 ("only your user ID") and its acceptance test unchanged; this item is the deliberate scope change.
- **Sent as:** **the Tracewise bot** (recommended).
  - Its token is already in the Keychain, the send is server-side, there's no model call, and the message is clearly from the app.
  - Rejected: **your Slack MCP**. It needs a Claude turn through your own Claude Code's MCP server, which breaks the "runs independent of your Claude Code" rule. It would also use your subscription and post as you.
- **Builds on:** P6 bot + `SlackBlocksVisitor`, `APPROVAL_KINDS` + payload hash, `Redactor`, `PiiMasker`, `MarkdownRcaRenderer`.
- **New:**
  - Settings → Slack → **Share recipients**: an allowlist you build from a user picker (bot `users.list`, cached and filtered locally; read-only).
  - The `slackShare` approval kind with payload `{ recipientId, blocks, file }`.
  - `RcaShareSender`: `conversations.open` + `chat.postMessage` + the RCA Markdown as a file (`files.uploadV2`). There's no link, because localhost means nothing to a teammate.
  - New bot scopes: `users:read`, `im:write`, `files:write`.
- **Accept:**
  - Recipients not on the allowlist are refused.
  - Each send needs its own Approve of the exact message and recipient, in both Manual and Auto.
  - A changed payload is refused by hash.
  - The leak test's canaries appear 0 times in a shared message.
  - The teammate's replies are ignored, because `UserIdGuard` is unchanged.
- **Safety:** the RCA leaves your Mac, so masking is applied before the draft exists. Production RCAs are always masked.
- **Exact G6 text when approved:** `| G6 | Only your work, only with your permission | Jira: only tickets assigned to you, and **zero Jira writes without your explicit Approve**; Slack: commands only from your user ID; an RCA goes to someone else only to a recipient you allowlisted, after your Approve of the exact message |`

**17. Approvals from your phone** · S · deps: P6 story 42
- Already covered by P6: approval buttons → `DecideApprovalCommand`, and Jira drafts are Approvals.
- **Addition (story 74):** a draft whose payload is too long for a Slack block (> 3,000 characters, e.g. a long RCA comment) gets "Open to review" and **no Approve button**. You approve only where the full payload is visible.

### P13 Platform (Tauri, then hosted/team)

**15. Tauri Mac app** · L · deps: none functionally; Apple Developer ID for signing
- **Goal:** a Mac app instead of localhost in a browser.
- **Builds on:** `ServiceController` (replaces `LaunchdServiceController`), `UrlOpener`, `SecretStore`, the `tracewise://` redirect already planned in §10 Jira, `CrashSentinel`.
- **New:**
  - The Node server as a single executable (Node SEA), run as a Tauri sidecar with a health handshake.
  - Rust only at the edges: `LoginItemServiceController`, menu-bar status (live runs, pending approvals), a `tracewise://` deep link for OAuth, Touch ID through LocalAuthentication (WebAuthn with `localhost` as the RP ID won't hold in a webview), and optionally a Rust Keychain `SecretStore` (the `security` CLI keeps working).
  - Self-heal's "Apply & restart" works only in a dev checkout; the app restarts the helper instead.
  - A full Rust backend stays optional, module by module.
- **Accept:**
  - The signed, notarized app starts at login.
  - `npm run check` and the leak test pass against the bundled helper.
  - OAuth comes back through `tracewise://`.
- **Safety:** same chain and same Keychain items; no secrets in the bundle.

**16. Hosted / team Tracewise** · L (5 stories) · deps: 15 not required
- **Goal:** a shared server with no local repos, multi-user, with roles.
- **Builds on:** the `RepoSource` plan in §10 Bitbucket (`LocalRepoSource`, `BitbucketCloneRepoSource`), the Bitbucket token in `SecretStore`, project scoping (G1).
- **New:**
  - `BitbucketCloneRepoSource`: a per-run temp clone; the token goes through a git credential helper and never into argv, env or URL. The token needs **Repositories: read**.
  - `users`, `memberships(project, role: viewer | debugger | admin)`; approvals decided by role.
  - `EncryptedSecretStore` for a server without Keychain.
  - Per-user Claude login (`CLAUDE_CONFIG_DIR` per user): a run uses the subscription of the user who started it, never a shared one.
  - Frontend runs get no `--chrome` (`BrowserPolicy` none).
- **Accept:**
  - The cross-tenant leak test finds 0.
  - A viewer can't approve.
  - A clone is deleted when its run ends.
- **Safety:** approved 2026-10-20 (move it from §3 "Out" to "In" when P13 starts); production stays read-only; one Claude account never serves another user.

### Risks

| Risk | L | I | Mitigation |
|------|---|---|------------|
| Alert storm spawns many runs | High | High | `StormWindowGuard` (one run per 10 min per environment), `DedupGuard` + 6 h cooldown, `RateLimitGuard` (3 per hour, 10 per day), skipped alerts listed in the digest |
| Auto runs drain the subscription | Med | High | `UsageBudgetGuard` (5-hour window < 60%), single-repo path, investigate mode (no fix phase), Usage page (story 47) built first, Watch off by default |
| Unattended run waits on an approval or acts alone | Med | High | `investigate` mode turns every "ask" into deny; no Chrome; you take over with `/mode manual` |
| Deploy watch false positives (traffic changes, CI lag) | Med | Med | Two thresholds (ratio and absolute), CI delay, k8s rollout time preferred, no-change replay test |
| Wider Atlassian scope (Jira create) | Med | High | Optional scopes, Reconnect once, write tools only on the approval path, payload hash, create-only (no update or delete), four-tool read allowlist unchanged |
| An RCA shared outside your Mac leaks data | Med | High | Allowlisted recipients, per-message Approve, `Redactor` + `PiiMasker` before the draft, canary leak test on shared payloads, file attachment instead of a link |
| Tauri packaging (Node SEA, signing, sidecar Keychain access) | Med | Med | Spike first (SEA with `node:sqlite` + ssh2 pure JS); keep the `security` CLI path; launchd remains the fallback |
| Hosted multi-tenancy (cross-project leaks, shared subscription) | Med | Critical | Per-user `CLAUDE_CONFIG_DIR`, project-scoped queries tested, per-run clones deleted, cross-tenant leak test as a gate; only on request |

### Backlog (continues §18)

- **E8 Investigation depth (P9):**
  - 47 `session_usage` capture from `result` / `rate_limit_event` (M)
  - 48 Usage page (M)
  - 49 missing-effect run: entry, `RunRequest.expectation`, prompt, `effectChainSchema` (L)
  - 50 `ChainBlock` on RCA tab / Markdown / Slack (M)
  - 51 `IdLogSweep` + Trace view (M)
  - 52 dig-deeper ID run + `idTimelineSchema` (L)
  - 53 reproduce step + `ReproductionReport` (M)
  - 54 `TestCommandCatalog` + `ReproductionVerifier` + `FixReport.reproduction` + merge rules (L)
- **E9 Proactive (P10):**
  - 55 `investigate` mode (`UnattendedStrategy`, no Chrome, `/mode` takeover) (M)
  - 56 `AlertWatcher` + Watch switch + `watch_state` (M)
  - 57 `ProactiveRunGate` guards (M)
  - 58 `AlertTrigger` + trigger kinds `alert` / `deploy` + RCA DM (S)
  - 59 `DeployDetector` + `GitRefDeploySource` + `KubernetesRolloutDeploySource` + repo deploy config (M)
  - 60 `RegressionComparator` + suspect commits + run (M)
  - 61 `HealthDigest` + `health_baselines` (M)
  - 62 incidents store + grouping + `IncidentTimeline` (L)
  - 63 `IncidentRcaWriter` (M)
- **E10 Learning (P11):**
  - 64 `fix_memory.signature` + `RecurrenceDetector` + permanent-fix run (M)
  - 65 `rca_feedback` + `runs.prompt_version` (S)
  - 66 usefulness view + 👎 left out of triage memory (M)
  - 67 `SkillDraftWriter` → Add SKILL.md review (M)
- **E11 Workflow (P12):**
  - 68 `DuplicateFinder` (M)
  - 69 `jiraCreate` kind + `createJiraIssue` write path + scope check (M)
  - 72 Share recipients allowlist + Slack user picker (S)
  - 73 `slackShare` kind + masked render + `RcaShareSender` (M)
  - 74 Slack "Open to review" for long payloads (S)
- **E12 Platform (P13, on request):**
  - 75 Node SEA sidecar + handshake (L)
  - 76 Tauri shell + menu bar + `LoginItemServiceController` (M)
  - 77 `tracewise://` OAuth (S)
  - 78 native Touch ID (M)
  - 79 Rust Keychain `SecretStore`, optional (M)
  - 80 signing + notarization + updates (M)
  - 81 `RepoSource` + `BitbucketCloneRepoSource` (L)
  - 82 users + roles + memberships (L)
  - 83 `EncryptedSecretStore` (L)
  - 84 per-user Claude login (M)
  - 85 tenant isolation + cross-tenant leak test (M)

**Recommended first three:** "Why didn't it happen?" (P9), then alert-triggered runs and the deploy regression watch (P10).
- "Why didn't it happen?" goes first because it depends on nothing and can start right after P5.
- The two proactive items need P6 (DM), P7 46b (pause on usage limit), and stories 55 and 57.
- Build story 47 (usage capture, M) before them, so you can measure what unattended runs cost on your subscription.

## Open questions

1. **Model per agent:** Opus for all (default), or Sonnet for read-only agents to save subscription usage?
2. **Staging access:** read-only by default (like prod), or read-write like local?
3. **Coroot:** one Coroot instance for all environments, or a separate one per environment? (The data model supports both.)
4. **Read-only DB users:** can you create read-only MongoDB/PostgreSQL users for staging and production? This is the strongest protection, and the app works either way.
5. **Server user:** can you create a non-root `dbg-logs` user on servers (log read access only)? Otherwise the app uses `root`, but only for its fixed read-only log commands.
6. **SSH auth for servers:** private key (from `~/.ssh` or pasted) or password, or both depending on the server?
7. **Timeline:** accept ~36 working days, or trim to 30 by moving Slack buttons later? (Bitbucket Pipelines dropped 2026-10-19.)
8. **Your time zone:** use your Mac's zone (likely `Asia/Kolkata`)?
