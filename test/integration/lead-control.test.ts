import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { ApprovalDto, RunDetail, RunSummary } from "../../src/shared/schemas/api.js";
import type { MemoryPage } from "../../src/shared/schemas/memory.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import {
  type FakeBehaviour,
  type FakeSession,
  FakeClaudeLauncher,
  init,
  result,
} from "../support/fake-claude.js";
import { sampleShopProject } from "../support/sample-shop-run.js";
import { sampleFindings, sampleRcaNarrative, sampleTriagePlan } from "../support/samples.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

/**
 * PLAN §8a-bis, Lead visibility + control (run 97dbc07c): the Lead sees who is working on what, stops an agent when
 * you ask, and corrects the RCA from chat with your approval (it replaces the old one; Fix it then uses it).
 */

let container: ServerContainer | null = null;
let AUTH: { readonly cookie: string } = { cookie: "" };

afterEach(async () => {
  await container?.runs.stopAll();
  await container?.http.close();
  container = null;
});

const isLead = (session: FakeSession): boolean => session.agent === TRIAGE_AGENT_NAME;
const repoOf = (session: FakeSession): string =>
  session.spec.cwd.endsWith("shop-web") ? "shop-web" : "shop-api";
const findings = (session: FakeSession, summary?: string) => ({
  ...sampleFindings(repoOf(session), "dbg-debugger"),
  specialist: session.agent ?? "dbg-debugger",
  ...(summary ? { summary } : {}),
});
const plainAnswer = function* (session: FakeSession, text: string): Generator<Record<string, unknown>> {
  yield { type: "assistant", session_id: session.sessionId, message: { content: [{ type: "text", text }] } };
  yield { ...result(session, undefined), result: text };
};
const leadAnswer = (overrides: Record<string, unknown> = {}) => ({
  answer: "On it.",
  forward: [],
  openQuestion: null,
  conclusion: null,
  stop: [],
  ...overrides,
});

/** The Lead's corrected RCA from run 97dbc07c's chat (17:11): the VPN, not the dev host, was the problem. */
const REVISION = {
  rca: {
    ...sampleRcaNarrative({
      title: "Dev is healthy: TikTok 40100 QPS bursts are the worst error",
      rootCause: {
        kind: "found",
        location: "shop-api:src/base.client.ts:40",
        mechanism: "TikTok returns 40100 with HTTP 200, so the client never retries and requireOk throws.",
        summary: "TikTok QPS-limit errors arrive as HTTP 200, so the client doesn't retry them.",
      },
      fix: {
        status: "proposed",
        changes: [{ repoId: "shop-api", kind: "code", description: "Retry on code 40100 with backoff" }],
        verification: ["A 40100 response is retried"],
      },
    }),
    evidence: [
      {
        kind: "log",
        source: "parallel-dev",
        reference: "06:30:31Z",
        excerpt: "code 40100: QPS limit exceeded (11 in 7 s)",
      },
    ],
  },
  whatChanged: [
    "Root cause: TikTok 40100 bursts, not the dev host refusing SSH (WireGuard was off).",
    "Fix: retry 40100 in shop-api instead of reconnecting Redis.",
  ],
};

