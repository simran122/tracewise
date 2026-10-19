import { APP_NAME } from "../../shared/constants.js";
import type { QueryClient } from "@tanstack/react-query";
import { queryClient } from "./query-client.js";
import {
  type ErrorComponentProps,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from "@tanstack/react-router";
import type { ReactElement } from "react";
import { errorText } from "../shared/api/http.js";
import { Button } from "../shared/ui/Button.js";
import { EmptyState } from "../shared/ui/Panel.js";
import { Icon } from "../shared/ui/Icon.js";
import { memorySearchSchema, projectSearchSchema, runSearchSchema } from "./routes.js";
import { Shell } from "./Shell.js";

interface RouterContext {
  readonly queryClient: QueryClient;
}

const RouteError = ({ error, reset }: ErrorComponentProps): ReactElement => (
  <div className="page-body">
    <EmptyState
      title="This page could not load"
      art={<Icon name="triangle-alert" size={28} />}
      action={
        <Button icon="refresh-cw" onClick={reset}>
          Try again
        </Button>
      }
    >
      {errorText(error)}
    </EmptyState>
  </div>
);

const PagePending = (): ReactElement => (
  <div className="loading" role="status">
    <Icon name="loader-circle" className="spin" /> Loading…
  </div>
);

const NotFound = (): ReactElement => (
  <div className="page-body">
    <EmptyState title="Nothing here" art={<Icon name="search" size={28} />}>
      This address doesn't match a page in {APP_NAME}.
    </EmptyState>
  </div>
);

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Shell,
  errorComponent: RouteError,
  notFoundComponent: NotFound,
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: lazyRouteComponent(() => import("../features/overview/OverviewPage.js"), "OverviewPage"),
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  component: lazyRouteComponent(() => import("../features/runs/RunsLayout.js"), "RunsLayout"),
});

const runsIndexRoute = createRoute({
  getParentRoute: () => runsRoute,
  path: "/",
  component: lazyRouteComponent(() => import("../features/runs/RunsLayout.js"), "RunsIndex"),
});

const runRoute = createRoute({
  getParentRoute: () => runsRoute,
  path: "$runId",
  validateSearch: (search) => runSearchSchema.parse(search),
  component: lazyRouteComponent(() => import("../features/runs/RunPage.js"), "RunPage"),
});

const approvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/approvals",
  component: lazyRouteComponent(() => import("../features/approvals/ApprovalsPage.js"), "ApprovalsPage"),
});

const myWorkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/my-work",
  component: lazyRouteComponent(() => import("../features/jira/MyWorkPage.js"), "MyWorkPage"),
});

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  component: lazyRouteComponent(() => import("../features/projects/ProjectsPage.js"), "ProjectsPage"),
});

const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$projectId",
  validateSearch: (search) => projectSearchSchema.parse(search),
  component: lazyRouteComponent(
    () => import("../features/projects/ProjectEditorPage.js"),
    "ProjectEditorPage",
  ),
});

const memoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/memory",
  validateSearch: (search) => memorySearchSchema.parse(search),
  component: lazyRouteComponent(() => import("../features/memory/MemoryPage.js"), "MemoryPage"),
});

const skillsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/skills",
  component: lazyRouteComponent(() => import("../features/skills/SkillsPage.js"), "SkillsPage"),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: lazyRouteComponent(() => import("../features/settings/SettingsPage.js"), "SettingsPage"),
});

const routeTree = rootRoute.addChildren([
  overviewRoute,
  runsRoute.addChildren([runsIndexRoute, runRoute]),
  approvalsRoute,
  myWorkRoute,
  projectsRoute,
  projectRoute,
  memoryRoute,
  skillsRoute,
  settingsRoute,
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPendingComponent: PagePending,
  defaultErrorComponent: RouteError,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
