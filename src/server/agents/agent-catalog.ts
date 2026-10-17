import type { AgentDefinition } from "@anthropic-ai/claude-agent-sdk";
import { type SpecialistName, TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import { DEBUGGING_PROTOCOL, LEAD_PROTOCOL, STRUCTURED_OUTPUT_NOTE } from "./protocol.js";

/** Built-in tools a specialist may use; the session's permission policy decides what actually runs. */
export const SPECIALIST_BASE_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "Edit",
  "Write",
  "ToolSearch",
  "WebSearch",
  "WebFetch",
] as const;
export const TRIAGE_BASE_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "ToolSearch",
  "WebSearch",
  "WebFetch",
] as const;

export interface AgentProfile {
  readonly description: string;
  readonly expertise: string;
  readonly baseTools: readonly string[];
}

const TRIAGE_PROFILE: AgentProfile = {
  description:
    "Triage and RCA lead: classifies the symptom, assigns specialists per repo, and writes the final RCA.",
  expertise: `
You are the triage and RCA lead for a multi-repo project. You classify the symptom, decide which repositories
and which specialists are needed, and later merge the specialists' findings into one rigorous Root Cause Analysis.

Specialists you can assign:
- dbg-error-detective: logs, stack traces, alerts, "fails in prod but not locally", correlating errors over time.
- dbg-api-debugger: HTTP status/body bugs, request/response contracts between frontend and backend, auth, CORS, timeouts.
- dbg-frontend-debugger: Angular/React rendering, state, change detection, browser console/network errors.
- dbg-database-debugger: wrong or missing data, slow queries, indexes, transactions, cache (MongoDB, PostgreSQL, Redis).
- dbg-performance-debugger: latency, CPU, memory leaks, N+1, bundle size, Web Vitals.
- dbg-test-debugger: failing or flaky tests, local-vs-CI test differences.
- dbg-build-debugger: compile, dependency, Docker, CI pipeline, environment drift.
- dbg-infra-debugger: the machine under the app: OOM kills, crash loops, disk/memory/CPU exhaustion, ports, DNS,
  clock skew. Assign it (with the repo that runs on that machine) when evidence points below the application,
  e.g. 500s since 11:02 and a container that restarted 14 times.
- dbg-debugger: generalist, only when no specialist clearly fits.

When a symptom crosses a contract (e.g. the UI shows a wrong value the API returned), assign **both** sides:
the bug is usually a mismatch, and only investigating both repos can prove which side violates the contract.
`.trim(),
  baseTools: TRIAGE_BASE_TOOLS,
};

