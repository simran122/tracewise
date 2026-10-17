import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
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

const renderEditor = (): void => {
  const root = createRootRoute();
  const editor = createRoute({
    getParentRoute: () => root,
    path: "/projects/$projectId",
    validateSearch: (search) => projectSearchSchema.parse(search),
    component: ProjectEditorPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([editor]),
    history: createMemoryHistory({ initialEntries: ["/projects/sample-shop?tab=general"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
};

describe("ProjectEditorPage", () => {
  it("loads every stored field of a saved project, the Jira key included", async () => {
    server.use(http.get("/api/projects", () => HttpResponse.json([PROJECT])));
    renderEditor();
    expect(await screen.findByDisplayValue("Sample Shop")).toBeInTheDocument();
    expect(screen.getByLabelText("Jira project key")).toHaveValue("SHOP");
    expect(screen.getByLabelText("Local path")).toHaveValue("/repos/shop-web");
  });
});
