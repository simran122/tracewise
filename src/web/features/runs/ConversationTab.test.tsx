import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FixPreview, RunDetail } from "../../../shared/schemas/api.js";
import type { StoredRunEvent } from "../../../shared/schemas/events.js";
import { queryKeys } from "../../shared/api/keys.js";
import type { RcaReport } from "../../../shared/schemas/rca.js";
import { server } from "../../test/msw.js";
import { ConversationTab } from "./ConversationTab.js";

/** The run's live stream isn't under test: a silent one. */
class SilentEventSource {
  addEventListener = (): void => undefined;
  removeEventListener = (): void => undefined;
  close = (): void => undefined;
}

const RCA: RcaReport = {
  title: "Cart total crashes",
  summary: "The web client sends `quantity`; the API reads `qty`.",
  impact: { environment: "dev", affected: "Every cart quote", severity: "sev2" },
  timeline: [],
  reproduction: { steps: [] },
  evidence: [],
  rootCause: { kind: "found", location: "shop-web:src/api/quote.js:6", mechanism: "Wrong field" },
  contributingFactors: [],
  fix: {
    status: "proposed",
    changes: [{ repoId: "shop-web", kind: "code", description: "Rename to qty" }],
    verification: [],
  },
  prevention: [],
  related: [],
  ruledOut: [],
  evidenceGaps: [],
  confidence: "high",
  openQuestions: [],
};

const RUN: RunDetail = {
  id: "run-1",
  projectId: "sample-shop",
  environment: "dev",
  mode: "auto",
  model: "opus",
  effort: null,
  problem: "Cart total is null",
  status: "succeeded",
  trigger: "dashboard",
  title: RCA.title,
  createdAt: "2026-10-20T10:00:00.000Z",
  updatedAt: "2026-10-20T10:05:00.000Z",
  sandbox: true,
  triggerReference: null,
  triage: null,
  rca: RCA,
  brief: null,
  failure: null,
  investigations: [
    {
      repoId: "shop-web",
      specialist: "dbg-debugger",
      focus: "Cart",
      status: "completed",
      sessionId: "shop-web-session",
      findings: null,
      failure: null,
      fix: null,
    },
  ],
};

const PREVIEW: FixPreview = {
  repos: [{ repoId: "shop-web", git: true, branch: "dev", uncommitted: 2, unpushed: 0 }],
};

const renderTab = (
  run: RunDetail,
  events: readonly StoredRunEvent[] = [],
): { readonly fixes: string[]; readonly stops: unknown[] } => {
  vi.stubGlobal("EventSource", SilentEventSource);
  const fixes: string[] = [];
  const stops: unknown[] = [];
  server.use(
    http.get("/api/settings", () => HttpResponse.json({ timeZone: "UTC" }, { status: 404 })),
    http.get("/api/runs/run-1/fix", () => HttpResponse.json(PREVIEW)),
    http.post("/api/runs/run-1/fix", () => {
      fixes.push("run-1");
      return HttpResponse.json(run, { status: 202 });
    }),
    http.post("/api/runs/run-1/agents/:repoId/stop", async ({ request, params }) => {
      stops.push({ repoId: params["repoId"], ...((await request.json()) as object) });
      return new HttpResponse(null, { status: 202 });
    }),
  );
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <ConversationTab run={run} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.runEvents(run.id), [...events]);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { fixes, stops };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ConversationTab: /fix", () => {
  it("opens the same confirmation as Fix it, and starts nothing until you confirm", async () => {
    const { fixes } = renderTab(RUN);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message the Lead" }), "/fix{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Fix it?" });
    expect(await within(dialog).findByText("2 uncommitted files")).toBeInTheDocument();
    expect(fixes).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Fix it" }));
    await expect.poll(() => fixes).toEqual(["run-1"]);
  });

  it("says why when Fix it is off, without a dialog", async () => {
    renderTab({ ...RUN, rca: { ...RCA, confidence: "low" } });
    await userEvent.type(await screen.findByRole("textbox", { name: "Message the Lead" }), "/fix{Enter}");
    expect(await screen.findByText("Low-confidence RCA: confirm the root cause first.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ConversationTab: stopping one agent", () => {
  const AT = "2026-10-20T10:01:00.000Z";
  const [web] = RUN.investigations;
  if (!web) throw new Error("RUN has an investigation");
  const LIVE: RunDetail = {
    ...RUN,
    status: "repoInvestigation",
    rca: null,
    investigations: [
      { ...web, status: "running" },
      { ...web, repoId: "shop-api", status: "running" },
    ],
  };
  const working: StoredRunEvent[] = [
    {
      seq: 1,
      event: {
        type: "investigationStarted",
        runId: "run-1",
        at: AT,
        phase: "repoInvestigation",
        repoId: "shop-api",
        specialist: "dbg-api-debugger",
        focus: "f",
      },
    },
    {
      seq: 2,
      event: {
        type: "sessionStarted",
        runId: "run-1",
        at: AT,
        phase: "repoInvestigation",
        repoId: "shop-api",
        sessionId: "s",
        model: "opus",
        cwd: "/x",
      },
    },
  ];

  it("Report now and Stop from the working agent's row menu", async () => {
    const { stops } = renderTab(LIVE, working);
    const row = await screen.findByRole("status");
    await userEvent.click(within(row).getByRole("button", { name: "shop-api agent" }));
    const menu = screen.getByRole("menu", { name: "shop-api agent" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Report now", "Stop"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Report now" }));
    await expect.poll(() => stops).toEqual([{ repoId: "shop-api", how: "wrapUp" }]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("/stop <repo> stops that agent only; an unknown repo says so", async () => {
    const { stops } = renderTab(LIVE, working);
    const input = await screen.findByRole("textbox", { name: "Message the Lead" });
    await userEvent.type(input, "/stop shop-api{Enter}");
    await expect.poll(() => stops).toEqual([{ repoId: "shop-api", how: "stop" }]);
    await userEvent.type(input, "/stop nope{Enter}");
    expect(await screen.findByText("No agent works in nope in this run.")).toBeInTheDocument();
  });

  it("offers no agent menu once the run has finished", () => {
    renderTab(RUN, working);
    expect(screen.queryByRole("button", { name: "shop-api agent" })).toBeNull();
  });
});
