import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { closeNewRun, openNewRun } from "../../app/ui-state.js";
import { server } from "../../test/msw.js";
import { NewRunDialog } from "./NewRunDialog.js";

const PROJECT: ProjectDto = {
  id: "sample-shop",
  name: "Sample Shop",
  jiraProjectKey: "SHOP",
  repos: [
    {
      id: "shop-web",
      name: "Shop Web",
      role: "frontend",
      stack: "react",
      localPath: "/repos/shop-web",
      primary: true,
    },
  ],
  environments: [{ kind: "local", access: "readWrite", urls: [] }],
};

const SETTINGS: AppSettings = {
  defaultModel: "opus",
  defaultMode: "manual",
  effort: null,
  chatEffort: "low",
  chatModel: "sonnet",
  sandboxByDefault: false,
  skillSources: [],
  timeZone: "Asia/Kolkata",
  browser: "chrome",
};

const renderDialog = (): void => {
  const router = createRouter({
    routeTree: createRootRoute({ component: NewRunDialog }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  openNewRun();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
};

describe("NewRunDialog", () => {
  afterEach(() => {
    closeNewRun();
  });

  it("keeps Cancel and Start run in the dialog's footer, under the form rather than inside it", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([PROJECT])),
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
    );
    renderDialog();
    const start = await screen.findByRole("button", { name: "Start run" });
    // The dialog has a fixed height: buttons inside the scrolling body float up under a short form.
    expect(start.closest(".dialog-content")).toBeNull();
    expect(start.closest(".dialog-foot")?.parentElement).toHaveClass("dialog-body");
  });

  it("says why it couldn't open instead of showing a placeholder that never goes away", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([PROJECT])),
      http.get("/api/settings", () =>
        HttpResponse.json({ error: "The settings couldn't be read.", code: "INTERNAL" }, { status: 500 }),
      ),
    );
    renderDialog();
    expect(await screen.findByRole("alert")).toHaveTextContent("The settings couldn't be read.");
  });
});
