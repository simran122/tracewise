import type { RunSummary } from "../../../shared/schemas/api.js";

/** The RCA title once known, else the first line of the problem. */
export const runTitle = (run: Pick<RunSummary, "title" | "problem">): string =>
  run.title ?? (run.problem.split("\n")[0] ?? run.problem).slice(0, 120);
