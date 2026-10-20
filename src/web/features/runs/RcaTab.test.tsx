import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { FixPreview, RunDetail } from "../../../shared/schemas/api.js";
import type { RcaReport } from "../../../shared/schemas/rca.js";
import { server } from "../../test/msw.js";
import { RcaTab } from "./RcaTab.js";

const RCA: RcaReport = {
  title: "Cart total crashes: frontend sends quantity, API expects qty",
  summary: "The web client sends `quantity`; the API reads `qty`.",
  impact: { environment: "dev", affected: "Every cart quote", severity: "sev2" },
  timeline: [{ event: "Quote request sent with quantity" }],
  reproduction: { steps: ["Open the cart"] },
  evidence: [
    { kind: "code", source: "shop-web", reference: "shop-web:src/api/quote.js:6", excerpt: "quantity" },
  ],
  rootCause: {
    kind: "found",
    location: "shop-web:src/api/quote.js:6",
    mechanism: "Violates the `qty` contract",
    summary: "The web client sends `quantity` where the API reads `qty`.",
  },
  contributingFactors: [],
  fix: {
    status: "proposed",
    changes: [
      { repoId: "shop-web", kind: "code", description: "Rename to qty" },
      { repoId: "shop-api", kind: "code", description: "Validate qty" },
    ],
    verification: [],
  },
  prevention: ["Validate request bodies"],
  related: [],
  ruledOut: [],
  evidenceGaps: [],
  confidence: "high",
  openQuestions: [],
};

const INCONCLUSIVE: RcaReport = {
  ...RCA,
  title: "Inconclusive: the dev sweep couldn't read the dev server",
  rootCause: {
    kind: "inconclusive",
    location: "unknown",
    mechanism: "The dev server's logs couldn't be read.",
    summary: "Couldn't conclude: Parallel Dev was unreachable (VPN off?).",
  },
  confidence: "low",
};

const run = (rca: RcaReport): RunDetail => ({
  id: "run-1",
  projectId: "sample-shop",
  environment: "dev",
  mode: "auto",
  model: "opus",
  effort: null,
  problem: "Dev health sweep",
  status: "succeeded",
  trigger: "dashboard",
  title: rca.title,
  createdAt: "2026-10-20T10:00:00.000Z",
  updatedAt: "2026-10-20T10:05:00.000Z",
  sandbox: true,
  triggerReference: null,
  triage: null,
  rca,
  brief: null,
  failure: null,
  investigations: ["shop-web", "shop-api"].map((repoId) => ({
    repoId,
    specialist: "dbg-debugger",
    focus: "Health",
    status: "completed",
    sessionId: `${repoId}-session`,
    findings: null,
    failure: null,
    fix: null,
  })),
});

const PREVIEW: FixPreview = {
  repos: [
    { repoId: "shop-web", git: true, branch: "dev", uncommitted: 3, unpushed: 9 },
    { repoId: "shop-api", git: true, branch: "main", uncommitted: 0, unpushed: 0 },
  ],
};

const renderTab = (detail: RunDetail): { readonly fixes: string[] } => {
  const fixes: string[] = [];
  server.use(
    http.get("/api/projects", () => HttpResponse.json([])),
    http.get("/api/projects/sample-shop/data-sources", () => HttpResponse.json([])),
    http.get("/api/settings", () => HttpResponse.json({ timeZone: "UTC" }, { status: 404 })),
    http.get("/api/jira/connection", () => HttpResponse.json({ connected: false }, { status: 404 })),
    http.get("/api/runs/run-1/fix", () => HttpResponse.json(PREVIEW)),
    http.post("/api/runs/run-1/fix", () => {
      fixes.push("run-1");
      return HttpResponse.json(detail, { status: 202 });
    }),
  );
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <RcaTab run={detail} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { fixes };
};

describe("RcaTab: an RCA updated from chat", () => {
  it("shows a small 'Updated from chat · HH:MM' note under the title, and nothing on an original RCA", async () => {
    renderTab(
      run({
        ...RCA,
        revisedFromChat: { at: "2026-10-20T17:11:00.000Z", whatChanged: ["Root cause: TikTok 40100 bursts"] },
      }),
    );
    const note = await screen.findByText(/^Updated from chat · \d\d:\d\d$/);
    expect(note).toHaveClass("muted");
    expect(note).toHaveAttribute("title", "Root cause: TikTok 40100 bursts");
  });

  it("has no note on an RCA that was never updated", async () => {
    renderTab(run(RCA));
    await screen.findByText(RCA.title);
    expect(screen.queryByText(/Updated from chat/)).toBeNull();
  });
});