const start = async (behaviour: FakeBehaviour, launcherOut?: { launcher: FakeClaudeLauncher | null }) => {
  const launcher = new FakeClaudeLauncher(behaviour);
  if (launcherOut) launcherOut.launcher = launcher;
  const server = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-lead-control-")),
      DEBUG_AGENT_LOG_LEVEL: "error",
      DEBUG_AGENT_CROSS_CHECK: "0",
      DEBUG_AGENT_APPROVAL_TIMEOUT_MS: "5000",
      PATH: process.env["PATH"],
    },
    logSink: { write: () => undefined },
    launcher,
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
  });
  container = server;
  const post = async <T>(url: string, token: string, payload: Record<string, unknown>): Promise<T> =>
    (
      await server.http.inject({ method: "POST", url, headers: { "x-dbg-session": token }, payload })
    ).json<T>();
  launcher.attach(
    (token, toolName, input) => post("/internal/permission", token, { toolName, input, toolUseId: null }),
    {
      ask: async (token, question) =>
        (await post<{ answer: string }>("/internal/ask-lead", token, { question })).answer,
      messages: async (token) =>
        (await post<{ messages: string[] }>("/internal/lead-messages", token, {})).messages,
      proposeRca: async (token, revision) =>
        (await post<{ message: string }>("/internal/rca-revision", token, { revision })).message,
    },
  );
  AUTH = await setUpAccount(server.http);
  await server.http.inject({
    method: "PUT",
    url: "/api/projects/sample-shop",
    headers: AUTH,
    payload: sampleShopProject,
  });
  return server;
};

const startRun = async (server: ServerContainer): Promise<RunSummary> =>
  (
    await server.http.inject({
      method: "POST",
      url: "/api/runs",
      headers: AUTH,
      payload: {
        projectId: "sample-shop",
        environment: "local",
        problem: "Dev health sweep",
        sandbox: false,
        mode: "auto",
      },
    })
  ).json<RunSummary>();

/** Waits for the run (or its fix) to end; a run may already have ended. */
const settle = async (server: ServerContainer, runId: string): Promise<void> => {
  if (server.runs.isActive(runId)) await server.runs.settled(runId);
};

const say = (server: ServerContainer, runId: string, text: string) =>
  server.http.inject({
    method: "POST",
    url: `/api/runs/${runId}/messages`,
    headers: AUTH,
    payload: { text },
  });

const detail = async (server: ServerContainer, runId: string): Promise<RunDetail> =>
  (await server.http.inject({ method: "GET", url: `/api/runs/${runId}`, headers: AUTH })).json<RunDetail>();

const pendingRevision = async (server: ServerContainer): Promise<ApprovalDto | undefined> =>
  (await server.http.inject({ method: "GET", url: "/api/approvals?status=pending", headers: AUTH }))
    .json<ApprovalDto[]>()
    .find((a) => a.kind === "rcaRevision");

const decide = (server: ServerContainer, id: string, approve: boolean) =>
  server.http.inject({
    method: "POST",
    url: `/api/approvals/${id}/decision`,
    headers: AUTH,
    payload: { approve },
  });

const events = (server: ServerContainer, runId: string) =>
  server.facade.eventsSince(runId, 0).map((s) => s.event);

const audit = (server: ServerContainer, command: string) =>
  server.database.all(
    "SELECT command, payload_json, outcome FROM audit_log WHERE command = :command",
    z.object({ command: z.string(), payload_json: z.string(), outcome: z.string() }),
    { command },
  );

