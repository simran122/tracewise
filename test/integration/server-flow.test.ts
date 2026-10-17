import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher, type PromptDecision } from "../support/fake-claude.js";
import {
  sampleShopBehaviour as behaviour,
  decisions,
  sampleShopProject as project,
} from "../support/sample-shop-run.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { sampleRca } from "../support/samples.js";
import type { MemoryPage } from "../../src/shared/schemas/memory.js";

/** Signed-in headers for the current test's server (set by `start`). */
let AUTH: { readonly cookie: string } = { cookie: "" };
let container: ServerContainer | null = null;

const start = async (
  webRoot?: string,
): Promise<{ server: ServerContainer; launcher: FakeClaudeLauncher }> => {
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
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
    ...(webRoot ? { webRoot } : {}),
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
  return { server, launcher };
};

const startRun = async (
  server: ServerContainer,
  extra: Record<string, unknown> = { sandbox: false },
): Promise<RunSummary> => {
  const response = await server.http.inject({
    method: "POST",
    url: "/api/runs",
    headers: AUTH,
    payload: {
      projectId: "sample-shop",
      environment: "local",
      problem: "Cart crashes on null.toFixed",
      ...extra,
    },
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
    // Execution starts right after the run is registered, so the reply may already show triage.
    expect(["queued", "triage"]).toContain(run.status);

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
    const markdown = await server.http.inject({
      method: "GET",
      url: `/api/runs/${run.id}/rca.md`,
      headers: AUTH,
    });
    expect(markdown.headers["content-type"]).toContain("text/markdown");
    expect(markdown.body.startsWith(`# ${sampleRca().title}`)).toBe(true);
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

  it("remembers each RCA and gives the next run's triage the similar past fix", async () => {
    const { server, launcher } = await start();
    const finish = async (): Promise<RunSummary> => {
      const run = await startRun(server);
      const approval = await waitForPendingApproval(server);
      await server.http.inject({
        method: "POST",
        url: `/api/approvals/${approval.id}/decision`,
        headers: AUTH,
        payload: { approve: true },
      });
      await server.runs.settled(run.id);
      return run;
    };
    const first = await finish();
    const found = await server.http.inject({
      method: "GET",
      url: "/api/memory?projectId=sample-shop&q=quote%20quantity&sort=relevance",
      headers: AUTH,
    });
    expect(found.json<MemoryPage>()).toMatchObject({ total: 1, page: 1, pageSize: 20 });
    expect(found.json<MemoryPage>().items).toEqual([
      expect.objectContaining({
        runId: first.id,
        title: sampleRca().title,
        rootCause: sampleRca().rootCause,
        fixes: ["shop-web: Rename to qty"],
      }),
    ]);
    const otherProject = await server.http.inject({
      method: "GET",
      url: "/api/memory?projectId=another&q=quote",
      headers: AUTH,
    });
    expect(otherProject.json<MemoryPage>()).toMatchObject({ total: 0, items: [] });
    const badSize = await server.http.inject({ method: "GET", url: "/api/memory?pageSize=7", headers: AUTH });
    expect(badSize.statusCode).toBe(400);

    const before = launcher.launched.length;
    await finish();
    const triage = launcher.launched
      .slice(before)
      .find((spec) => spec.args.includes(TRIAGE_AGENT_NAME) && !spec.args.includes("--resume"));
    expect(triage?.stdin).toContain("<past_rcas>");
    expect(triage?.stdin).toContain(`run ${first.id}`);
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
  it("rejects requests without a valid session", async () => {
    const { server } = await start();
    expect((await server.http.inject({ method: "GET", url: "/api/runs" })).statusCode).toBe(401);
    const forged = await server.http.inject({
      method: "GET",
      url: "/api/runs",
      headers: { cookie: "dbg_session=forged" },
    });
    expect(forged.statusCode).toBe(401);
  });

  it("rejects cross-site requests even when signed in", async () => {
    const { server } = await start();
    const response = await server.http.inject({
      method: "GET",
      url: "/api/runs",
      headers: { ...AUTH, origin: "https://evil.example" },
    });
    expect(response.statusCode).toBe(403);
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
    const writableProduction = await server.http.inject({
      method: "PUT",
      url: "/api/projects/sample-shop",
      headers: AUTH,
      payload: { ...project, environments: [{ kind: "production", access: "readWrite", urls: [] }] },
    });
    expect(writableProduction.statusCode).toBe(400);

    const created = await server.http.inject({
      method: "POST",
      url: "/api/projects",
      headers: AUTH,
      payload: { ...project, id: "billing", name: "Billing" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ id: "billing" });
    const duplicate = await server.http.inject({
      method: "POST",
      url: "/api/projects",
      headers: AUTH,
      payload: { ...project, id: "billing", name: "Billing again" },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(writableProduction.json<{ error: string }>().error).toContain("production is always read-only");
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

const finishRun = async (server: ServerContainer): Promise<RunSummary> => {
  const run = await startRun(server);
  const approval = await waitForPendingApproval(server);
  await server.http.inject({
    method: "POST",
    url: `/api/approvals/${approval.id}/decision`,
    headers: AUTH,
    payload: { approve: true },
  });
  await server.runs.settled(run.id);
  return run;
};

describe("chat with the Lead", () => {
  it("reopens a finished run's Lead session and records both sides of the conversation", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    const response = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers: AUTH,
      payload: { text: "Why is the total null?" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ answer: "The cart total is null because the price API returns null." });

    const leadTurn = launcher.launched.at(-1)?.args ?? [];
    expect(leadTurn).toEqual(expect.arrayContaining(["--agent", TRIAGE_AGENT_NAME, "--resume"]));
    // You can ask the Lead to open a site: your chat turns get Chrome.
    expect(leadTurn).toContain("--chrome");

    const messages = server.facade
      .eventsSince(run.id, 0)
      .flatMap((stored) => (stored.event.type === "agentMessage" ? [stored.event] : []));
    expect(messages.at(-1)).toMatchObject({ from: { role: "user" }, text: "Why is the total null?" });
    // No agents are running: the answer streams as the Lead's own text, not as a structured reply.
    expect(leadTurn).not.toContain("--json-schema");
    const replies = server.facade
      .eventsSince(run.id, 0)
      .flatMap((stored) => (stored.event.type === "agentText" ? [stored.event.text] : []));
    expect(replies.at(-1)).toBe("The cart total is null because the price API returns null.");
    expect((await runDetail(server, run.id)).status).toBe("succeeded");
  });

  it("rejects empty messages and unknown runs", async () => {
    const { server } = await start();
    const empty = await server.http.inject({
      method: "POST",
      url: "/api/runs/ghost/messages",
      headers: AUTH,
      payload: { text: "" },
    });
    expect(empty.statusCode).toBe(400);
    const unknown = await server.http.inject({
      method: "POST",
      url: "/api/runs/ghost/messages",
      headers: AUTH,
      payload: { text: "hi" },
    });
    expect(unknown.statusCode).toBe(404);
  });
});

describe("settings", () => {
  it("returns defaults, saves changes, and uses them for new runs", async () => {
    const { server } = await start();
    const defaults = await server.http.inject({ method: "GET", url: "/api/settings", headers: AUTH });
    expect(defaults.json()).toMatchObject({ defaultModel: "opus" });

    const saved = await server.http.inject({
      method: "PUT",
      url: "/api/settings",
      headers: AUTH,
      payload: { ...defaults.json<Record<string, unknown>>(), defaultModel: "sonnet" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ defaultModel: "sonnet" });

    const run = await startRun(server);
    expect(run.model).toBe("sonnet");
  });

  it("rejects invalid settings", async () => {
    const { server } = await start();
    const response = await server.http.inject({
      method: "PUT",
      url: "/api/settings",
      headers: AUTH,
      payload: { defaultModel: "gpt" },
    });
    expect(response.statusCode).toBe(400);
    const zone = await server.http.inject({
      method: "PUT",
      url: "/api/settings",
      headers: AUTH,
      payload: {
        defaultModel: "opus",
        defaultMode: "approve",
        sandboxByDefault: false,
        timeZone: "Mars/Base",
      },
    });
    expect(zone.statusCode).toBe(400);
  });
});

describe("SSE reconnect", () => {
  it("resumes after the Last-Event-ID the browser sends", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    const total = server.facade.eventsSince(run.id, 0).length;
    const address = await server.http.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/runs/${run.id}/events?after=0`, {
      headers: { ...AUTH, "last-event-id": String(total - 1) },
      signal: controller.signal,
    });
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
    let text = "";
    while (reader && !text.includes(`id: ${total}\n`)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    controller.abort();
    expect(text).not.toMatch(/^id: 1\n/m);
    expect(text).toContain(`id: ${total}\n`);
  });
});

describe("dashboard hosting", () => {
  it("serves the built app, falls back to index.html for app routes, and keeps API 404s as JSON", async () => {
    const webRoot = mkdtempSync(join(tmpdir(), "dbg-web-"));
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>Tracewise</title>");
    writeFileSync(join(webRoot, "app.js"), "export {};");
    const { server } = await start(webRoot);

    const root = await server.http.inject({ method: "GET", url: "/" });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain("<title>Tracewise</title>");
    expect((await server.http.inject({ method: "GET", url: "/app.js" })).headers["content-type"]).toContain(
      "javascript",
    );
    const deepLink = await server.http.inject({ method: "GET", url: "/runs/abc/conversation" });
    expect(deepLink.statusCode).toBe(200);
    expect(deepLink.body).toContain("<title>Tracewise</title>");

    writeFileSync(join(webRoot, "late.js"), "export {};");
    expect((await server.http.inject({ method: "GET", url: "/late.js" })).statusCode).toBe(200);
    expect((await server.http.inject({ method: "GET", url: "/assets/missing.css" })).statusCode).toBe(404);

    const api = await server.http.inject({ method: "GET", url: "/api/nope", headers: AUTH });
    expect(api.statusCode).toBe(404);
    expect(api.json()).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("sandbox question", () => {
  const waitForStatus = async (server: ServerContainer, id: string, status: string): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((await runDetail(server, id)).status === status) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Run never reached ${status}`);
  };

  it("asks before triage, pre-selects your last answer for the project, and runs with the choice", async () => {
    const { server, launcher } = await start();
    const first = await finishRun(server);
    expect((await runDetail(server, first.id)).sandbox).toBe(false);

    const run = await startRun(server, {});
    await waitForStatus(server, run.id, "awaitingSandboxChoice");
    expect(launcher.launched.filter((spec) => spec.args.includes(TRIAGE_AGENT_NAME))).toHaveLength(2);
    const asked = server.facade
      .eventsSince(run.id, 0)
      .find((stored) => stored.event.type === "sandboxChoiceRequested");
    expect(asked?.event).toMatchObject({ preselected: false, recommended: false });

    const chosen = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/sandbox`,
      headers: AUTH,
      payload: { enabled: true },
    });
    expect(chosen.statusCode).toBe(204);
    const approval = await waitForPendingApproval(server);
    await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: AUTH,
      payload: { approve: true },
    });
    await server.runs.settled(run.id);

    const detail = await runDetail(server, run.id);
    expect(detail).toMatchObject({ status: "succeeded", sandbox: true });
    const triageArgs = launcher.launched.at(-1)?.args.join(" ") ?? "";
    expect(triageArgs).toContain('"sandbox":{"enabled":true}');
    const types = server.facade.eventsSince(run.id, 0).map((stored) => stored.event.type);
    expect(types.indexOf("sandboxChosen")).toBeLessThan(types.indexOf("investigationStarted"));
  });

  it("refuses an answer when the run isn't asking, and stops cleanly while waiting", async () => {
    const { server } = await start();
    const answered = await startRun(server);
    const early = await server.http.inject({
      method: "POST",
      url: `/api/runs/${answered.id}/sandbox`,
      headers: AUTH,
      payload: { enabled: true },
    });
    expect(early.statusCode).toBe(400);
    await server.runs.stopAll();

    const run = await startRun(server, {});
    await waitForStatus(server, run.id, "awaitingSandboxChoice");
    const stopped = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/stop`,
      headers: AUTH,
    });
    expect(stopped.statusCode).toBe(202);
    await waitForStatus(server, run.id, "stopped");
  });
});

describe("app-wide change stream", () => {
  it("pushes approval and status changes, so the dashboard needs no polling", async () => {
    const { server } = await start();
    const address = await server.http.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/events`, { headers: AUTH, signal: controller.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
    let text = "";
    const run = await startRun(server);
    while (reader && !text.includes('"type":"approvalRequested"')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    controller.abort();
    expect(text).toMatch(/^event: ready\ndata: \{\}/m);
    expect(text).toContain(`"runId":"${run.id}","type":"status"`);
    expect(text).toContain('"type":"approvalRequested"');
    // Only "what changed" goes over this stream, never event contents (inputs, text, results).
    expect(text).not.toContain("node repro.js");
    expect((await server.http.inject({ method: "GET", url: "/api/events" })).statusCode).toBe(401);
  });
});

describe("Claude sign-in (PLAN §10b)", () => {
  it("shows the sign-in and refuses new runs with the reason while Claude Code is signed out", async () => {
    const { server, launcher } = await start();
    const status = await server.http.inject({ method: "GET", url: "/api/claude", headers: AUTH });
    expect(status.json()).toMatchObject({ state: "connected", email: "you@example.com", plan: "max" });

    launcher.authStatus = { loggedIn: false, authMethod: "none" };
    const refused = await server.http.inject({
      method: "POST",
      url: "/api/runs",
      headers: AUTH,
      payload: { projectId: "sample-shop", environment: "local", problem: "Cart crashes", sandbox: false },
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({
      code: "CLAUDE_UNAVAILABLE",
      error: "Claude Code is signed out. Run claude in a terminal, then /login.",
    });
    expect(launcher.launched).toHaveLength(0);
    const after = await server.http.inject({ method: "GET", url: "/api/claude", headers: AUTH });
    expect(after.json()).toMatchObject({ state: "signedOut" });

    launcher.authStatus = { loggedIn: true, authMethod: "claude.ai" };
    const recheck = await server.http.inject({ method: "POST", url: "/api/claude/check", headers: AUTH });
    expect(recheck.json()).toMatchObject({ state: "connected" });
    await startRun(server);
  });
});

describe("run titles (P4d)", () => {
  it("titles a long report with a short Haiku task, without tools, on the subscription", async () => {
    const { server, launcher } = await start();
    const run = await startRun(server, {
      sandbox: false,
      problem:
        "The cart page crashes when a product has no price: Cannot read properties of null (reading 'toFixed')",
    });
    await expect
      .poll(async () => {
        const response = await server.http.inject({ method: "GET", url: "/api/runs", headers: AUTH });
        return response.json<RunSummary[]>().find((summary) => summary.id === run.id)?.title;
      })
      .toBe("Cart total crashes on a null price");

    const [task] = launcher.quickTasks;
    expect(task?.args).toEqual(
      expect.arrayContaining(["--restricted", "--disable-slash-commands", "--strict-mcp-config"]),
    );
    expect(task?.args[task.args.indexOf("--model") + 1]).toBe("haiku");
    expect(task?.args[task.args.indexOf("--tools") + 1]).toBe("");
    expect(task?.stdin).toContain("crashes when a product has no price");
    expect(launcher.quickTasks).toHaveLength(1);
  });
});
