import { mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import {
  type FakeSession,
  FakeClaudeLauncher,
  init,
  result,
  toolResult,
  toolUse,
} from "../support/fake-claude.js";
import { sampleShopProject } from "../support/sample-shop-run.js";
import { sampleFindings, sampleRcaNarrative, sampleTriagePlan } from "../support/samples.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

/**
 * Run 97dbc07c (P4d): specialists repeated triage's checks, and the chat after the run re-swept what the chat during
 * it had settled. Here: triage reads a dev server that's down; the shop-api agent repeats that exact read and gets
 * the earlier result; you ask the Lead mid-run; the chat after the run starts from the ledger and that conclusion.
 */

let container: ServerContainer | null = null;

afterEach(async () => {
  await container?.runs.stopAll();
  await container?.http.close();
  container = null;
});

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

const CHECK = { source: "parallel-dev" };
const CONCLUSION = "TikTok 40100 bursts are the worst error; the limiter allows 6 req/s.";

describe("the evidence ledger across agents (run 97dbc07c)", () => {
  it("serves a repeated check from the ledger, and carries checks and chat conclusions to the Lead", async () => {
    const seen = {
      triageList: "",
      triageFirst: "",
      apiRepeat: "",
      apiPrompt: "",
      midRunLeadPrompt: "",
      chatDone: false,
    };

    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      const lead = session.agent === TRIAGE_AGENT_NAME;
      if (lead && session.prompt.includes("# Message from the user")) {
        if (session.spec.args.includes("--json-schema")) {
          // Mid-run: the Lead answers you in its schema, with a one-line conclusion for the record.
          seen.midRunLeadPrompt = session.prompt;
          yield result(session, {
            answer: "Worst: TikTok 40100.",
            forward: [],
            openQuestion: null,
            conclusion: CONCLUSION,
          });
          return;
        }
        // After the run: the compact chat Lead answers in plain text.
        yield {
          type: "assistant",
          session_id: session.sessionId,
          message: { content: [{ type: "text", text: "ok" }] },
        };
        yield { ...result(session, undefined), result: "ok" };
        return;
      }
      if (lead && session.resume === null) {
        const list = await session.callData("data_sources_list", {});
        seen.triageList = list.text;
        yield toolUse("toolu_t1", "mcp__dbg-data__server_log_targets", CHECK);
        const first = await session.callData("server_log_targets", CHECK);
        seen.triageFirst = first.text;
        yield toolResult("toolu_t1", first.text, first.isError);
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (lead) {
        yield result(session, sampleRcaNarrative());
        return;
      }
      const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
      if (repoId === "shop-api") {
        seen.apiPrompt = session.prompt;
        // The exact check triage already made.
        const again = await session.callData("server_log_targets", { source: "parallel-dev" });
        seen.apiRepeat = again.text;
        // Keep the run live until you've asked the Lead something.
        for (let i = 0; i < 500 && !seen.chatDone; i++) await new Promise((r) => setTimeout(r, 10));
      }
      yield result(session, {
        ...sampleFindings(repoId, "dbg-debugger"),
        specialist: session.agent ?? "dbg-debugger",
      });
    }

    const launcher = new FakeClaudeLauncher(behaviour);
    const server = createServerContainer({
      env: {
        DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-ledger-")),
        DEBUG_AGENT_LOG_LEVEL: "error",
        DEBUG_AGENT_CROSS_CHECK: "0",
        PATH: process.env["PATH"],
      },
      logSink: { write: () => undefined },
      launcher,
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets: new MemorySecretStore(),
      // The pre-flight passes (no pause); the data tool still goes to the closed port and is refused.
      sourceTesters: [
        { kind: "redis", test: () => Promise.resolve({ ok: true, summary: "Redis 7.2", warnings: [] }) },
        { kind: "server", test: () => Promise.resolve({ ok: true, summary: "ok", warnings: [] }) },
      ],
    });
    container = server;
    const inject = async <T>(url: string, token: string, payload: Record<string, unknown>): Promise<T> =>
      (
        await server.http.inject({ method: "POST", url, headers: { "x-dbg-session": token }, payload })
      ).json<T>();
    launcher.attach(
      (token, toolName, input) => inject("/internal/permission", token, { toolName, input, toolUseId: null }),
      undefined,
      (token, name, args) => inject("/internal/data/call", token, { name, arguments: args }),
    );
    const headers = await setUpAccount(server.http);
    await server.http.inject({ method: "PUT", url: "/api/projects/sample-shop", headers, payload: project });
    const base = "/api/projects/sample-shop/environments/dev/data-sources";
    await server.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: {
        name: "Parallel Dev",
        kind: "server",
        settings: { host: "127.0.0.1", port: await closedPort(), username: "deploy", sshKeyId: null },
      },
    });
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
      payload: { value: "redis://127.0.0.1:6379/1" },
    });

    const run = (
      await server.http.inject({
        method: "POST",
        url: "/api/runs",
        headers,
        payload: {
          projectId: "sample-shop",
          environment: "dev",
          problem: "Dev health sweep",
          sandbox: false,
          mode: "auto",
        },
      })
    ).json<RunSummary>();

    // 1. The second agent's exact repeat gets the first one's result, without a new connection.
    await expect.poll(() => seen.apiRepeat, { timeout: 5000 }).not.toBe("");
    expect(seen.triageFirst).toContain("SOURCE_UNREACHABLE (ECONNREFUSED)");
    expect(seen.apiRepeat).toMatch(
      /^Already tried at \d\d:\d\d UTC \(seq 1\) by the Lead: SOURCE_UNREACHABLE \(ECONNREFUSED\)\. Pass refresh:true/,
    );
    // Redis shows its default database (from the URL) without the URL.
    expect(JSON.parse(seen.triageList)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "cache", db: 1 })]),
    );
    expect(seen.triageList).not.toContain("6379");
    // The brief told it so first ("Already checked"), as a digest: never triage's raw output.
    expect(seen.apiPrompt).toContain("Already checked in this run");
    expect(seen.apiPrompt).toContain("- parallel-dev · server_log_targets · ");
    expect(seen.apiPrompt).not.toContain("This is often the user's own network");
    // The full ledger is the Lead's only.
    expect(seen.apiPrompt).not.toContain("## Evidence ledger");

    // 2. You ask the Lead while agents run: it gets the full ledger and the rule; its conclusion is kept.
    const sent = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers,
      payload: { text: "What's the worst error?" },
    });
    expect(sent.statusCode).toBe(202);
    await expect.poll(() => seen.midRunLeadPrompt, { timeout: 5000 }).not.toBe("");
    expect(seen.midRunLeadPrompt).toContain("## Evidence ledger");
    expect(seen.midRunLeadPrompt).toContain("seq 1 · ");
    expect(seen.midRunLeadPrompt).toContain(
      "the Lead · parallel-dev · server_log_targets → SOURCE_UNREACHABLE (ECONNREFUSED)",
    );
    expect(seen.midRunLeadPrompt).toContain("fetch only what may have changed since, and say why");
    await expect
      .poll(() => server.facade.eventsSince(run.id, 0).some((s) => s.event.type === "leadTurnEnded"))
      .toBe(true);
    seen.chatDone = true;

    const detail = async (): Promise<RunDetail> =>
      (await server.http.inject({ method: "GET", url: `/api/runs/${run.id}`, headers })).json<RunDetail>();
    await expect.poll(async () => (await detail()).status, { timeout: 5000 }).toBe("succeeded");

    // 3. The chat after the run (a new, compact Lead) starts from what was checked and concluded.
    await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers,
      payload: { text: "rca is still old" },
    });
    await expect.poll(() => launcher.interactiveMessages.length, { timeout: 5000 }).toBe(1);
    const opening = launcher.interactiveMessages[0] ?? "";
    expect(opening).toContain("## Concluded in chat during the run");
    expect(opening).toContain(CONCLUSION);
    expect(opening).toContain("- parallel-dev · server_log_targets · ");
    expect(opening).toContain("fetch only what may have changed since, and say why");
  });
});
