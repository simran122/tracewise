import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import type { ProjectDto } from "../../src/shared/schemas/project.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import {
  type FakeBehaviour,
  FakeClaudeLauncher,
  type FakeSession,
  type PromptDecision,
  init,
  result,
  toolResult,
  toolUse,
} from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

let AUTH: { readonly cookie: string } = { cookie: "" };
let container: ServerContainer | null = null;

const QUOTE = "export const quote = (line) => ({\n      quantity: line.count,\n});\n";

/** The sample shop's two repos as real git repositories, so the fix's diff comes from git. */
const gitProject = (): ProjectDto => {
  const root = mkdtempSync(join(tmpdir(), "fix-flow-"));
  const repos = sampleShopProject.repos.map((repo) => {
    const dir = join(root, repo.id);
    mkdirSync(join(dir, "src/api"), { recursive: true });
    writeFileSync(join(dir, "src/api/quote.js"), QUOTE);
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    return { ...repo, localPath: dir };
  });
  return { ...sampleShopProject, repos };
};

const start = async (
  project: ProjectDto,
  behaviour: FakeBehaviour = sampleShopBehaviour,
  env: Record<string, string> = {},
): Promise<ServerContainer> => {
  const launcher = new FakeClaudeLauncher(behaviour);
  const server = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-home-")),
      DEBUG_AGENT_LOG_LEVEL: "error",
      DEBUG_AGENT_APPROVAL_TIMEOUT_MS: "5000",
      PATH: process.env["PATH"],
      ...env,
    },
    logSink: { write: () => undefined },
    launcher,
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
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
  AUTH = await setUpAccount(server.http);
  const saved = await server.http.inject({
    method: "PUT",
    url: "/api/projects/sample-shop",
    headers: AUTH,
    payload: project,
  });
  expect(saved.statusCode).toBe(204);
  return server;
};

const pending = async (server: ServerContainer): Promise<ApprovalDto> => {
  for (let attempt = 0; attempt < 300; attempt++) {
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

const approve = async (server: ServerContainer, approval: ApprovalDto): Promise<void> => {
  const response = await server.http.inject({
    method: "POST",
    url: `/api/approvals/${approval.id}/decision`,
    headers: AUTH,
    payload: { approve: true },
  });
  expect(response.statusCode).toBe(200);
};

const finishedRun = async (server: ServerContainer, mode: "manual" | "auto"): Promise<RunSummary> => {
  const response = await server.http.inject({
    method: "POST",
    url: "/api/runs",
    headers: AUTH,
    payload: {
      projectId: "sample-shop",
      environment: "local",
      problem: "Cart total is null",
      sandbox: false,
      mode,
    },
  });
  const run = response.json<RunSummary>();
  if (mode === "manual") await approve(server, await pending(server));
  await server.runs.settled(run.id);
  return run;
};

const detail = async (server: ServerContainer, id: string): Promise<RunDetail> =>
  (await server.http.inject({ method: "GET", url: `/api/runs/${id}`, headers: AUTH })).json<RunDetail>();

const fix = (server: ServerContainer, id: string) =>
  server.http.inject({ method: "POST", url: `/api/runs/${id}/fix`, headers: AUTH });

const FIX_PROMPT = "# Fix — apply the RCA's change";

const fixReport = (session: FakeSession, overrides: Record<string, unknown>): Record<string, unknown> =>
  result(session, {
    repoId: "shop-web",
    outcome: "applied",
    summary: "Send qty instead of quantity.",
    checks: [],
    uiVerification: null,
    machineActions: [],
    rollback: ["git checkout -- src/api/quote.js"],
    risks: [],
    preExistingFailures: [],
    remaining: [],
    ...overrides,
  });

/**
 * A repo whose tests hang at HEAD (they wait for a local Redis that isn't there). Like Claude Code, the fake stops a
 * command at its cap only when the session has one (`BASH_MAX_TIMEOUT_MS`, background tasks off); without a cap the
 * command never returns and the fix would wait until it's stopped.
 */
async function* hangingTestsBehaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
  if (!session.prompt.includes(FIX_PROMPT)) {
    yield* sampleShopBehaviour(session);
    return;
  }
  yield init(session);
  yield toolUse("toolu_baseline", "Bash", { command: "npm test -- --testTimeout=10000", timeout: 600_000 });
  const { env } = session.spec;
  if (env["BASH_MAX_TIMEOUT_MS"] === undefined || env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"] !== "1") {
    await session.untilKilled();
    return;
  }
  yield toolResult(
    "toolu_baseline",
    `Command timed out after ${String(Number(env["BASH_MAX_TIMEOUT_MS"]) / 60_000)}m (connect ECONNREFUSED 127.0.0.1:6379)`,
    true,
  );
  yield fixReport(session, {
    preExistingFailures: ["npm test: hangs at HEAD waiting for Redis on localhost:6379 (environment)"],
  });
}

/** A fix that keeps working until it's stopped; asked to wrap up, it reports what's done and what's left. */
async function* slowFixBehaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
  if (!session.prompt.includes(FIX_PROMPT) && !session.prompt.includes("reached its time budget")) {
    yield* sampleShopBehaviour(session);
    return;
  }
  yield init(session);
  if (session.prompt.includes(FIX_PROMPT)) {
    yield toolUse("toolu_build", "Bash", { command: "npm run build" });
    await session.untilKilled();
    return;
  }
  yield fixReport(session, { outcome: "partial", remaining: ["Add a test for the qty rename"] });
}

