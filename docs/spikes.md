# P0 Spikes — findings (2026-10-16)

Claude Code `2.1.301`, Node `26.6.0`, macOS.

| # | Spike | Result | Consequence for the build |
|---|-------|--------|---------------------------|
| 1 | Headless stream-json on subscription | ✅ `apiKeySource: "none"`. Messages: `system/init`, `assistant` (text, thinking, tool_use), `user` (tool_result), `rate_limit_event`, `result`. `result` carries `session_id`, `num_turns`, `permission_denials`, `terminal_reason`, `total_cost_usd` (equivalent cost, not billed) | `StreamJsonAdapter` maps these 5 types; unknown types are logged and ignored. `rate_limit_event.rate_limit_info` has `status`, `resetsAt`, and `unifiedWindows.{five_hour,seven_day}.utilization` → drives `UsageLimitWatcher` and the header meter |
| 2 | `--permission-prompt-tool` round-trip | ✅ Input `{ tool_name, input, tool_use_id }`. Output: one text block containing JSON `{"behavior":"allow","updatedInput":{…}}` or `{"behavior":"deny","message":"…"}`. Denials appear in `result.permission_denials` | Bridge contract confirmed. Claude Code auto-allows its own read-only commands (e.g. `echo`) **without** calling the bridge, so our chain sees only calls that need a decision; deny rules must therefore **also** be in `--disallowedTools` |
| 3 | Secret broker over a Unix socket | ✅ The MCP server spawned by `claude` received the secret over the socket (length logged only); socket deleted after one use | ⚠️ **macOS limits socket paths to 104 bytes**, so the broker uses `mkdtemp(os.tmpdir()/dbg-)` with mode `0700`, never long project paths |
| 4 | `--json-schema` | ✅ Validated object in `result.structured_output`. ⚠️ Found in P1: the CLI rejects schemas carrying `"$schema": ".../draft/2020-12/schema"` (zod's default) with `no schema with key or ref` | `toCliJsonSchema()` emits **draft-07 without `$schema`**; a test guards it. ⚠️ Also found in P1: the result is delivered through the built-in **`StructuredOutput` tool**, which agents with an explicit `tools` list don't have. `ClaudeCommandBuilder` adds it automatically whenever a schema is required (tested). `TriagePlan`, `RepoFindings`, `RcaReport`, and gateway lookups use it |
| 5 | `--add-dir` + other repos' `CLAUDE.md` | ⚠️ Not loaded by default. ✅ Loaded with env **`CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`** | Triage (project-wide) sets this env var; specialists run with `cwd` = their repo, so its rules load natively |
| 6 | `--settings '{"sandbox":{"enabled":…}}'` | ✅ Accepted | Per-run sandbox choice from chat → `--settings` |
| 7 | Claude in Chrome in `-p` | ✅ `--chrome` connects to your Chrome (`claude-in-chrome: connected`); 22 browser tools; **every browser tool call goes through `--permission-prompt-tool`** | `BrowserScopeHandler` + `ProductionGuardHandler` can inspect each `navigate` URL and `computer` action. Tools are deferred (loaded via `ToolSearch`); allow `ToolSearch` in browser runs |
| 8 | Restricted mode | ✅ `--restricted` removes Bash/code-running tools and ignores settings files | Use for the Jira write executor and gateway lookups |
| 9 | MCP inventory | ⚠️ In headless mode **Atlassian (plugin + claude.ai) and Slack show `needs-auth`**; Playwright `connected`; MongoDB plugin `pending` | **Action for you:** run `claude`, then `/mcp`, and authenticate **Atlassian** and **Slack**. Then I'll record the Jira/Bitbucket tool names. Bitbucket Pipelines support is still unknown until then |
| 10 | Coroot API | ✅ Routes from Coroot source: `POST /api/login`, `GET /api/project/{p}/app/{app}`, `/app/{app}/logs`, `/app/{app}/tracing`, `/app/{app}/rca`, `/incidents`, `/incident/{id}`. **Recent Coroot versions also ship an official MCP server at `/mcp`** (OAuth bearer) with 17 tools: `query_logs`, `traces_summary`, `traces_errors`, `traces_outliers`, `get_trace`, `get_incident_details` (Coroot's own RCA), `get_application_status`, `list_applications`, `list_alerts`, `list_incidents`, `list_nodes`, `get_node_details`, `query_metrics`, `list_metric_names`, `list_projects`, `select_project`, and **`resolve_alerts` (the only write)** | **Decision needed** (see below) |
| 11 | Slack app | ⏳ Needs you: create the app in your workspace (manifest provided in P6) | Not blocking until P6 |
| 12 | SSH log strategies | ⏳ Will run against a local Docker SSH test container (Docker + PM2 + journald + files) in P4; your real servers are configured later through the app (credentials never pass through chat) | Not blocking until P4 |

## Open decision from spikes

**Coroot access.** Your Coroot version decides it:

- **If your Coroot has `/mcp`** (official MCP): use it directly. OAuth tokens are held by Claude Code (agents never see them). We block `resolve_alerts` and get 16 read-only tools, including Coroot's own incident RCA and PromQL metrics, for less code.
- **If not:** our own read-only `dbg-data` Coroot connector using `/api/login` + the GET routes above, as planned.

Both stay behind the same `LogSource` boundary, so the rest of the app doesn't change.
