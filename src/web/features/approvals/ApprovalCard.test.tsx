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

const card = (
  <ApprovalCard
    approvalId="a1"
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
});
