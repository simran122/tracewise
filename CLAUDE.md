# debug-agent

Personal, project-scoped debugging app that drives the headless Claude Code CLI (subscription auth) and produces an RCA per run. Plan: `docs/PLAN.md`. Spike findings: `docs/spikes.md`.

**New session? Start with the "▶ Resume here" block at the top of `docs/PLAN.md`:** phase status, next step, open items and working rules.

## Rules

- TypeScript strict, **no `any`**. External data enters as `unknown` and is parsed with zod at the boundary.
- OOP: domain logic lives in classes behind interfaces. Constructor injection only. `src/server/container.ts` is the only place that instantiates collaborators.
- Design patterns are mapped in PLAN §6. Extend a pattern (new class, new registry entry) instead of adding `switch`/`if` chains.
- Lookup maps over 3+ branch conditionals.
- DRY: shared zod schemas live in `src/shared` and are used by server, CLI, and web.
- **Never** put secrets in argv, env, files, logs, events, or tool output (PLAN §9.5).
- **Never** let agents write to Jira without an explicit user approval (PLAN §9.3).
- **Production is read-only**, with one exception (your decision, 2026-10-20): `app_request` may call the app there, but every call asks you, even in Auto (PLAN §9.5). Fix actions stay refused.
- **Runs are independent of the user's own Claude Code** (your rule, 2026-10-17). A run never uses global/user settings, `~/.claude/CLAUDE.md`, user skills, plugins, agents, MCP servers, hooks, or auto-memory (read or write). Every session keeps `--setting-sources project`, `--strict-mcp-config`, and `autoMemoryEnabled: false` / `autoDreamEnabled: false` in `--settings` (set in `ClaudeCommandBuilder`, tested). Everything a run needs comes from the app: its agent definitions, its plugin of approved skills, its MCP bridges. The repo's own `CLAUDE.md` and `.claude/` still apply (that's the project, not the user).
- Imports use `.js` suffixes (NodeNext ESM).
- **UI copy: one short line at most.** Hints, help text, subtitles, dialog descriptions and empty-state messages are a single short line (about 60 characters; 52 in Settings rows). No paragraphs under titles, fields or buttons. Errors may wrap, but go under the field they belong to (the API returns `fields`), or in the form body when no field fits; never beside a control or in a dialog footer, and never with API paths like "body/name".
- **Every modal has a fixed height** (your rule, 2026-10-17): set once on `.dialog` per size (`sm` for one or two fields, `md`, `lg`), never by its content; the body scrolls between the fixed header and footer. Don't override a dialog's height per feature.
- **Lists that can grow are full-height tables with pagination at the bottom** (`DataTable` with `fill` + `Pagination`), like Memory.
- **No background fills on inline chips, references or inline code** (your rule, 2026-10-20); fills only for cards, code blocks, meaning-bearing Pills and hover.
- **Every empty state sits in the middle of its area** (your rule, 2026-10-17): `EmptyState` takes the space it's in and centres itself; give its container the height (e.g. `min-height: 100%`), with or without a side panel beside it. Never an empty message stuck at the top.
- **No deprecated APIs** (functions, options, packages, Sass features, Node APIs). Check the library's current docs (Context7) before using an API and use its replacement. `@typescript-eslint/no-deprecated` is on for every file, including `eslint.config.js`; never disable it. Deprecation warnings from the build, tests or server log count as failures to fix.
- Keep Mac-only things (Keychain, launchd, Claude in Chrome, `open`) behind interfaces (`SecretStore`, `BrowserPolicy`, …) so tests can swap fakes, and take every path and host from config, never `os.homedir()` or literals.

## Commands

- `npm run check` — typecheck + lint + tests on two workers (must be green before done). Run it once at the end; while working, run only the affected test files (`npx vitest run <files>`).
- `npm run check:full` — adds the real-database containers (Postgres, Mongo, Redis, OpenSSH, k3s) and the bundle budget: only when a data connector or the build changes. Heavy on the Mac.
- Check the UI with Claude in Chrome on the running app, not Playwright (your call, 2026-10-18). `npm run e2e` stays for when you ask for it.
- `npm run cli -- --project <file> --env <kind> "<problem>"` — smoke RCA run
