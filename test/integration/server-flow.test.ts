import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher, type PromptDecision, tokenFrom } from "../support/fake-claude.js";
import {
  sampleShopBehaviour as behaviour,
  decisions,
  sampleShopProject as project,
} from "../support/sample-shop-run.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { sampleRca, sampleRcaNarrative } from "../support/samples.js";
import type { MemoryPage } from "../../src/shared/schemas/memory.js";
import type { StoredRunEvent } from "../../src/shared/schemas/events.js";

/** Signed-in headers for the current test's server (set by `start`). */
let AUTH: { readonly cookie: string } = { cookie: "" };
let container: ServerContainer | null = null;

const start = async (
  webRoot?: string,
  env: Readonly<Record<string, string>> = {},
): Promise<{ server: ServerContainer; launcher: FakeClaudeLauncher }> => {
  decisions.length = 0;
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
  const types = (server: ServerContainer, runId: string): StoredRunEvent[] =>
    server.facade.eventsSince(runId, 0);
  /** Sends a message (taken at once, 202) and waits until the Lead's answer to it has ended. */
  const sendAndWait = async (server: ServerContainer, runId: string, text: string): Promise<void> => {
    const ended = (): number => types(server, runId).filter((s) => s.event.type === "leadTurnEnded").length;
    const before = ended();
    const sent = await server.http.inject({
      method: "POST",
      url: `/api/runs/${runId}/messages`,
      headers: AUTH,
      payload: { text },
    });
    expect(sent.statusCode).toBe(202);
    await expect.poll(ended).toBe(before + 1);
  };

  it("shows your message, then the Lead's turn, and ends the turn when it has answered", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    await sendAndWait(server, run.id, "Why is the total null?");
    const events = types(server, run.id).map((stored) => stored.event);
    const yours = events.findIndex((e) => e.type === "agentMessage" && e.from.role === "user");
    const started = events.findIndex((e) => e.type === "leadTurnStarted");
    const ended = events.findIndex((e) => e.type === "leadTurnEnded");
    expect(yours).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(yours);
    expect(ended).toBeGreaterThan(started);
    expect(events[ended]).toMatchObject({ type: "leadTurnEnded", reason: "answered" });
  });

  it("stops an answer you no longer want", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers: AUTH,
      payload: { text: "Take your time and re-check everything." },
    });
    await expect.poll(() => types(server, run.id).some((s) => s.event.type === "leadTurnStarted")).toBe(true);
    const stop = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages/stop`,
      headers: AUTH,
    });
    expect(stop.statusCode).toBe(204);
    await expect.poll(() => types(server, run.id).some((s) => s.event.type === "leadTurnEnded")).toBe(true);
    const events = types(server, run.id).map((stored) => stored.event);
    expect(events.at(-1)).toMatchObject({ type: "leadTurnEnded", reason: "stopped" });
    const leadLines = events.flatMap((e) =>
      e.type === "agentMessage" && e.from.role === "lead" ? [e.text] : [],
    );
    expect(leadLines).toContain("You stopped the answer.");
  });

  it("takes your message at once (202) and streams the answer over the run's events", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    const before = Date.now();
    const sent = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers: AUTH,
      payload: { text: "Take your time and re-check everything." },
    });
    expect(sent.statusCode).toBe(202);
    expect(Date.now() - before).toBeLessThan(1000);
    // The Lead is still thinking: its answer comes later, as events.
    expect(types(server, run.id).some((s) => s.event.type === "leadTurnEnded")).toBe(false);
    await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/messages/stop`, headers: AUTH });
  });

  it("answers two quick messages in order, one turn at a time", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    for (const text of ["first question", "second question"]) {
      const sent = await server.http.inject({
        method: "POST",
        url: `/api/runs/${run.id}/messages`,
        headers: AUTH,
        payload: { text },
      });
      expect(sent.statusCode).toBe(202);
    }
    await expect
      .poll(() => types(server, run.id).filter((s) => s.event.type === "leadTurnEnded").length)
      .toBe(2);
    const flow = types(server, run.id)
      .map((s) => s.event)
      .filter((e) => e.type === "leadTurnStarted" || e.type === "leadTurnEnded")
      .map((e) => e.type);
    expect(flow).toEqual(["leadTurnStarted", "leadTurnEnded", "leadTurnStarted", "leadTurnEnded"]);
  });

  it("stopping when the Lead isn't answering changes nothing", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    const before = types(server, run.id).length;
    const stop = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages/stop`,
      headers: AUTH,
    });
    expect(stop.statusCode).toBe(204);
    expect(types(server, run.id)).toHaveLength(before);
  });

  it("answers your chat at the chat effort (Low by default), not at the run's effort", async () => {
    const { server, launcher } = await start();
    const defaults = await server.http.inject({ method: "GET", url: "/api/settings", headers: AUTH });
    expect(defaults.json()).toMatchObject({ chatEffort: "low" });
    await server.http.inject({
      method: "PUT",
      url: "/api/settings",
      headers: AUTH,
      payload: { ...defaults.json<Record<string, unknown>>(), effort: "high" },
    });
    const run = await finishRun(server);
    const effortOf = (args: readonly string[] = []): string | undefined => args[args.indexOf("--effort") + 1];
    // The run's own sessions think at the run's effort…
    expect(effortOf(launcher.launched[0]?.args)).toBe("high");

    await sendAndWait(server, run.id, "hi");
    // …your chat with the Lead at the chat effort: the Lead already has the run's context.
    expect(effortOf(launcher.interactive.at(-1)?.args)).toBe("low");
  });

  it("talks to a finished run's Lead and records both sides of the conversation", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await sendAndWait(server, run.id, "Why is the total null?");

    const leadTurn = launcher.interactive.at(-1)?.args ?? [];
    expect(leadTurn).toEqual(expect.arrayContaining(["--agent", TRIAGE_AGENT_NAME]));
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
    expect(triageArgs).toContain('"sandbox":{"enabled":true,"network":{"allowLocalBinding":true}}');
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

/** One live stream read like the dashboard does: frames arrive as they're written. */
class LiveStreamReader {
  private text = "";
  private constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly controller: AbortController,
    readonly streamId: string,
  ) {}

  static async open(address: string): Promise<LiveStreamReader> {
    const controller = new AbortController();
    const response = await fetch(`${address}/api/stream`, { headers: AUTH, signal: controller.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = response.body;
    if (!body) throw new Error("No stream body");
    const live = new LiveStreamReader(body.getReader(), controller, "");
    await live.until((text) => text.includes("event: ready"));
    const ready = /^event: ready\ndata: (.+)$/m.exec(live.text)?.[1] ?? "{}";
    return new LiveStreamReader(
      live.reader,
      controller,
      z.object({ streamId: z.string() }).parse(JSON.parse(ready)).streamId,
    );
  }

  async until(done: (text: string) => boolean): Promise<string> {
    while (!done(this.text)) {
      const chunk = await this.reader.read();
      if (chunk.done) break;
      this.text += new TextDecoder().decode(chunk.value);
    }
    return this.text;
  }

  /** The run events received so far, in order. */
  runEvents(): { readonly runId: string; readonly seq: number; readonly type: string }[] {
    return [...this.text.matchAll(/^event: run-event\ndata: (.+)$/gm)].map((match) => {
      const frame = z
        .object({ seq: z.number(), event: z.object({ runId: z.string(), type: z.string() }) })
        .parse(JSON.parse(match[1] ?? "{}"));
      return { runId: frame.event.runId, seq: frame.seq, type: frame.event.type };
    });
  }

  close(): void {
    this.controller.abort();
  }
}

describe("live stream (one per browser)", () => {
  const watch = async (
    server: ServerContainer,
    streamId: string,
    runId: string,
    after: number,
  ): Promise<number> =>
    (
      await server.http.inject({
        method: "PUT",
        url: `/api/stream/${streamId}/runs/${runId}`,
        headers: AUTH,
        payload: { after },
      })
    ).statusCode;

  it("carries app changes and several runs on one connection; runs are added, resumed and removed live", async () => {
    const { server } = await start();
    const first = await finishRun(server);
    const total = server.facade.eventsSince(first.id, 0).length;
    const address = await server.http.listen({ host: "127.0.0.1", port: 0 });
    const live = await LiveStreamReader.open(address);

    // App-wide changes come without adding anything: "what changed", never event contents.
    const second = await startRun(server);
    await waitForPendingApproval(server);
    await live.until((text) => text.includes(`"runId":"${second.id}","type":"approvalRequested"`));
    expect(live.runEvents()).toEqual([]);
    expect(await live.until(() => true)).not.toContain("node repro.js");

    // A run added from the start is replayed whole, with its sequence numbers.
    expect(await watch(server, live.streamId, second.id, 0)).toBe(204);
    await live.until((text) => text.includes('"type":"approvalRequested","approvalId"'));
    expect(live.runEvents()[0]).toMatchObject({ runId: second.id, seq: 1 });
    // A run resumed after the last event a tab has: only what came after (Last-Event-ID, per run).
    expect(await watch(server, live.streamId, first.id, total - 1)).toBe(204);
    await live.until(() => live.runEvents().some((e) => e.runId === first.id));
    expect(live.runEvents().filter((e) => e.runId === first.id)).toEqual([
      expect.objectContaining({ seq: total }),
    ]);

    // Removed: its changes still refresh lists, but its events stop.
    const before = live.runEvents().filter((e) => e.runId === second.id).length;
    const removed = await server.http.inject({
      method: "DELETE",
      url: `/api/stream/${live.streamId}/runs/${second.id}`,
      headers: AUTH,
    });
    expect(removed.statusCode).toBe(204);
    const approval = await waitForPendingApproval(server);
    await server.http.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: AUTH,
      payload: { approve: true },
    });
    await server.runs.settled(second.id);
    await live.until((text) => text.includes(`"runId":"${second.id}","type":"rcaReady"`));
    expect(live.runEvents().filter((e) => e.runId === second.id)).toHaveLength(before);
    live.close();
  });

  it("forgets a stream when its connection closes, and only signed-in sessions may open or change one", async () => {
    const { server } = await start();
    const run = await finishRun(server);
    const address = await server.http.listen({ host: "127.0.0.1", port: 0 });
    const live = await LiveStreamReader.open(address);
    expect(await watch(server, live.streamId, run.id, 0)).toBe(204);
    expect(await watch(server, live.streamId, "no-such-run", 0)).toBe(404);
    const stranger = await server.http.inject({
      method: "PUT",
      url: `/api/stream/${live.streamId}/runs/${run.id}`,
      payload: { after: 0 },
    });
    expect(stranger.statusCode).toBe(401);

    live.close();
    await expect.poll(() => watch(server, live.streamId, run.id, 0)).toBe(404);
    expect((await server.http.inject({ method: "GET", url: "/api/stream" })).statusCode).toBe(401);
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

describe("a Lead answer cut off by an app restart", () => {
  it("is closed as interrupted when the app starts again, so the chat doesn't show it thinking forever", () => {
    const home = mkdtempSync(join(tmpdir(), "dbg-restart-"));
    const make = (): ServerContainer =>
      createServerContainer({
        env: { DEBUG_AGENT_HOME: home, DEBUG_AGENT_LOG_LEVEL: "error", PATH: process.env["PATH"] },
        logSink: { write: () => undefined },
        launcher: new FakeClaudeLauncher(behaviour),
        databasePath: join(home, "runs.db"),
        passwordHasher: fastPasswordHasher(),
        secrets: new MemorySecretStore(),
      });
    const first = make();
    // What the event log holds when the app stops mid-answer: a turn that started and never ended.
    first.database.run(
      "INSERT INTO run_events (run_id, seq, type, payload_json, created_at) VALUES ('run-x', 1, 'leadTurnStarted', :payload, :at)",
      {
        payload: JSON.stringify({
          runId: "run-x",
          at: "2026-10-17T12:00:00.000Z",
          phase: "triage",
          type: "leadTurnStarted",
        }),
        at: "2026-10-17T12:00:00.000Z",
      },
    );
    first.database.close();

    const second = make();
    const stored = second.database
      .all(
        "SELECT payload_json FROM run_events WHERE run_id = 'run-x' ORDER BY seq",
        z.object({ payload_json: z.string() }),
      )
      .map((row) =>
        z
          .looseObject({ type: z.string(), reason: z.string().optional() })
          .parse(JSON.parse(row.payload_json)),
      );
    expect(stored.map((event) => [event.type, event.reason])).toEqual([
      ["leadTurnStarted", undefined],
      ["leadTurnEnded", "interrupted"],
    ]);
    second.database.close();
  });
});

describe("the Lead stays open between your messages (fast chat)", () => {
  const ended = (server: ServerContainer, runId: string): number =>
    server.facade.eventsSince(runId, 0).filter((s) => s.event.type === "leadTurnEnded").length;
  const send = async (server: ServerContainer, runId: string, text: string): Promise<void> => {
    const before = ended(server, runId);
    const sent = await server.http.inject({
      method: "POST",
      url: `/api/runs/${runId}/messages`,
      headers: AUTH,
      payload: { text },
    });
    expect(sent.statusCode).toBe(202);
    await expect.poll(() => ended(server, runId)).toBe(before + 1);
  };
  const lastTurnEnd = (server: ServerContainer, runId: string): unknown =>
    server.facade
      .eventsSince(runId, 0)
      .map((s) => s.event)
      .findLast((e) => e.type === "leadTurnEnded");

  it("answers several messages from one claude process", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    const oneShot = launcher.launched.length;
    await send(server, run.id, "first question");
    await send(server, run.id, "second question");
    expect(launcher.interactive).toHaveLength(1);
    expect(launcher.interactive[0]?.args).toEqual(expect.arrayContaining(["--input-format", "stream-json"]));
    expect(launcher.interactiveMessages).toHaveLength(2);
    expect(launcher.launched).toHaveLength(oneShot);
  });

  it("opens chat as a compact Lead on Sonnet: a new session holding the RCA, not the whole investigation", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await send(server, run.id, "first question");
    const args = launcher.interactive[0]?.args ?? [];
    expect(args).not.toContain("--resume");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
    const opening = launcher.interactiveMessages[0] ?? "";
    expect(opening).toContain(sampleRcaNarrative().title);
    expect(opening).toContain(sampleRcaNarrative().rootCause.location);
    expect(opening).toContain("first question");

    // The open Lead already has all that: the next message carries only a state line and your text.
    await send(server, run.id, "second question");
    const second = launcher.interactiveMessages[1] ?? "";
    expect(second).toContain("second question");
    expect(second).not.toContain("Shared run brief");
    expect(second.length).toBeLessThan(1000);
  });

  it("closes the Lead after a quiet spell, revoking its permission token, and resumes it on the next message", async () => {
    const { server, launcher } = await start(undefined, { DEBUG_AGENT_LEAD_IDLE_MS: "200" });
    const run = await finishRun(server);
    await send(server, run.id, "first question");
    const token = tokenFrom(launcher.interactive[0] ?? { args: [] });
    expect(token).not.toBeNull();
    await expect.poll(() => launcher.interactiveEnded.count).toBe(1);
    const prompt = await server.http.inject({
      method: "POST",
      url: "/internal/permission",
      headers: { "x-dbg-session": token ?? "" },
      payload: { toolName: "Read", input: { file_path: "/etc/hosts" }, toolUseId: null },
    });
    expect(prompt.json()).toMatchObject({ behavior: "deny" });

    await send(server, run.id, "back again");
    expect(launcher.interactive).toHaveLength(2);
    // It resumes your chat with the Lead, not the investigation.
    const ids = server.database.get(
      "SELECT chat_session_id, triage_session_id FROM runs WHERE id = :id",
      z.object({ chat_session_id: z.string().nullable(), triage_session_id: z.string().nullable() }),
      { id: run.id },
    );
    const resumed = launcher.interactive[1]?.args ?? [];
    expect(ids?.chat_session_id).toBeTruthy();
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(ids?.chat_session_id);
    expect(ids?.chat_session_id).not.toBe(ids?.triage_session_id);
  });

  it("closes the open Lead before Fix it starts", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await send(server, run.id, "is the fix safe?");
    const fix = await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/fix`, headers: AUTH });
    expect(fix.statusCode).toBeLessThan(300);
    expect(launcher.interactiveEnded.count).toBe(1);
    await server.runs.settled(run.id);
  });

  it("stops a long answer without closing the Lead, and answers the next message in the same process", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/messages`,
      headers: AUTH,
      payload: { text: "Take your time and re-check everything." },
    });
    await expect.poll(() => launcher.interactiveMessages.length).toBe(1);
    // Pressing Stop twice stops the answer once.
    const stopTwice = await Promise.all(
      [1, 2].map(() =>
        server.http.inject({ method: "POST", url: `/api/runs/${run.id}/messages/stop`, headers: AUTH }),
      ),
    );
    expect(stopTwice.map((reply) => reply.statusCode)).toEqual([204, 204]);
    await expect.poll(() => lastTurnEnd(server, run.id)).toMatchObject({ reason: "stopped" });
    await send(server, run.id, "short one");
    expect(launcher.interactive).toHaveLength(1);
    expect(launcher.interactiveEnded.count).toBe(0);
    expect(ended(server, run.id)).toBe(2);
  });

  const post = async (server: ServerContainer, runId: string, text: string): Promise<void> => {
    const sent = await server.http.inject({
      method: "POST",
      url: `/api/runs/${runId}/messages`,
      headers: AUTH,
      payload: { text },
    });
    expect(sent.statusCode).toBe(202);
  };
  const turnEnds = (server: ServerContainer, runId: string): string[] =>
    server.facade
      .eventsSince(runId, 0)
      .flatMap((s) => (s.event.type === "leadTurnEnded" ? [s.event.reason] : []));
  const stop = async (server: ServerContainer, runId: string): Promise<void> => {
    await server.http.inject({ method: "POST", url: `/api/runs/${runId}/messages/stop`, headers: AUTH });
    await expect.poll(() => turnEnds(server, runId)).toContain("stopped");
  };

  it("wraps up from what it found when an answer needs more tools than one answer allows", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await send(server, run.id, "Check everything about the infra");
    expect(turnEnds(server, run.id)).toEqual(["answered"]);
    const texts = server.facade
      .eventsSince(run.id, 0)
      .flatMap((stored) => (stored.event.type === "agentText" ? [stored.event.text] : []));
    expect(texts.at(-1)).toBe("Here is what I found so far.");
    // Claude Code tells the Lead "the user doesn't want to proceed": the app's message says it wasn't you.
    expect(launcher.interactiveMessages.at(-1)).toContain("not the user");
    expect(launcher.interactive).toHaveLength(1);
  });

  it("answers your second message only after the first answer has ended", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    const started = (): number =>
      server.facade.eventsSince(run.id, 0).filter((s) => s.event.type === "leadTurnStarted").length;
    await post(server, run.id, "Take your time and re-check everything.");
    await expect.poll(() => launcher.interactiveMessages.length).toBe(1);
    await post(server, run.id, "second question");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(started()).toBe(1);
    expect(launcher.interactiveMessages).toHaveLength(1);

    await stop(server, run.id);
    await expect.poll(() => turnEnds(server, run.id)).toEqual(["stopped", "answered"]);
    expect(launcher.interactiveMessages.at(-1)).toContain("second question");
  });

  it("keeps a /mode you typed while the Lead was answering", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await post(server, run.id, "Take your time and re-check everything.");
    await expect.poll(() => launcher.interactiveMessages.length).toBe(1);
    const mode = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/mode`,
      headers: AUTH,
      payload: { mode: run.mode === "auto" ? "manual" : "auto" },
    });
    expect(mode.statusCode).toBe(200);
    await stop(server, run.id);
    await send(server, run.id, "short one");
    expect((await runDetail(server, run.id)).mode).toBe(run.mode === "auto" ? "manual" : "auto");
  });

  it("reopens the open Lead without Chrome once you turn the browser off in Settings", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await send(server, run.id, "first question");
    expect(launcher.interactive[0]?.args).toContain("--chrome");
    const settings = await server.http.inject({ method: "GET", url: "/api/settings", headers: AUTH });
    const saved = await server.http.inject({
      method: "PUT",
      url: "/api/settings",
      headers: AUTH,
      payload: { ...settings.json<Record<string, unknown>>(), browser: "off" },
    });
    expect(saved.statusCode).toBe(200);

    await send(server, run.id, "second question");
    expect(launcher.interactive).toHaveLength(2);
    expect(launcher.interactive[1]?.args).not.toContain("--chrome");
    expect(launcher.interactiveEnded.count).toBe(1);
  });

  it("stops the Lead's answer when you press Fix it while it answers", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await post(server, run.id, "Take your time and re-check everything.");
    await expect.poll(() => launcher.interactiveMessages.length).toBe(1);
    const fix = await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/fix`, headers: AUTH });
    expect(fix.statusCode).toBeLessThan(300);
    await expect.poll(() => turnEnds(server, run.id)).toEqual(["stopped"]);
    await server.runs.settled(run.id);
  });

  it("drops a Lead process that died mid-answer, says so, and starts a fresh one for the next message", async () => {
    const { server, launcher } = await start();
    const run = await finishRun(server);
    await send(server, run.id, "Crash now");
    expect(lastTurnEnd(server, run.id)).toMatchObject({ reason: "failed" });
    await send(server, run.id, "are you there?");
    expect(launcher.interactive).toHaveLength(2);
    expect(lastTurnEnd(server, run.id)).toMatchObject({ reason: "answered" });
  });
});