describe("the Lead corrects the RCA from chat (run 97dbc07c)", () => {
  it("proposes a revision on 'rca is still old'; deny keeps it, approve replaces it, and Fix uses the new one", async () => {
    const seen = { chatPrompts: [] as string[], fixPrompt: "", fixRepo: "" };
    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      if (isLead(session) && session.prompt.includes("# Message from the user")) {
        seen.chatPrompts.push(session.prompt);
        // 2. The Lead proposes the revision from what it knows (no re-investigation).
        const reply = await session.proposeRca(REVISION);
        yield* plainAnswer(session, `Proposed the corrected RCA. ${reply.slice(0, 20)}`);
        return;
      }
      if (isLead(session) && session.resume === null) {
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (isLead(session)) {
        yield result(session, sampleRcaNarrative({ title: "Dev host refuses SSH :22" }));
        return;
      }
      if (session.prompt.includes("# Fix — apply the RCA's change")) {
        seen.fixPrompt = session.prompt;
        seen.fixRepo = repoOf(session);
        yield result(session, {
          repoId: repoOf(session),
          outcome: "notNeeded",
          summary: "Already retries.",
          checks: [],
          uiVerification: null,
          machineActions: [],
          rollback: ["Nothing to roll back"],
          risks: [],
          preExistingFailures: [],
          remaining: [],
        });
        return;
      }
      yield result(session, findings(session));
    }
    const server = await start(behaviour);
    const run = await startRun(server);
    await settle(server, run.id);
    expect((await detail(server, run.id)).rca?.title).toBe("Dev host refuses SSH :22");

    // 1. You say the RCA is wrong.
    expect((await say(server, run.id, "rca is still old")).statusCode).toBe(202);
    await expect.poll(() => pendingRevision(server), { timeout: 5000 }).toBeDefined();
    const first = await pendingRevision(server);
    expect(first).toMatchObject({
      reason: "Update the RCA with these corrections?",
      toolName: "rca_propose_revision",
    });
    expect(first?.input["whatChanged"]).toEqual(REVISION.whatChanged);
    expect(first?.input["before"]).toMatchObject({ title: "Dev host refuses SSH :22" });
    const opening = seen.chatPrompts[0] ?? "";
    expect(opening).toContain("<run_status>");
    expect(opening).toContain("call rca_propose_revision");

    // Deny keeps the RCA as it was.
    expect((await decide(server, first?.id ?? "", false)).statusCode).toBe(200);
    expect((await detail(server, run.id)).rca?.title).toBe("Dev host refuses SSH :22");

    // 3. Asked again, approved: 4. the RCA is replaced (no version kept), with the "Updated from chat" note.
    await expect.poll(async () => (await say(server, run.id, "update the rca")).statusCode).toBe(202);
    await expect
      .poll(async () => (await pendingRevision(server))?.id !== undefined, { timeout: 5000 })
      .toBe(true);
    const second = await pendingRevision(server);
    expect((await decide(server, second?.id ?? "", true)).statusCode).toBe(200);
    const revised = (await detail(server, run.id)).rca;
    expect(revised?.title).toBe("Dev is healthy: TikTok 40100 QPS bursts are the worst error");
    expect(revised?.revisedFromChat?.whatChanged).toEqual(REVISION.whatChanged);
    expect(revised?.verification).toBeUndefined();
    expect(JSON.stringify(revised)).not.toContain("Dev host refuses SSH");
    expect(
      events(server, run.id)
        .filter((e) => e.type === "rcaReady")
        .at(-1),
    ).toMatchObject({
      report: { title: revised?.title },
    });
    expect(audit(server, "rca.revise")).toEqual([expect.objectContaining({ outcome: "ok" })]);
    // The fix memory is re-indexed from the new RCA.
    const memory = (
      await server.http.inject({ method: "GET", url: "/api/memory?q=TikTok", headers: AUTH })
    ).json<MemoryPage>();
    expect(memory.items.map((item) => item.runId)).toContain(run.id);

    // 5. Fix it works from the new RCA: shop-api, with the new change.
    expect(
      (await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/fix`, headers: AUTH }))
        .statusCode,
    ).toBe(202);
    await settle(server, run.id);
    expect(seen.fixRepo).toBe("shop-api");
    expect(seen.fixPrompt).toContain("Retry on code 40100 with backoff");
    expect(seen.fixPrompt).toContain("shop-api:src/base.client.ts:40");
    expect(seen.fixPrompt).not.toContain("<run_status>");
  });

  it("refuses to replace the RCA while a fix is running, with the reason", async () => {
    const state = { fixing: false };
    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      if (isLead(session) && session.prompt.includes("# Message from the user")) {
        // Mid-run (the fix is live): the Lead answers in its schema, and proposes through the same tool.
        await session.proposeRca(REVISION);
        yield result(session, leadAnswer({ answer: "Proposed." }));
        return;
      }
      if (isLead(session) && session.resume === null) {
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (isLead(session)) {
        yield result(session, sampleRcaNarrative());
        return;
      }
      if (session.prompt.includes("# Fix — apply the RCA's change")) {
        state.fixing = true;
        await session.untilKilled();
        return;
      }
      yield result(session, findings(session));
    }
    const server = await start(behaviour);
    const run = await startRun(server);
    await settle(server, run.id);
    await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/fix`, headers: AUTH });
    await expect.poll(() => state.fixing, { timeout: 5000 }).toBe(true);
    await say(server, run.id, "rca is still old");
    await expect.poll(() => pendingRevision(server), { timeout: 5000 }).toBeDefined();
    const proposal = await pendingRevision(server);
    const refused = await decide(server, proposal?.id ?? "", true);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "A fix is running: approve this when it ends." });
    expect((await pendingRevision(server))?.id).toBe(proposal?.id);
    await server.http.inject({ method: "POST", url: `/api/runs/${run.id}/stop`, headers: AUTH });
    await settle(server, run.id);
    expect((await detail(server, run.id)).rca?.title).toBe(sampleRcaNarrative().title);
  });
});

