import { mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import {
  type FakeSession,
  FakeClaudeLauncher,
  type PromptDecision,
  init,
  result,
  toolResult,
  toolUse,
} from "../support/fake-claude.js";
import { sampleShopProject } from "../support/sample-shop-run.js";
import { sampleFindings, sampleRcaNarrative, sampleTriagePlan } from "../support/samples.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

/**
 * Run 97dbc07c (P4d, 2026-10-20): Auto mode, sandbox on, a dev health sweep with the user's VPN off. The dev server's
 * SSH answered ECONNREFUSED, the agents took that as the finding, and the RCA blamed "dev host refuses SSH"; Fix it
 * then spent 34 minutes on it. Here the same shape: SSH unreachable (a closed local port), Redis fine.
 */

let container: ServerContainer | null = null;

afterEach(async () => {
  await container?.runs.stopAll();
  await container?.http.close();
  container = null;
});

/** A local port nothing listens on: connecting to it is refused, like a VPN-only host with the VPN off. */
const closedPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  return port;
};

const project: ProjectDto = {
  ...sampleShopProject,
  environments: [{ kind: "dev", access: "readWrite", urls: [] }],
};

const BLOCKED = sampleRcaNarrative({
  title: "Inconclusive: the dev sweep couldn't read the dev server",
  rootCause: {
    kind: "inconclusive",
    location: "unknown",
    mechanism:
      "The dev server's logs and health couldn't be read: its SSH source was unreachable from this Mac.",
    summary:
      "Couldn't conclude: Parallel Dev was unreachable from this Mac (VPN off?), so dev wasn't checked.",
  },
  confidence: "low",
  evidenceGaps: ["Parallel Dev (server) unreachable (ECONNREFUSED); the user continued without it."],
  fix: {
    status: "proposed",
    changes: [
      { repoId: "shop-api", kind: "operational", description: "Turn WireGuard on and run the sweep again" },
      { repoId: "shop-web", kind: "code", description: "Reconnect Redis forever with capped backoff" },
    ],
    verification: [],
  },
});

