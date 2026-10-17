# tracewise

**Tracewise** is a personal debugging app that runs a team of Claude Code agents on your own projects and returns a full **Root Cause Analysis (RCA)** for every run.

- **One Lead per run** plans the investigation and writes the RCA.
- **Specialist agents** (API, frontend, database, infra, tests, build, …) each work **inside one repo on your Mac**, so that repo's `CLAUDE.md` and rules apply.
- **Agents are isolated.** They share context only through the Lead's curated Run Brief, and can ask the Lead questions mid-task.
- **Nothing risky runs without you.** Every action passes a permission chain; anything outside the read-only list waits for your Approve or Deny.
- **Runs on your Claude subscription** through the headless Claude Code CLI; no API key is used.

## Status

| Phase | Scope | State |
|-------|-------|-------|
| P0 | Spikes against the real Claude Code CLI | done |
| P1 | RCA engine: triage → per-repo investigations → RCA | done |
| P2 | Safety + server: permission chain, approvals, SQLite, HTTP API, live events, Lead messaging | done |
| P3 | Dashboard (React): runs, conversation, RCA, approvals, projects, settings | in review |

Full plan: [`docs/PLAN.md`](docs/PLAN.md) · spike findings: [`docs/spikes.md`](docs/spikes.md) · how agents work: [`docs/design/agent-teams.html`](docs/design/agent-teams.html)

## Requirements

- macOS, Node 26+
- [Claude Code](https://code.claude.com) installed and logged in with your subscription (`claude auth status`)

## Setup

```bash
npm install
npm run check        # typecheck (server + web) + lint + tests + bundle budget
npm run e2e          # browser tests (Playwright; fake Claude CLI and a virtual Touch ID, no subscription use)
```

## Run

**Keep it running in the background** (recommended): starts at login, restarts if it stops, survives closing the lid and reboots.

```bash
npm run service:install    # builds the dashboard and installs a macOS LaunchAgent
npm run service:status     # is it running? where are the logs?
npm run service:restart    # after pulling new code
npm run service:uninstall  # back to starting it yourself
```

Then open **http://localhost:4317**. The first visit asks you to create your account (username + password, then Touch ID). After that you sign in with **Touch ID**, or your password as the backup, and stay signed in for 30 days. Forgot the password? `npm run account:reset` removes the sign-in (projects and runs stay) so you can create it again.

**Or run it in a terminal:** `npm run build && npm run server`. For UI work, `npm run dev` runs the server and Vite at http://localhost:5173 (API proxied).

**API** (sign in once, keep the session cookie):

```bash
curl -c jar -H "content-type: application/json" http://localhost:4317/api/auth/login \
  -d '{"username":"<you>","password":"<password>"}'
curl -b jar -X POST -H "content-type: application/json" http://localhost:4317/api/runs \
  -d '{"projectId":"<project-id>","environment":"local","problem":"Describe the bug","sandbox":false}'
```

Pending approvals: `GET /api/approvals?status=pending`, decide with `POST /api/approvals/<id>/decision {"approve":true}`. Live events: `GET /api/runs/<id>/events` (SSE).

**Try it on the sample shop** (a small app with a planted bug, for a browser run with Claude in Chrome):

```bash
npm run fixture:shop       # web http://localhost:5180, API http://localhost:3010
```

Add `test/fixtures/sample-shop/project.json` as a project (or point an existing one's local URLs there), then start a run: "Cart page crashes on null.toFixed". Triage and the frontend specialist open the page in your Chrome; turn this off under Settings → Browser for frontend bugs.

**CLI** (investigation only, no approvals):

```bash
npm run cli -- --project test/fixtures/sample-shop/project.json "Cart page crashes on null.toFixed"
```

## Safety

- Agents never see secrets: deny rules, a secret-access guard, and (from P4) a secret broker that hands credentials only to the app's own connectors.
- No SSH, Keychain, environment dumps, raw network tools, or Jira writes from agents.
- Production is read-only.
- Every decision is written to an audit log.
- The dashboard is local only and needs sign-in: Touch ID (passkey) or password (salted scrypt), 30-day sessions stored only as hashes, sign-in locks after repeated failures.

## Development

```bash
npm run typecheck
npm run lint
npm test
npm run format
```
