# ai-debugger

A personal debugging app that runs a team of Claude Code agents on your own projects and returns a full **Root Cause Analysis (RCA)** for every run.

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
npm run e2e          # browser tests (Playwright; fake Claude CLI, no subscription use)
```

## Run

**Dashboard + server** (local only):

```bash
npm run build        # builds the dashboard into dist/web
npm run server       # prints http://127.0.0.1:4317/#token=…  (open it once; the token becomes a cookie)
```

For UI work, `npm run dev` runs the server and Vite. Open `http://localhost:5173/#token=…` with the token the server printed; API calls are proxied to the server.

**API** (same token):

```bash
TOKEN=<printed token>
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  --data @project.json http://127.0.0.1:4317/api/projects/<project-id>
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  http://127.0.0.1:4317/api/runs \
  -d '{"projectId":"<project-id>","environment":"local","problem":"Describe the bug"}'
```

Pending approvals: `GET /api/approvals?status=pending`, decide with `POST /api/approvals/<id>/decision {"approve":true}`. Live events: `GET /api/runs/<id>/events` (SSE).

**CLI** (investigation only, no approvals):

```bash
npm run cli -- --project test/fixtures/sample-shop/project.json "Cart page crashes on null.toFixed"
```

## Safety

- Agents never see secrets: deny rules, a secret-access guard, and (from P4) a secret broker that hands credentials only to the app's own connectors.
- No SSH, Keychain, environment dumps, raw network tools, or Jira writes from agents.
- Production is read-only.
- Every decision is written to an audit log.

## Development

```bash
npm run typecheck
npm run lint
npm test
npm run format
```
