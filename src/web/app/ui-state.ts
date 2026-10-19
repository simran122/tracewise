import { Store } from "../shared/lib/store.js";

/** App-wide UI state that isn't server data: the project filter and the New run dialog. */
export const ALL_PROJECTS = "all";

const FILTER_KEY = "debug-agent.project";

const readFilter = (): string => {
  try {
    return localStorage.getItem(FILTER_KEY) ?? ALL_PROJECTS;
  } catch {
    return ALL_PROJECTS;
  }
};

export const projectFilter = new Store<string>(readFilter());

export const setProjectFilter = (projectId: string): void => {
  projectFilter.set(projectId);
  try {
    localStorage.setItem(FILTER_KEY, projectId);
  } catch {
    // Storage blocked: the filter still applies for this session.
  }
};

/** Opening a run of another project switches the picker to it ("All projects" already shows every run). */
export const followProject = (projectId: string): void => {
  const current = projectFilter.get();
  if (current !== ALL_PROJECTS && current !== projectId) setProjectFilter(projectId);
};

/** Where a run is being started from, carried into the request so the run records its origin (e.g. a Jira ticket). */
export interface RunTriggerRef {
  readonly kind: "jira" | "pipeline" | "slack";
  readonly reference: string;
}

export interface NewRunRequest {
  readonly open: boolean;
  readonly problem?: string;
  /** Pre-selected project (e.g. resolved from a Jira ticket's project key). */
  readonly projectId?: string;
  readonly trigger?: RunTriggerRef;
}

export const newRunDialog = new Store<NewRunRequest>({ open: false });

export const openNewRun = (problem?: string): void => {
  newRunDialog.set(problem === undefined ? { open: true } : { open: true, problem });
};

/** "Debug this" on a Jira ticket: open the New run dialog pre-filled and tagged with the ticket. */
export const openRunFromTicket = (prep: {
  readonly projectId: string;
  readonly problem: string;
  readonly ticketKey: string;
}): void => {
  newRunDialog.set({
    open: true,
    problem: prep.problem,
    projectId: prep.projectId,
    trigger: { kind: "jira", reference: prep.ticketKey },
  });
};

export const closeNewRun = (): void => {
  newRunDialog.set({ open: false });
};

const RAIL_KEY = "debug-agent.rail-collapsed";

const readRailCollapsed = (): boolean => {
  try {
    return localStorage.getItem(RAIL_KEY) === "1";
  } catch {
    return false;
  }
};

/** The sidebar shown as icons only (desktop). Remembered on this browser. */
export const railCollapsed = new Store<boolean>(readRailCollapsed());

export const toggleRail = (): void => {
  const next = !railCollapsed.get();
  railCollapsed.set(next);
  try {
    localStorage.setItem(RAIL_KEY, next ? "1" : "0");
  } catch {
    // Storage blocked: it still applies for this session.
  }
};
