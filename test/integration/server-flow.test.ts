import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { SPECIALIST_NAMES, type SpecialistName, TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import {
  FakeClaudeLauncher,
  type FakeSession,
  type PromptDecision,
  init,
  result,
  toolResult,
  toolUse,
} from "../support/fake-claude.js";
import { sampleFindings, sampleRca, sampleTriagePlan } from "../support/samples.js";

const TOKEN = "test-boot-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const FIXTURE = resolve(import.meta.dirname, "../fixtures/sample-shop");

const project: ProjectDto = {
  id: "sample-shop",
  name: "Sample Shop",
  repos: [
    {
      id: "shop-web",
      name: "Shop Web",
      role: "frontend",
      stack: "react",
      localPath: join(FIXTURE, "shop-web"),
      primary: true,
    },
    {
      id: "shop-api",
      name: "Shop API",
      role: "backend",
      stack: "node",
      localPath: join(FIXTURE, "shop-api"),
      primary: false,
    },
  ],
  environments: [
    {
      kind: "local",
      access: "readWrite",
      deployments: [{ repoId: "shop-web", url: "http://localhost:5173" }],
    },
  ],
};

const specialistOf = (agent: string | null): SpecialistName =>
  SPECIALIST_NAMES.find((name) => name === agent) ?? "dbg-debugger";

/** Triage asks to run a reproduction (needs approval), then everything completes with valid structured output. */
const decisions: PromptDecision[] = [];
async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
  yield init(session);
  if (session.agent === TRIAGE_AGENT_NAME && session.resume === null) {
    yield toolUse("toolu_repro", "Bash", { command: "node repro.js" });
    const decision = await session.ask("Bash", { command: "node repro.js" });
    decisions.push(decision);
    yield toolResult(
      "toolu_repro",
      decision.behavior === "allow" ? "NaN" : (decision.message ?? "denied"),
      decision.behavior === "deny",
    );
    yield result(session, sampleTriagePlan());
    return;
  }
  if (session.agent === TRIAGE_AGENT_NAME) {
    yield result(session, sampleRca());
    return;
  }
  const repoId = session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
  yield result(session, sampleFindings(repoId, specialistOf(session.agent)));
}

let container: ServerContainer | null = null;

const start = async (): Promise<{ server: ServerContainer; launcher: FakeClaudeLauncher }> => {
  decisions.length = 0;
  const launcher = new FakeClaudeLauncher(behaviour);
  const server = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-home-")),
      DEBUG_AGENT_LOG_LEVEL: "error",
      DEBUG_AGENT_APPROVAL_TIMEOUT_MS: "5000",
      PATH: process.env["PATH"],
    },
    logSink: { write: () => undefined },
    launcher,
    databasePath: ":memory:",
    bootToken: TOKEN,
  });
  launcher.attach(async (token, toolName, input) => {
    const response = await server.http.inject({
      method: "POST",
      url: "/internal/permission",
      headers: { "x-dbg-session": token },
      payload: { toolName, input, toolUseId: null },
    });
    return response.json<PromptDecision>();
  });
  container = server;
  const saved = await server.http.inject({
    method: "PUT",
    url: "/api/projects/sample-shop",
    headers: AUTH,
    payload: project,
  });
  expect(saved.statusCode).toBe(204);
  return { server, launcher };
};

const startRun = async (server: ServerContainer): Promise<RunSummary> => {
  const response = await server.http.inject({
    method: "POST",
    url: "/api/runs",
    headers: AUTH,
    payload: { projectId: "sample-shop", environment: "local", problem: "Cart crashes on null.toFixed" },
  });
  expect(response.statusCode).toBe(201);
  return response.json<RunSummary>();
};

const waitForPendingApproval = async (server: ServerContainer): Promise<ApprovalDto> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await server.http.inject({
      method: "GET",
      url: "/api/approvals?status=pending",
      headers: AUTH,
    });
    const [first] = response.json<ApprovalDto[]>();
    if (first) return first;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("No approval appeared");
};

const runDetail = async (server: ServerContainer, id: string): Promise<RunDetail> =>
  (await server.http.inject({ method: "GET", url: `/api/runs/${id}`, headers: AUTH })).json<RunDetail>();

afterEach(async () => {
  await container?.runs.stopAll();
  await container?.http.close();
  container = null;
});