describe("the Lead sees and stops agents", () => {
  it("stops an agent on your request (Report now), never on an agent's question, with the digest in Lead prompts only", async () => {
    const seen = {
      apiWorking: false,
      webAsked: false,
      leadPrompts: [] as string[],
      agentPrompts: [] as string[],
      wrapUp: "",
      corrections: [] as string[],
    };
    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      if (isLead(session) && session.prompt.includes("did not pass validation")) {
        seen.corrections.push(session.prompt);
        yield result(
          session,
          seen.corrections.length === 1
            ? leadAnswer({
                answer: "Noted.",
                forward: [{ repoId: "shop-api", message: "Check the quote cache too." }],
              })
            : leadAnswer({
                answer: "Asked shop-api to report now.",
                stop: [{ repoId: "shop-api", how: "wrapUp" }],
              }),
        );
        return;
      }
      if (isLead(session) && session.prompt.includes("# Question from")) {
        seen.leadPrompts.push(session.prompt);
        // An agent can't get another one stopped: this is rejected and corrected.
        yield result(
          session,
          leadAnswer({
            answer: "Triage saw quantity.",
            forward: [{ repoId: "shop-api", message: "Check the quote cache too." }],
            stop: [{ repoId: "shop-api", how: "stop" }],
          }),
        );
        return;
      }
      if (isLead(session) && session.prompt.includes("# Message from the user")) {
        seen.leadPrompts.push(session.prompt);
        // First try names a lane of no run of yours: rejected, then corrected.
        yield result(session, leadAnswer({ stop: [{ repoId: "other-repo", how: "stop" }] }));
        return;
      }
      if (isLead(session) && session.resume === null) {
        seen.leadPrompts.push(session.prompt);
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (isLead(session)) {
        yield result(session, sampleRcaNarrative());
        return;
      }
      seen.agentPrompts.push(session.prompt);
      if (session.prompt.startsWith("# The user asked you to report now")) {
        seen.wrapUp = session.prompt;
        yield result(session, findings(session, "Partial: multiplies by qty; cache not checked."));
        return;
      }
      if (repoOf(session) === "shop-api") {
        seen.apiWorking = true;
        await session.untilKilled();
        return;
      }
      await session.askLead("What did triage see?");
      seen.webAsked = true;
      yield result(session, findings(session));
    }
    const server = await start(behaviour);
    const run = await startRun(server);
    await expect.poll(() => seen.apiWorking && seen.webAsked, { timeout: 5000 }).toBe(true);
    await expect
      .poll(() =>
        events(server, run.id).some((e) => e.type === "investigationCompleted" && e.repoId === "shop-web"),
      )
      .toBe(true);

    await say(server, run.id, "stop the api agent, have it report what it has");
    await settle(server, run.id);

    const after = await detail(server, run.id);
    expect(after.status).toBe("succeeded");
    // The agent's question tried to stop shop-api: rejected; your message's stop of another run's lane too.
    expect(seen.corrections[0]).toContain("only the user can ask to stop an agent");
    expect(seen.corrections[1]).toContain("must be a working agent of this run: shop-api");
    // Report now: the api agent resumed with the Lead's unread note and reported; synthesis used it.
    expect(seen.wrapUp).toContain("- Check the quote cache too.");
    expect(after.investigations.find((inv) => inv.repoId === "shop-api")?.findings?.summary).toContain(
      "Partial:",
    );
    expect(audit(server, "run.agent.stop")).toEqual([
      expect.objectContaining({
        payload_json: JSON.stringify({ runId: run.id, repoId: "shop-api", how: "wrapUp", by: "lead" }),
        outcome: "ok",
      }),
    ]);
    // Isolation: the digest is the Lead's only.
    const userTurn = seen.leadPrompts.find((p) => p.includes("# Message from the user")) ?? "";
    expect(userTurn).toContain("<run_status>");
    expect(userTurn).toContain("- shop-api · dbg-");
    expect(userTurn).toContain("mode: Auto");
    expect(seen.leadPrompts.find((p) => p.includes("# Question from"))).toContain("<run_status>");
    expect(seen.agentPrompts.length).toBeGreaterThan(2);
    for (const prompt of seen.agentPrompts) expect(prompt).not.toContain("<run_status>");
  });

  it("Stop from the activity row: the agent ends, shows as an evidence gap, and its unread notes are reported", async () => {
    const seen = { apiWorking: false, noted: false };
    async function* behaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      yield init(session);
      if (isLead(session) && session.prompt.includes("# Message from the user")) {
        seen.noted = true;
        yield result(
          session,
          leadAnswer({ forward: [{ repoId: "shop-api", message: "Look at the cache." }] }),
        );
        return;
      }
      if (isLead(session) && session.resume === null) {
        yield result(session, sampleTriagePlan({ likelyCause: null }));
        return;
      }
      if (isLead(session)) {
        yield result(session, sampleRcaNarrative());
        return;
      }
      if (repoOf(session) === "shop-api") {
        seen.apiWorking = true;
        await session.untilKilled();
        return;
      }
      yield result(session, findings(session));
    }
    const server = await start(behaviour);
    const run = await startRun(server);
    await expect.poll(() => seen.apiWorking, { timeout: 5000 }).toBe(true);
    await say(server, run.id, "tell api to look at the cache");
    await expect
      .poll(() => events(server, run.id).some((e) => e.type === "leadTurnEnded"), { timeout: 5000 })
      .toBe(true);

    const unknown = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/agents/shop-web/stop`,
      headers: AUTH,
      payload: { how: "stop" },
    });
    expect(unknown.statusCode).toBe(400);
    const stopped = await server.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/agents/shop-api/stop`,
      headers: AUTH,
      payload: { how: "stop" },
    });
    expect(stopped.statusCode).toBe(202);
    await settle(server, run.id);

    const after = await detail(server, run.id);
    expect(after.status).toBe("succeeded");
    expect(after.investigations.find((inv) => inv.repoId === "shop-api")).toMatchObject({
      status: "failed",
      failure: "Stopped by you",
    });
    expect(after.investigations.find((inv) => inv.repoId === "shop-web")?.status).toBe("completed");
    expect(after.rca?.evidenceGaps.some((gap) => gap.includes("Stopped by you"))).toBe(true);
    expect(events(server, run.id)).toContainEqual(
      expect.objectContaining({
        type: "leadNoteUndelivered",
        repoId: "shop-api",
        message: "Look at the cache.",
      }),
    );
    expect(audit(server, "run.agent.stop").map((row) => row.outcome)).toEqual([
      expect.stringContaining("error"),
      "ok",
    ]);
  });
});
