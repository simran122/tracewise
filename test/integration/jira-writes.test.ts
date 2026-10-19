import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ApprovalDto, RunSummary } from "../../src/shared/schemas/api.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import {
  CapturingOpener,
  FakeAtlassianTools,
  FakeJiraWriter,
  SITE,
  fakeAtlassianOAuth,
} from "../support/fake-atlassian.js";
import { FakeClaudeLauncher, type PromptDecision } from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";

const KEY = "ABC-123";
const JIRA_KINDS = "kinds=jiraComment,jiraTransition";

let server: ServerContainer | null = null;

afterEach(async () => {
  await server?.runs.stopAll();
  await server?.http.close();
  server = null;
});

describe("approve-only Jira writes (PLAN §9.3)", () => {
  it("drafts for a Jira-triggered run in Auto mode, writes only what you approve, once, and Send again on a failure", async () => {
    const opener = new CapturingOpener();
    const writer = new FakeJiraWriter();
    const launcher = new FakeClaudeLauncher(sampleShopBehaviour);
    server = createServerContainer({
      env: {
        DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-jira-writes-")),
        DEBUG_AGENT_LOG_LEVEL: "error",
        PATH: process.env["PATH"],
      },
      logSink: { write: () => undefined },
      launcher,
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets: new MemorySecretStore(),
      atlassian: { fetch: fakeAtlassianOAuth().fetch, opener, tools: new FakeAtlassianTools(), writer },
    });
    const s = server;
    const headers = await setUpAccount(s.http);
    launcher.attach(async (token, toolName, input) =>
      (
        await s.http.inject({
          method: "POST",
          url: "/internal/permission",
          headers: { "x-dbg-session": token },
          payload: { toolName, input, toolUseId: null },
        })
      ).json<PromptDecision>(),
    );
    await s.http.inject({ method: "POST", url: "/api/jira/connect", headers });
    await s.http.inject({
      method: "GET",
      url: `/api/jira/oauth/callback?code=c&state=${encodeURIComponent(opener.last.searchParams.get("state") ?? "")}`,
    });
    await s.http.inject({
      method: "PUT",
      url: "/api/projects/sample-shop",
      headers,
      payload: sampleShopProject,
    });

    const started = await s.http.inject({
      method: "POST",
      url: "/api/runs",
      headers,
      payload: {
        projectId: "sample-shop",
        environment: "local",
        problem: "Cart crashes on null.toFixed",
        mode: "auto",
        sandbox: false,
        triggerKind: "jira",
        triggerReference: KEY,
      },
    });
    expect(started.statusCode).toBe(201);
    const run = started.json<RunSummary>();
    await s.runs.settled(run.id);

    const list = async (query: string): Promise<ApprovalDto[]> =>
      (await s.http.inject({ method: "GET", url: `/api/approvals?${query}`, headers })).json<ApprovalDto[]>();
    const pending = await list(`status=pending&${JIRA_KINDS}`);
    // In Auto mode the run's own tool call was approved automatically; the Jira drafts still wait for you.
    expect(pending.map((a) => [a.kind, a.input["toStatus"] ?? "comment", a.decidedVia])).toEqual(
      expect.arrayContaining([
        ["jiraTransition", "In Review", null],
        ["jiraComment", "comment", null],
      ]),
    );
    expect(pending).toHaveLength(2);
    const statuses = s.facade
      .eventsSince(run.id, 0)
      .flatMap(({ event }) => (event.type === "status" ? [event.status] : []));
    expect(statuses).not.toContain("awaitingApproval");
    expect(statuses.at(-1)).toBe("succeeded");
    expect(writer.writes).toEqual([]);

    const decide = (id: string, approve: boolean) =>
      s.http.inject({ method: "POST", url: `/api/approvals/${id}/decision`, headers, payload: { approve } });
    const comment = pending.find((a) => a.kind === "jiraComment");
    const transition = pending.find((a) => a.kind === "jiraTransition");
    if (!comment || !transition) throw new Error("drafts missing");

    // Deny writes nothing.
    expect((await decide(transition.id, false)).json<ApprovalDto>()).toMatchObject({ status: "denied" });
    expect(writer.writes).toEqual([]);

    // Approve sends exactly the drafted comment, once.
    const approved = (await decide(comment.id, true)).json<ApprovalDto>();
    expect(approved).toMatchObject({
      status: "approved",
      jiraAction: { state: "sent", attempts: 1, issueKey: KEY },
    });
    expect(writer.writes).toEqual([
      { tool: "addComment", cloudId: SITE.cloudId, issueKey: KEY, body: comment.input["body"] },
    ]);
    expect((await decide(comment.id, true)).statusCode).toBe(400);
    expect(
      (await s.http.inject({ method: "POST", url: `/api/approvals/${comment.id}/send`, headers })).statusCode,
    ).toBe(400);
    expect(writer.writes).toHaveLength(1);

    // "Draft to Jira" on the RCA tab: the run's own ticket; a failed send is kept with its reason until Send again.
    const drafted = await s.http.inject({
      method: "POST",
      url: `/api/runs/${run.id}/jira-drafts`,
      headers,
      payload: {},
    });
    expect(drafted.json<ApprovalDto>()).toMatchObject({
      status: "pending",
      kind: "jiraComment",
      input: { issueKey: KEY },
    });
    writer.failWith = new Error("Jira (addOrEditJiraIssueComment): Atlassian is down");
    const failed = (await decide(drafted.json<ApprovalDto>().id, true)).json<ApprovalDto>();
    expect(failed.jiraAction).toMatchObject({
      state: "failed",
      detail: "Jira (addOrEditJiraIssueComment): Atlassian is down",
    });
    expect((await list(`status=approved&${JIRA_KINDS}`)).map((a) => a.jiraAction?.state).sort()).toEqual([
      "failed",
      "sent",
    ]);
    writer.failWith = null;
    const resent = await s.http.inject({ method: "POST", url: `/api/approvals/${failed.id}/send`, headers });
    expect(resent.json<ApprovalDto>().jiraAction).toMatchObject({ state: "sent", attempts: 2 });
    expect(writer.writes).toHaveLength(2);

    const events = s.facade.eventsSince(run.id, 0).map(({ event }) => event);
    expect(events.flatMap((event) => (event.type === "jiraActionFinished" ? [event.outcome] : []))).toEqual([
      "sent",
      "failed",
      "sent",
    ]);
    const audit = s.database.all(
      "SELECT command, payload_json, outcome FROM audit_log WHERE command IN ('jira.execute', 'jira.draft') ORDER BY id",
      z.object({ command: z.string(), payload_json: z.string(), outcome: z.string() }),
    );
    expect(
      audit.map((row) => [row.command, JSON.parse(row.payload_json) as unknown, row.outcome.split(":")[0]]),
    ).toEqual([
      ["jira.execute", { approvalId: comment.id, trigger: "approve" }, "ok"],
      // Send again on a comment already sent: refused, and still on the record.
      ["jira.execute", { approvalId: comment.id, trigger: "sendAgain" }, "error"],
      ["jira.draft", { runId: run.id, ticketKey: KEY }, "ok"],
      ["jira.execute", { approvalId: failed.id, trigger: "approve" }, "error"],
      ["jira.execute", { approvalId: failed.id, trigger: "sendAgain" }, "ok"],
    ]);
  });
});
