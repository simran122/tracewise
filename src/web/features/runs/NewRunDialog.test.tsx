import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { closeNewRun, openNewRun, openRunFromTicket } from "../../app/ui-state.js";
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

/** No local environment: the dialog must not default to one. */
const REMOTE_ONLY: ProjectDto = {
  ...PROJECT,
  id: "parallel",
  name: "Parallel",
  environments: [
    { kind: "production", access: "readOnly", urls: [] },
    { kind: "dev", access: "readWrite", urls: [] },
  ],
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

const renderDialog = (open: () => void = openNewRun): void => {
  const router = createRouter({
    routeTree: createRootRoute({ component: NewRunDialog }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  open();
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

  const selectedEnvironment = async (): Promise<string | null> => {
    const group = await screen.findByRole("radiogroup", { name: "Environment" });
    return group.querySelector('[role="radio"][aria-checked="true"]')?.textContent ?? null;
  };

  it("starts on the project's first environment in local → dev → staging → production order", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([REMOTE_ONLY, PROJECT])),
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
    );
    renderDialog();
    expect(await selectedEnvironment()).toBe("Dev");
  });

  it("re-picks the environment when the project changes, never keeping one the project lacks", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([REMOTE_ONLY, PROJECT])),
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
    );
    renderDialog();
    expect(await selectedEnvironment()).toBe("Dev");
    await userEvent.click(screen.getByRole("combobox", { name: "Project" }));
    await userEvent.click(await screen.findByRole("option", { name: /Sample Shop/ }));
    expect(await selectedEnvironment()).toBe("Local");
    await userEvent.click(screen.getByRole("combobox", { name: "Project" }));
    await userEvent.click(await screen.findByRole("option", { name: /Parallel/ }));
    expect(await selectedEnvironment()).toBe("Dev");
  });

  it("picks the pre-filled project's environment when opened from a ticket", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([PROJECT, REMOTE_ONLY])),
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
    );
    renderDialog(() => {
      openRunFromTicket({ projectId: "parallel", problem: "Checkout is down", ticketKey: "ABC-1" });
    });
    expect(await selectedEnvironment()).toBe("Dev");
  });
});
