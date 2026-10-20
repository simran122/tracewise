import type { FixOutcome, RepoFix } from "../../shared/schemas/fix.js";
import { type RcaReport, codeChanges } from "../../shared/schemas/rca.js";

/** Marks verification lines that came from a fix, so a later fix of the same repo replaces them. */
const checkPrefix = (repoId: string): string => `Fix check (${repoId}): `;

const LANDED: ReadonlySet<FixOutcome> = new Set(["applied", "partial"]);
/** A repo whose fix is done: changed and passing, or its agent found the code already right. */
const DONE: ReadonlySet<FixOutcome> = new Set(["applied", "notNeeded"]);

const checkLines = (fix: RepoFix): string[] => [
  ...fix.checks.map(
    (c) => `${checkPrefix(fix.repoId)}${c.passed ? "passed" : "FAILED"} ${c.command} — ${c.summary}`,
  ),
  ...(fix.uiVerification
    ? [
        `${checkPrefix(fix.repoId)}page ${fix.uiVerification.url}: console errors ${String(fix.uiVerification.consoleErrorsBefore)} → ${String(fix.uiVerification.consoleErrorsAfter)} — ${fix.uiVerification.notes}`,
      ]
    : []),
];

/**
 * The RCA after a fix phase (backlog 38u), merged in code so it can't drift from the reports: each fixed repo's
 * change gets git's diff and the agent's summary, the checks become verification lines, and the status says
 * whether everything landed. Repos that weren't fixed keep their proposed change.
 */
export const mergeFixes = (rca: RcaReport, fixes: readonly RepoFix[]): RcaReport => {
  const landed = fixes.filter((fix) => LANDED.has(fix.outcome));
  const byRepo = new Map(landed.map((fix) => [fix.repoId, fix]));
  const changes = rca.fix.changes.map((change) => {
    const fix = byRepo.get(change.repoId);
    if (!fix) return change;
    return {
      repoId: change.repoId,
      kind: change.kind,
      description: fix.summary,
      ...(fix.diff ? { diff: fix.diff } : {}),
    };
  });
  const fixedRepos = new Set(fixes.map((fix) => fix.repoId));
  const verification = [
    ...rca.fix.verification.filter(
      (line) => ![...fixedRepos].some((repo) => line.startsWith(checkPrefix(repo))),
    ),
    ...fixes.flatMap(checkLines),
  ];
  // Only code changes are applied; operational and "no change" entries never hold the status at "partial", and
  // neither does a repo whose agent found nothing to change (run 97dbc07c: applied + notNeeded read "partial").
  const outcomes = new Map(fixes.map((fix) => [fix.repoId, fix.outcome]));
  const allDone = codeChanges(rca).every((change) => DONE.has(outcomes.get(change.repoId) ?? "failed"));
  const status = landed.length === 0 ? rca.fix.status : allDone ? "applied" : "partial";
  return { ...rca, fix: { status, changes, verification } };
};