describe("RcaTab: inconclusive RCAs and Fix it", () => {
  it("shows an inconclusive RCA as Inconclusive with what blocked it, and keeps Fix it off with the reason", async () => {
    renderTab(run(INCONCLUSIVE));
    expect(await screen.findByText("Inconclusive")).toBeInTheDocument();
    expect(screen.getByText(/Couldn't conclude: Parallel Dev was unreachable/)).toBeInTheDocument();
    // No root-cause strip pointing at a file.
    expect(screen.queryByText("unknown")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fix it" })).toBeDisabled();
    expect(screen.getByText("The RCA is inconclusive: find the root cause first.")).toBeInTheDocument();
  });

  it("keeps Fix it off for a low-confidence RCA", async () => {
    renderTab(run({ ...RCA, confidence: "low" }));
    const button = await screen.findByRole("button", { name: "Fix it" });
    expect(button).toBeDisabled();
    // The reason describes the button and sits on its own line below the actions, never beside them.
    expect(button).toHaveAccessibleDescription("Low-confidence RCA: confirm the root cause first.");
    const note = screen.getByText("Low-confidence RCA: confirm the root cause first.");
    expect(note.closest(".doc-actions")).toBeNull();
  });

  it("confirms first: lists the repos it edits and warns about uncommitted and unpushed work", async () => {
    const { fixes } = renderTab(run(RCA));
    await userEvent.click(await screen.findByRole("button", { name: "Fix it" }));
    const dialog = await screen.findByRole("dialog", { name: "Fix it?" });
    expect(await within(dialog).findByText("shop-web")).toBeInTheDocument();
    expect(within(dialog).getByText("shop-api")).toBeInTheDocument();
    expect(within(dialog).getByText("3 uncommitted files")).toBeInTheDocument();
    expect(within(dialog).getByText("9 unpushed commits")).toBeInTheDocument();
    expect(fixes).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Fix it" }));
    await expect.poll(() => fixes).toEqual(["run-1"]);
  });

  it("hides Fix it when nothing in the RCA is a code change", async () => {
    renderTab(
      run({
        ...RCA,
        fix: {
          status: "proposed",
          changes: [{ repoId: "shop-api", kind: "operational", description: "Turn WireGuard on" }],
          verification: [],
        },
      }),
    );
    expect(await screen.findByText("Turn WireGuard on")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fix it" })).not.toBeInTheDocument();
  });
});

describe("RcaTab: the root cause's location and start", () => {
  it("shows a real repo:path:line as a file chip that copies", async () => {
    renderTab(run(RCA));
    await screen.findByText(RCA.title);
    const verdict = document.querySelector<HTMLElement>(".rca-verdict");
    if (!verdict) throw new Error("no root-cause block");
    const chip = within(verdict).getByRole("button", { name: /shop-web:src\/api\/quote\.js:6/ });
    expect(chip).toHaveClass("copy-chip");
  });

  it("shows prose in 'location' as plain muted text, with no file icon or copy", async () => {
    const prose =
      "parallels-b-v2-0:operational — prl-dev-1 (138.197.30.43) sshd/firewall on :22 (not in source code)";
    renderTab(run({ ...RCA, rootCause: { ...RCA.rootCause, location: prose } }));
    const text = await screen.findByText(prose);
    expect(text.tagName).toBe("P");
    expect(text).toHaveClass("muted");
    expect(text.closest(".copy-chip")).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy parallels/ })).toBeNull();
  });

  it("shows nothing for an empty location", async () => {
    renderTab(run({ ...RCA, rootCause: { ...RCA.rootCause, location: "" } }));
    await screen.findByText(RCA.title);
    expect(document.querySelector(".rca-verdict .copy-chip, .rca-location-text")).toBeNull();
  });

  it("shows an exact start as 'Started', and a start in words only as words under Impact", async () => {
    renderTab(run({ ...RCA, impact: { ...RCA.impact, since: "2026-10-20T06:30:00Z" } }));
    expect(await screen.findByText("Started")).toBeInTheDocument();
    expect(screen.getByText(/^20 Oct 2026, \d\d:\d\d$/)).toBeInTheDocument();
  });

  it("never turns words into a midnight time (run 97dbc07c: 'Since 20 Oct 2026, 00:00')", async () => {
    const words = "Unknown; first seen 2026-10-20 (likely after the 2026-10-18 OOM RCA)";
    renderTab(run({ ...RCA, impact: { ...RCA.impact, since: words } }));
    expect(await screen.findByText(`Started: ${words}`)).toHaveClass("muted");
    expect(screen.queryByText(/00:00/)).toBeNull();
    expect(screen.queryByText(/^Since/)).toBeNull();
  });
});