afterEach(async () => {
  await container?.runs.stopAll();
  await container?.http.close();
  container = null;
});

describe("Fix it (code fixes)", () => {
  it("applies the RCA's change after your approval, with git's diff, checks and a message from the Lead", async () => {
    const project = gitProject();
    const server = await start(project);
    const run = await finishedRun(server, "manual");
    expect((await detail(server, run.id)).rca?.fix.status).toBe("proposed");

    expect((await fix(server, run.id)).statusCode).toBe(202);
    const edit = await pending(server);
    const web = project.repos[0]?.localPath ?? "";
    expect(edit).toMatchObject({ toolName: "Edit", source: { phase: "fix", repoId: "shop-web" } });
    expect((await detail(server, run.id)).status).toBe("awaitingApproval");
    await approve(server, edit);
    await server.runs.settled(run.id);

    expect(readFileSync(join(web, "src/api/quote.js"), "utf8")).toContain("qty: line.count");
    const after = await detail(server, run.id);
    expect(after.status).toBe("succeeded");
    expect(after.rca?.fix.status).toBe("applied");
    expect(after.rca?.fix.changes[0]?.diff).toContain("+      qty: line.count,");
    expect(after.rca?.fix.verification).toContain("Fix check (shop-web): passed npm test — 3 passed");
    const webFix = after.investigations.find((inv) => inv.repoId === "shop-web")?.fix;
    expect(webFix).toMatchObject({ outcome: "applied", filesChanged: ["src/api/quote.js"] });
    // Only shop-web had a proposed change.
    expect(after.investigations.find((inv) => inv.repoId === "shop-api")?.fix).toBeNull();

    const events = server.facade.eventsSince(run.id, 0).map((stored) => stored.event);
    const statuses = events.flatMap((e) => (e.type === "status" ? [e.status] : []));
    expect(statuses.slice(-4)).toEqual(["fixing", "awaitingApproval", "fixing", "succeeded"]);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["fixStarted", "fixFinished"]));
    const lead = events.flatMap((e) => (e.type === "agentMessage" ? [e.text] : []));
    expect(lead.at(-1)).toMatch(/^Fix finished: 1 applied\.[\s\S]*shop-web: applied \(1 file; npm test ✓\)/);
  });

  it("in Auto mode, applies it without asking and records the approval as automatic", async () => {
    const server = await start(gitProject());
    const run = await finishedRun(server, "auto");
    expect((await fix(server, run.id)).statusCode).toBe(202);
    await server.runs.settled(run.id);

    expect((await detail(server, run.id)).rca?.fix.status).toBe("applied");
    const approvals = (
      await server.http.inject({ method: "GET", url: "/api/approvals?status=approved", headers: AUTH })
    ).json<ApprovalDto[]>();
    expect(approvals.find((a) => a.runId === run.id && a.toolName === "Edit")).toMatchObject({
      status: "approved",
      decidedVia: "auto",
    });
  });

  it("refuses a run that is still running, and an unknown run", async () => {
    const server = await start(gitProject());
    const run = await finishedRun(server, "auto");
    expect((await fix(server, run.id)).statusCode).toBe(202);
    expect((await fix(server, run.id)).json()).toMatchObject({
      error: expect.stringMatching(/still running/) as unknown,
    });
    await server.runs.settled(run.id);
    expect((await fix(server, "nope")).statusCode).toBe(404);
  });

  it("caps a fix's Bash commands: tests that hang at HEAD are reported as an environment failure, not waited on", async () => {
    const server = await start(gitProject(), hangingTestsBehaviour);
    const run = await finishedRun(server, "auto");
    expect((await fix(server, run.id)).statusCode).toBe(202);
    await server.runs.settled(run.id);

    const after = await detail(server, run.id);
    expect(after.investigations.find((inv) => inv.repoId === "shop-web")?.fix).toMatchObject({
      outcome: "applied",
      preExistingFailures: ["npm test: hangs at HEAD waiting for Redis on localhost:6379 (environment)"],
    });
  });

  it("asks a fix that reaches its soft budget to wrap up, and keeps its report of what's left", async () => {
    const server = await start(gitProject(), slowFixBehaviour, { DEBUG_AGENT_FIX_SOFT_BUDGET_MS: "200" });
    const run = await finishedRun(server, "auto");
    expect((await fix(server, run.id)).statusCode).toBe(202);
    await server.runs.settled(run.id);

    const after = await detail(server, run.id);
    expect(after.investigations.find((inv) => inv.repoId === "shop-web")?.fix).toMatchObject({
      outcome: "partial",
      remaining: ["Add a test for the qty rename"],
    });
    const events = server.facade.eventsSince(run.id, 0).map((stored) => stored.event);
    const lead = events.flatMap((e) => (e.type === "agentMessage" ? [e.text] : []));
    expect(lead.at(-1)).toMatch(/shop-web: partial \(0 files; 1 left to do\)/);
  });
});
