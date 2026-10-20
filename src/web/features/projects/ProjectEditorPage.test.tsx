import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import { projectSearchSchema } from "../../app/routes.js";
import { server } from "../../test/msw.js";
import { ProjectEditorPage } from "./ProjectEditorPage.js";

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

const renderEditor = (
  tab: "general" | "environments" = "general",
): { readonly leave: () => Promise<void> } => {
  const root = createRootRoute();
  const elsewhere = createRoute({
    getParentRoute: () => root,
    path: "/runs",
    component: () => "Elsewhere",
  });
  const editor = createRoute({
    getParentRoute: () => root,
    path: "/projects/$projectId",
    validateSearch: (search) => projectSearchSchema.parse(search),
    component: ProjectEditorPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([editor, elsewhere]),
    history: createMemoryHistory({ initialEntries: [`/projects/sample-shop?tab=${tab}`] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    leave: async () => {
      await router.navigate({ to: "/runs" });
    },
  };
};

/** Adds an app URL to the local environment: an unsaved change. */
const addUrl = async (): Promise<void> => {
  await userEvent.click(await screen.findByRole("button", { name: "Add URL" }));
  await userEvent.type(screen.getByLabelText("Label"), "Web app");
  await userEvent.type(screen.getByLabelText("URL"), "http://localhost:5173");
};

describe("ProjectEditorPage", () => {
  it("loads every stored field of a saved project, the Jira key included", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    renderEditor();
    expect(await screen.findByDisplayValue("Sample Shop")).toBeInTheDocument();
    expect(screen.getByLabelText("Jira project key")).toHaveValue("SHOP");
    expect(screen.getByLabelText("Local path")).toHaveValue("/repos/shop-web");
  });

  it("shows a refused save in the form body and each problem under its field, on that field's tab", async () => {
    server.use(
      http.get("/api/projects", () => HttpResponse.json([PROJECT])),
      http.put("/api/projects/sample-shop", () =>
        HttpResponse.json(
          {
            error: "Check the repo paths.",
            code: "VALIDATION_FAILED",
            fields: { "repos.0.localPath": "No folder at this path on this Mac." },
          },
          { status: 400 },
        ),
      ),
    );
    renderEditor("environments");
    await addUrl();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("No folder at this path on this Mac.")).toBeInTheDocument();
    expect(screen.getByLabelText("Local path")).toBeInTheDocument(); // moved to the General tab
    const alert = screen.getByText("Check the repo paths.");
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert.closest(".editor-body")).not.toBeNull();
  });

  it("marks unsaved changes and asks before leaving with them", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    const { leave } = renderEditor("environments");
    await addUrl();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();

    void leave();
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    // A short confirmation: its height follows the title and line, with no empty body above the buttons.
    expect(dialog).toHaveClass("dialog-fit");
    expect(dialog).toHaveAccessibleDescription("Your edits to this project aren't saved.");
    expect(dialog.querySelector(".dialog-content")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("URL")).toHaveValue("http://localhost:5173");

    void leave();
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).getByRole("button", {
        name: "Discard",
      }),
    );
    expect(await screen.findByText("Elsewhere")).toBeInTheDocument();
  });

  it("clears unsaved changes when an edit is undone, and leaves without asking", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    const { leave } = renderEditor();
    const name = await screen.findByDisplayValue("Sample Shop");
    await userEvent.type(name, "x");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await userEvent.type(name, "{Backspace}");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    void leave();
    expect(await screen.findByText("Elsewhere")).toBeInTheDocument();
  });

  it("clears unsaved changes when an app URL edit is undone", async () => {
    const withUrl: ProjectDto = {
      ...PROJECT,
      environments: [
        { kind: "local", access: "readWrite", urls: [{ label: "Web app", url: "http://localhost:5173" }] },
      ],
    };
    server.use(http.get("/api/projects", () => HttpResponse.json([withUrl])));
    const { leave } = renderEditor(); // opens on General, which registers the optional Bitbucket fields
    await userEvent.click(await screen.findByRole("tab", { name: "Environments" }));
    const url = await screen.findByDisplayValue("http://localhost:5173");
    await userEvent.type(url, "x");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await userEvent.type(url, "{Backspace}");
    expect(screen.queryByText("Unsaved changes")).toBeNull();

    void leave();
    expect(await screen.findByText("Elsewhere")).toBeInTheDocument();
  });

  it("still asks before leaving after a real edit to the name", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    const { leave } = renderEditor();
    await userEvent.type(await screen.findByDisplayValue("Sample Shop"), "x");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();

    void leave();
    expect(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).toBeInTheDocument();
  });

  it("switches tabs without asking: the edits stay in the form", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    renderEditor("environments");
    await addUrl();
    await userEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(await screen.findByLabelText("Local path")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
  });
});