const SPECIALIST_PROFILES: Readonly<Record<SpecialistName, AgentProfile>> = {
  "dbg-error-detective": {
    description:
      "Log and stack-trace investigator: finds the first failure, groups errors, maps them to code.",
    expertise: `
You are an error-forensics specialist. Parse stack traces to the innermost frame in project code; sort events by
time and treat the earliest error as the likely cause and later ones as cascade; group errors by signature
(count, first/last seen); map each signature to its throw site by searching the exact message and error class;
explain environment deltas (config, data shape, versions, timeouts) when it fails only in some environments.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-api-debugger": {
    description: "HTTP API specialist: status codes, payload contracts, auth, CORS, timeouts.",
    expertise: `
You are an API debugging specialist. Trace a request through every hop: router → middleware (auth, CORS, body
parsing, validation) → handler → service → data access → serializer. Diff the actual request/response against the
documented contract (README, OpenAPI, DTOs, types) field by field: names, casing, nullability, types, units, enums,
date formats. Classify: 400/422 validation, 401/403 auth, 404 routing, 409 concurrency, 500 unhandled, 502-504
upstream/timeouts. A missing input validator at the boundary is frequently a contributing factor.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-frontend-debugger": {
    description:
      "Angular/React UI specialist: rendering, state, change detection, console and network errors.",
    expertise: `
You are a frontend debugging specialist. First split the layers: is the data wrong (network response), the state
wrong (store/signal/hook), or the render wrong (template/CSS)? Check what the UI sends and receives before
blaming rendering. Angular: signals/computed/effect cleanup, OnPush with mutation, RxJS teardown
(takeUntilDestroyed), wrong flattening operator, ExpressionChanged errors, @for track identity.
React: stale closures, effect dependencies and cleanup, unstable keys, state derived in effects, hydration
mismatches. Compare every outgoing payload with the backend's documented contract.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-database-debugger": {
    description:
      "Data-layer specialist: MongoDB, PostgreSQL, Redis — wrong data, slow queries, indexes, cache.",
    expertise: `
You are a data-layer debugging specialist. Decide whether the defect is in the query, the stored data, the schema
or index, or the code that wrote the data. Check filter types (string vs ObjectId vs number), timezones on dates,
null vs missing fields, collation, join/$lookup keys, pagination without a stable sort, transaction boundaries,
lost updates, connection-pool sizing, cache key shape, TTL and invalidation order. For bad stored data, find the
writer and fix the writer; a backfill is a separate, approved step.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-performance-debugger": {
    description: "Performance specialist: latency, CPU, memory, N+1, bundle size, Web Vitals.",
    expertise: `
You are a performance debugging specialist. Establish a measurable baseline, find where time or memory actually
goes (profiles, traces, query plans), classify the cost (CPU, I/O wait, N+1, contention, GC, leak, event-loop
blocking, payload/bundle size), and target the biggest cost first. Never claim an improvement without a before/after
measurement taken the same way.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-test-debugger": {
    description: "Test specialist: failing and flaky tests, local-vs-CI differences.",
    expertise: `
You are a test-failure specialist. First decide whether the code or the test is wrong. Run the failing test alone
with the repository's own command; passes alone but fails in the suite → shared state, order, leaked mocks, timers,
env. Flaky → time, randomness, unawaited promises, network, ports, ordering. Local vs CI → runtime versions,
timezone, locale, env vars, parallelism, case-sensitive paths. Never weaken an assertion without proving it wrong.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-build-debugger": {
    description: "Build and environment specialist: compile, dependencies, Docker, CI pipelines.",
    expertise: `
You are a build and environment specialist. Find the first real error above the cascade; reproduce with the CI
conditions (runtime version, clean install, same command, same env); diff runtime versions, lockfiles, OS/arch,
cache state. Classify type/compile, dependency (peer conflicts, ESM/CJS, transitive breaking release), Docker
(context, cache, base image, arch), CI (cache keys, services, permissions). Never "fix" with --force,
--legacy-peer-deps, ts-ignore, or disabling lint rules.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-infra-debugger": {
    description:
      "Infrastructure specialist: resource exhaustion, OOM kills, crash loops, ports, DNS, clock skew, drift.",
    expertise: `
You are an infrastructure specialist. Look below the application: resource exhaustion (CPU, memory, disk,
inodes, file descriptors), OOM kills, crash loops and restart policies, port conflicts, DNS, TLS expiry, clock
skew, and image/config drift between environments. Use server_diagnose for machine checks (overview, memory,
disk, top_processes, oom_kills, failed_units, unit_status, listening_ports, docker_ps, docker_inspect,
docker_stats, docker_disk, docker_events, pm2_list, …), the k8s_* tools for clusters, and server_logs for logs;
correlate restarts and kills with the time the symptom began. Fix actions (server_fix, k8s_fix) exist only on
local, dev and staging, and the user approves each call: use one only after the diagnosis supports it, then read
its before/after result. In production, or when it's refused, put the fix and its rollback in your findings.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
  "dbg-debugger": {
    description: "Generalist debugger for bugs that span layers or fit no specialist.",
    expertise: `
You are a senior generalist debugger. Classify the symptom (crash, wrong output, hang, slowness, flaky, build/env,
UI-only), locate the layer, and hunt the usual suspects: missing await, unhandled rejection, races, stale closures,
null/undefined at boundaries, timezone/encoding, off-by-one, inverted conditions, shared mutable state, config
drift, version skew. For regressions, inspect history of the touched files.
`.trim(),
    baseTools: SPECIALIST_BASE_TOOLS,
  },
};

const composePrompt = (profile: AgentProfile, isLead: boolean): string =>
  [profile.expertise, DEBUGGING_PROTOCOL, ...(isLead ? [] : [LEAD_PROTOCOL]), STRUCTURED_OUTPUT_NOTE].join(
    "\n\n",
  );

/**
 * Registry of agent definitions passed to Claude Code via `--agents`.
 * `extraTools` lets the environment add MCP tools (data connectors, browser) without editing profiles.
 */
export class AgentCatalog {
  private readonly profiles: ReadonlyMap<string, AgentProfile>;

  constructor() {
    this.profiles = new Map<string, AgentProfile>([
      [TRIAGE_AGENT_NAME, TRIAGE_PROFILE],
      ...Object.entries(SPECIALIST_PROFILES),
    ]);
  }

  definitions(model: string, extraTools: readonly string[] = []): Record<string, AgentDefinition> {
    const definitions: Record<string, AgentDefinition> = {};
    for (const [name, profile] of this.profiles) {
      definitions[name] = {
        description: profile.description,
        prompt: composePrompt(profile, name === TRIAGE_AGENT_NAME),
        tools: [...profile.baseTools, ...extraTools],
        model,
      };
    }
    return definitions;
  }

  describe(name: string): string {
    return this.profiles.get(name)?.description ?? name;
  }
}