describe("server flow: start → approval → decision → RCA", () => {
  it("pauses for approval, resumes on Approve, and finishes with an RCA", async () => {
    const { server } = await start();
    const run = await startRun(server);
    expect(run.status).toBe("queued");

    const approval = await waitForPendingApproval(server);
    expect(approval).toMatchObject({
      runId: run.id,
      toolName: "Bash",
      input: { command: "node repro.js" },
      status: "pending",
    });
    expect((await runDetail(server, run.id)).status).toBe("awaitingApproval");

    const decided = await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: AUTH,
      payload: { approve: true, note: "safe" },
    });
    expect(decided.json<ApprovalDto>()).toMatchObject({ status: "approved", decidedVia: "dashboard" });

    await server.runs.settled(run.id);
    expect(decisions).toEqual([{ behavior: "allow", updatedInput: { command: "node repro.js" } }]);
    const detail = await runDetail(server, run.id);
    expect(detail.status).toBe("succeeded");
    expect(detail.rca?.title).toBe(sampleRca().title);
    expect(detail.investigations.map((i) => i.status)).toEqual(["completed", "completed"]);

    const types = server.facade.eventsSince(run.id, 0).map((stored) => stored.event.type);
    expect(types).toEqual(expect.arrayContaining(["approvalRequested", "approvalResolved", "rcaReady"]));
    const statuses = server.facade
      .eventsSince(run.id, 0)
      .flatMap((stored) => (stored.event.type === "status" ? [stored.event.status] : []));
    expect(statuses).toEqual([
      "triage",
      "awaitingApproval",
      "triage",
      "repoInvestigation",
      "rcaSynthesis",
      "succeeded",
    ]);
  });

  it("tells the session the user denied, and the run still completes", async () => {
    const { server } = await start();
    const run = await startRun(server);
    const approval = await waitForPendingApproval(server);
    await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: AUTH,
      payload: { approve: false, note: "not on my machine" },
    });
    await server.runs.settled(run.id);
    expect(decisions[0]).toMatchObject({ behavior: "deny" });
    expect(decisions[0]?.message).toContain("not on my machine");
    expect((await runDetail(server, run.id)).status).toBe("succeeded");
  });

  it("stops a run that is waiting for approval and expires the approval", async () => {
    const { server } = await start();
    const run = await startRun(server);
    const approval = await waitForPendingApproval(server);
    const stopped = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/stop`,
      headers: AUTH,
    });
    expect(stopped.statusCode).toBe(202);
    await server.runs.settled(run.id);
    expect((await runDetail(server, run.id)).status).toBe("stopped");
    const expired = (await server.http.inject({ method: "GET", url: "/api/approvals", headers: AUTH })).json<
      ApprovalDto[]
    >();
    expect(expired.find((a) => a.id === approval.id)).toMatchObject({
      status: "expired",
      decidedVia: "system",
    });
  });
});

describe("server security", () => {
  it("rejects requests without the access token", async () => {
    const { server } = await start();
    expect((await server.http.inject({ method: "GET", url: "/api/runs" })).statusCode).toBe(401);
    expect(
      (
        await server.http.inject({
          method: "GET",
          url: "/api/runs",
          headers: { authorization: "Bearer wrong" },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("rejects cross-site requests even with a valid token", async () => {
    const { server } = await start();
    const response = await server.http.inject({
      method: "GET",
      url: "/api/runs",
      headers: { ...AUTH, origin: "https://evil.example" },
    });
    expect(response.statusCode).toBe(403);
  });

  it("accepts the session cookie set by /api/session", async () => {
    const { server } = await start();
    const session = await server.http.inject({
      method: "POST",
      url: "/api/session",
      payload: { token: TOKEN },
    });
    expect(session.statusCode).toBe(204);
    const cookie = String(session.headers["set-cookie"]);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const response = await server.http.inject({
      method: "GET",
      url: "/api/runs",
      headers: { cookie: cookie.split(";")[0] ?? "" },
    });
    expect(response.statusCode).toBe(200);
  });

  it("denies permission prompts from unknown sessions and refuses browser calls to the internal endpoint", async () => {
    const { server } = await start();
    const unknown = await server.http.inject({
      method: "POST",
      url: "/internal/permission",
      headers: { "x-dbg-session": "forged" },
      payload: { toolName: "Bash", input: { command: "ls" }, toolUseId: null },
    });
    expect(unknown.json()).toMatchObject({ behavior: "deny" });
    const fromBrowser = await server.http.inject({
      method: "POST",
      url: "/internal/permission",
      headers: { "x-dbg-session": "forged", origin: "http://localhost:5173" },
      payload: { toolName: "Bash", input: { command: "ls" }, toolUseId: null },
    });
    expect(fromBrowser.statusCode).toBe(403);
  });

  it("validates request bodies and project paths", async () => {
    const { server } = await start();
    const bad = await server.http.inject({
      method: "POST",
      url: "/api/runs",
      headers: AUTH,
      payload: { projectId: "x" },
    });
    expect(bad.statusCode).toBe(400);
    const missing = await server.http.inject({
      method: "POST",
      url: "/api/runs",
      headers: AUTH,
      payload: { projectId: "ghost", environment: "local", problem: "x" },
    });
    expect(missing.statusCode).toBe(404);
    const relative = await server.http.inject({
      method: "PUT",
      url: "/api/projects/sample-shop",
      headers: AUTH,
      payload: { ...project, repos: [{ ...project.repos[0], localPath: "relative/path" }] },
    });
    expect(relative.statusCode).toBe(400);
  });
});

describe("live events over SSE", () => {
  it("replays stored events and streams them with sequence ids", async () => {
    const { server } = await start();
    const run = await startRun(server);
    const approval = await waitForPendingApproval(server);
    await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: AUTH,
      payload: { approve: true },
    });
    await server.runs.settled(run.id);

    const address = await server.http.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/runs/${run.id}/events?after=0`, {
      headers: AUTH,
      signal: controller.signal,
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
    let text = "";
    while (reader && !text.includes('"type":"rcaReady"')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    controller.abort();
    expect(text).toMatch(/^id: 1\nevent: run-event\ndata: /m);
    expect(text).toContain('"type":"approvalRequested"');
    expect(text).toContain('"type":"rcaReady"');
  });
});
