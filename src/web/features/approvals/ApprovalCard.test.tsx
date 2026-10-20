import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { ApprovalDto } from "../../../shared/schemas/api.js";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery } from "../../test/render.js";
import { ApprovalCard } from "./ApprovalCard.js";

const decided = (approve: boolean, note: string | null): ApprovalDto => ({
  id: "a1",
  runId: "run-1",
  kind: "tool",
  source: { phase: "triage" },
  toolName: "Bash",
  input: { command: "node repro.js" },
  reason: "Runs code on your machine",
  status: approve ? "approved" : "denied",
  decidedVia: "dashboard",
  note,
  createdAt: "2026-10-16T10:00:00.000Z",
  decidedAt: "2026-10-16T10:01:00.000Z",
});

const AT = "2026-10-16T10:02:00.000Z";

const card = (
  <ApprovalCard
    approvalId="a1"
    kind="tool"
    toolName="Bash"
    input={{ command: "node repro.js" }}
    reason="Runs code on your machine"
    state="pending"
    note={null}
  />
);

describe("ApprovalCard", () => {
  it("shows the exact input and approves", async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/approvals/a1/decision", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(decided(true, null));
      }),
    );
    const { container } = renderWithQuery(card);
    expect(screen.getByText(/"command": "node repro.js"/)).toBeInTheDocument();
    await expectAccessible(container);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.poll(() => bodies).toEqual([{ approve: true }]);
  });

  it("asks why before denying and sends the reason", async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/approvals/a1/decision", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(decided(false, "not on my machine"));
      }),
    );
    renderWithQuery(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Deny…" }));
    await user.type(screen.getByLabelText(/Why deny/), "not on my machine");
    await user.click(screen.getByRole("button", { name: "Deny" }));
    await expect.poll(() => bodies).toEqual([{ approve: false, note: "not on my machine" }]);
  });

  it("shows a Jira comment draft as it will read, with the exact Markdown and the ticket linked", async () => {
    server.use(
      http.get("/api/jira/connection", () =>
        HttpResponse.json({ connected: true, jiraWrite: true, site: "acme.atlassian.net" }),
      ),
    );
    const body = "**Tracewise RCA: Cart crashes**\n\n## Root cause\n\nA rename.";
    const { container } = renderWithQuery(
      <ApprovalCard
        approvalId="j1"
        kind="jiraComment"
        toolName="addOrEditJiraIssueComment"
        input={{ issueKey: "ABC-1", body }}
        reason="Post the RCA as a comment on ABC-1."
        state="pending"
        note={null}
      />,
    );
    expect(await screen.findByRole("link", { name: "ABC-1" })).toHaveAttribute(
      "href",
      "https://acme.atlassian.net/browse/ABC-1",
    );
    expect(screen.getByRole("heading", { name: "Root cause" })).toBeInTheDocument();
    expect(screen.getByText(/## Root cause/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve and send" })).toBeInTheDocument();
    await expectAccessible(container);
  });

  it("shows a status move as one line, and a failed send with its reason and Send again", async () => {
    const sent: string[] = [];
    server.use(
      http.post("/api/approvals/j2/send", ({ params }) => {
        sent.push(String(params["id"] ?? "j2"));
        return HttpResponse.json({
          ...decided(true, null),
          id: "j2",
          kind: "jiraTransition",
          jiraAction: { state: "sent", issueKey: "ABC-1", attempts: 2, detail: null, sentAt: AT },
        });
      }),
    );
    renderWithQuery(
      <ApprovalCard
        approvalId="j2"
        kind="jiraTransition"
        toolName="transitionJiraIssue"
        input={{ issueKey: "ABC-1", toStatus: "In Review" }}
        reason="Move ABC-1 to In Review: the run succeeded."
        state="approved"
        note={null}
        jira={{ state: "failed", detail: "No 'In Review' transition from 'Done'" }}
      />,
    );
    expect(screen.getByText(/Transition/)).toHaveTextContent("Transition ABC-1 → In Review");
    expect(screen.getByText("Not sent")).toBeInTheDocument();
    expect(screen.getByText("No 'In Review' transition from 'Done'")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send again" }));
    await expect.poll(() => sent).toHaveLength(1);
  });
});

describe("ApprovalCard: the Lead's RCA revision", () => {
  const revised = {
    title: "Dev is healthy: TikTok 40100 bursts",
    summary: "s",
    impact: { environment: "dev", affected: "a", severity: "sev3" },
    timeline: [{ event: "e" }],
    reproduction: { steps: ["r"] },
    evidence: [{ kind: "log", source: "dev", reference: "06:30Z", excerpt: "40100" }],
    rootCause: {
      kind: "found",
      location: "shop-api:src/c.ts:4",
      mechanism: "m",
      summary: "40100 isn't retried",
    },
    contributingFactors: [],
    fix: {
      status: "proposed",
      changes: [{ repoId: "shop-api", kind: "code", description: "Retry 40100" }],
      verification: [],
    },
    prevention: ["p"],
    related: [],
    ruledOut: [],
    evidenceGaps: [],
    confidence: "medium",
    openQuestions: [],
  };
  const input = {
    whatChanged: ["Root cause: TikTok bursts, not SSH."],
    before: {
      title: "Dev host refuses SSH :22",
      rootCause: "SSH is refused (dev:22)",
      confidence: "medium",
      fixes: ["shop-api (operational): Open port 22"],
    },
    revised,
  };

  it("asks to update the RCA, lists what changed and only the headline facts that differ", async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/approvals/r1/decision", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(
          { error: "A fix is running: approve this when it ends.", code: "VALIDATION_FAILED" },
          { status: 400 },
        );
      }),
    );
    const { container } = renderWithQuery(
      <ApprovalCard
        approvalId="r1"
        kind="rcaRevision"
        toolName="rca_propose_revision"
        input={input}
        reason="Update the RCA with these corrections?"
        state="pending"
        note={null}
      />,
    );
    expect(screen.getByRole("heading", { name: "Update the RCA" })).toBeInTheDocument();
    expect(screen.getByText("Root cause: TikTok bursts, not SSH.")).toBeInTheDocument();
    expect(screen.getByText("Dev host refuses SSH :22")).toBeInTheDocument();
    expect(screen.getByText("Dev is healthy: TikTok 40100 bursts")).toBeInTheDocument();
    expect(screen.getByText("shop-api (code): Retry 40100")).toBeInTheDocument();
    // Confidence didn't change: not in the diff.
    expect(screen.queryByText("Confidence")).toBeNull();
    await expectAccessible(container);
    await userEvent.click(screen.getByRole("button", { name: "Update the RCA" }));
    expect(bodies).toEqual([{ approve: true }]);
    // The refusal says why, under the buttons (never beside them).
    const error = await screen.findByText("A fix is running: approve this when it ends.");
    expect(error.closest(".row")).toBeNull();
  });
});