describe("an unreachable source is a precondition, not a finding (run 97dbc07c)", () => {
  it("pauses before triage, goes on without it, writes an inconclusive RCA and keeps Fix it off", async () => {
    const sshAnswers: string[] = [];
    const decisions: PromptDecision[] = [];
    const synthesisPrompts: string[] = [];

    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      if (session.agent === TRIAGE_AGENT_NAME && session.resume === null) {
        // Triage reads the dev server, as in the real run.
        yield toolUse("toolu_ssh", "mcp__dbg-data__server_log_targets", { source: "parallel-dev" });
        const answer = await session.callData("server_log_targets", { source: "parallel-dev" });
        sshAnswers.push(answer.text);
        yield toolResult("toolu_ssh", answer.text, answer.isError);
        // The real run's other slip: a command leaving the sandbox in Auto, approved without asking.
        const command = { command: "npm test", dangerouslyDisableSandbox: true };
        yield toolUse("toolu_bash", "Bash", command);
        const decision = await session.ask("Bash", command);
        decisions.push(decision);
        yield toolResult("toolu_bash", decision.message ?? "ok", decision.behavior === "deny");
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (session.agent === TRIAGE_AGENT_NAME) {
        synthesisPrompts.push(session.prompt);
        // The scripted Lead follows the rule only when the app told it the source was down.
        const told = session.prompt.includes("'Parallel Dev': unreachable (ECONNREFUSED)");
        yield result(session, told ? BLOCKED : sampleRcaNarrative());
        return;
      }
      const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
      yield result(session, {
        ...sampleFindings(repoId, "dbg-debugger"),
        specialist: session.agent ?? "dbg-debugger",
        rootCauseCandidate: null,
        confidence: "low",
      });
    }

    const launcher = new FakeClaudeLauncher(behaviour);
    const server = createServerContainer({
      env: {
        DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-home-")),
        DEBUG_AGENT_LOG_LEVEL: "error",
        DEBUG_AGENT_APPROVAL_TIMEOUT_MS: "5000",
        DEBUG_AGENT_CROSS_CHECK: "0",
        PATH: process.env["PATH"],
      },
      logSink: { write: () => undefined },
      launcher,
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets: new MemorySecretStore(),
      // Redis answers (no Redis needed); SSH goes through the real connector to the closed port.
      sourceTesters: [
        { kind: "redis", test: () => Promise.resolve({ ok: true, summary: "Redis 7.2", warnings: [] }) },
      ],
    });
    container = server;
    launcher.attach(
      async (token, toolName, input) =>
        (
          await server.http.inject({
            method: "POST",
            url: "/internal/permission",
            headers: { "x-dbg-session": token },
            payload: { toolName, input, toolUseId: null },
          })
        ).json<PromptDecision>(),
      undefined,
      async (token, name, args) =>
        (
          await server.http.inject({
            method: "POST",
            url: "/internal/data/call",
            headers: { "x-dbg-session": token },
            payload: { name, arguments: args },
          })
        ).json<{ text: string; isError: boolean }>(),
    );
    const headers = await setUpAccount(server.http);
    expect(
      (
        await server.http.inject({
          method: "PUT",
          url: "/api/projects/sample-shop",
          headers,
          payload: project,
        })
      ).statusCode,
    ).toBe(204);
    const base = "/api/projects/sample-shop/environments/dev/data-sources";
    const dev = await server.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: {
        name: "Parallel Dev",
        networkHint: "Needs WireGuard",
        kind: "server",
        settings: { host: "127.0.0.1", port: await closedPort(), username: "deploy", sshKeyId: null },
      },
    });
    expect(dev.json()).toMatchObject({ id: "parallel-dev", networkHint: "Needs WireGuard" });
    await server.http.inject({
      method: "PUT",
      url: `${base}/parallel-dev/credentials/password`,
      headers,
      payload: { value: "not-a-real-password" },
    });
    await server.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: { name: "Cache", kind: "redis", settings: {} },
    });
    await server.http.inject({
      method: "PUT",
      url: `${base}/cache/credentials/url`,
      headers,
      payload: { value: "redis://127.0.0.1:6379" },
    });

    const run = (
      await server.http.inject({
        method: "POST",
        url: "/api/runs",
        headers,
        payload: {
          projectId: "sample-shop",
          environment: "dev",
          problem: "Generic dev health sweep",
          sandbox: true,
          mode: "auto",
        },
      })
    ).json<RunSummary>();
    const detail = async (): Promise<RunDetail> =>
      (await server.http.inject({ method: "GET", url: `/api/runs/${run.id}`, headers })).json<RunDetail>();

    // 1. Paused before triage, in Auto too: a precondition, not an approval.
    for (let i = 0; i < 300 && (await detail()).status !== "awaitingSourceCheck"; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect((await detail()).status).toBe("awaitingSourceCheck");
    expect(launcher.launched).toHaveLength(0);
    const events = () => server.facade.eventsSince(run.id, 0).map((stored) => stored.event);
    const asked = events().find((event) => event.type === "sourceCheckRequested");
    expect(asked).toMatchObject({
      sources: [
        {
          sourceId: "parallel-dev",
          state: "unreachable",
          code: "ECONNREFUSED",
          networkHint: "Needs WireGuard",
        },
      ],
    });
    expect(asked?.type === "sourceCheckRequested" ? asked.autoContinueAt : null).not.toBeNull();

    // 2. Continue without it.
    const answered = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/sources`,
      headers,
      payload: { action: "continue" },
    });
    expect(answered.statusCode).toBe(204);

    // 3. The unsandboxed command waits for you even in Auto; you say no.
    let approval: ApprovalDto | undefined;
    for (let i = 0; i < 300 && !approval; i++) {
      [approval] = (
        await server.http.inject({ method: "GET", url: "/api/approvals?status=pending", headers })
      ).json<ApprovalDto[]>();
      if (!approval) await new Promise((r) => setTimeout(r, 10));
    }
    expect(approval).toMatchObject({
      toolName: "Bash",
      reason: "Run this command outside the sandbox you chose for this run.",
    });
    await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval?.id ?? ""}/decision`,
      headers,
      payload: { approve: false },
    });
    await server.runs.settled(run.id);
    expect(decisions.map((d) => d.behavior)).toEqual(["deny"]);

    // 4. The data tool said "unreachable, tell the user", not "connection refused at <host>".
    expect(sshAnswers).toEqual([
      "SOURCE_UNREACHABLE (ECONNREFUSED): Couldn't reach Parallel Dev. This is often the user's own network (VPN or " +
        "tunnel off), not the remote. Don't diagnose the remote from this; record it as an evidence gap and tell " +
        "the user. The user's note on this source: Needs WireGuard",
    ]);

    // 5. The brief and the synthesis knew; the RCA is inconclusive, not "dev host refuses SSH".
    const finished = await detail();
    expect(finished.status).toBe("succeeded");
    const facts = finished.brief?.facts.map((fact) => fact.statement) ?? [];
    expect(facts).toEqual(
      expect.arrayContaining([
        "Server (SSH logs) 'Parallel Dev': unreachable (ECONNREFUSED) at run start; the user continued without it (Needs WireGuard).",
        "Redis 'Cache': reachable at run start.",
      ]),
    );
    // Seen again during the run, the same failure stays one fact (run 97dbc07c stored it three times).
    expect(facts.filter((fact) => fact.includes("ECONNREFUSED"))).toHaveLength(1);
    expect(synthesisPrompts[0]).toContain('set "rootCause.kind" to "inconclusive"');
    expect(finished.rca?.rootCause.kind).toBe("inconclusive");
    expect(finished.rca?.title).toMatch(/^Inconclusive:/);
    expect(finished.rca?.evidenceGaps.join(" ")).toContain("Parallel Dev");

    // 6. Fix it is off, with the reason, even though the RCA lists a code change.
    const preview = await server.http.inject({ method: "GET", url: `/api/runs/${run.id}/fix`, headers });
    expect(preview.statusCode).toBe(400);
    expect(preview.json()).toMatchObject({ error: "The RCA is inconclusive: find the root cause first." });
    const fix = await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/fix`, headers });
    expect(fix.statusCode).toBe(400);
    expect(launcher.launched.some((spec) => spec.stdin.includes("# Fix — apply"))).toBe(false);
  });
});
