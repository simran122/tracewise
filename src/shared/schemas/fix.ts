import { z } from "zod";
import { TEXT_LIMITS } from "../constants.js";

/**
 * Code fixes (PLAN §10d): after the RCA, each repo's specialist applies its fix and returns a `FixReport` via
 * `claude --json-schema`. The diff is never the agent's word: the app reads it from git (see RepoChanges).
 */

const text = z.string().min(1).max(TEXT_LIMITS.freeText);

export const FIX_OUTCOMES = ["applied", "partial", "failed", "notNeeded"] as const;
export type FixOutcome = (typeof FIX_OUTCOMES)[number];

/** How an outcome reads in a sentence ("1 applied, 1 not needed"). */
export const FIX_OUTCOME_LABEL: Readonly<Record<FixOutcome, string>> = {
  applied: "applied",
  partial: "partial",
  failed: "failed",
  notNeeded: "not needed",
};

/** The fix phase's per-repo outcomes counted, in a fixed order: "1 applied, 1 not needed"; "no repo reported". */
export const fixOutcomeCounts = (outcomes: readonly FixOutcome[]): string =>
  FIX_OUTCOMES.flatMap((outcome) => {
    const count = outcomes.filter((o) => o === outcome).length;
    return count > 0 ? [`${String(count)} ${FIX_OUTCOME_LABEL[outcome]}`] : [];
  }).join(", ") || "no repo reported";

export const fixCheckSchema = z.strictObject({
  kind: z.enum(["test", "lint", "typecheck", "build", "other"]),
  command: z.string().min(1).max(500).describe("The exact command you ran, e.g. npm test"),
  passed: z.boolean(),
  summary: text.describe("What it reported, e.g. '48 passed' or the first failure"),
});

/** What the fix agent returns. */
export const fixReportSchema = z.strictObject({
  repoId: z.string().min(1),
  outcome: z
    .enum(FIX_OUTCOMES)
    .describe("applied: fixed and checks pass · partial: fixed, something still fails · failed · notNeeded"),
  summary: text.describe("What you changed and why, in two or three sentences"),
  checks: z.array(fixCheckSchema).max(10).describe("The repo's own tests, lint, typecheck and build"),
  uiVerification: z
    .strictObject({
      url: z.string().min(1).max(500),
      consoleErrorsBefore: z.number().int().min(0),
      consoleErrorsAfter: z.number().int().min(0),
      notes: text,
    })
    .nullable()
    .describe("Frontend fixes: the page re-checked in the browser; null when there was nothing to check"),
  machineActions: z.array(text).max(10).describe("Fix actions you ran (server_fix, k8s_fix), if any"),
  rollback: z.array(text).min(1).max(10).describe("How to undo this fix"),
  risks: z.array(text).max(10),
  // Defaults keep fixes stored before these fields readable.
  preExistingFailures: z
    .array(text)
    .max(10)
    .default([])
    .describe(
      "Checks that already failed at HEAD before your change (from your baseline), with why, e.g. 'npm test: needs Redis on localhost:6379 (environment)'",
    ),
  remaining: z
    .array(text)
    .max(10)
    .default([])
    .describe("What is still left to do when you stopped before finishing; empty when done"),
});

export const MAX_FIX_DIFF_CHARS = 40_000;

/** A finished fix as stored and shown: the agent's report plus what git says changed. */
export const repoFixSchema = fixReportSchema.extend({
  /** `git diff` against the snapshot taken before the fix (null: not a git repository). */
  diff: z.string().nullable(),
  filesChanged: z.array(z.string()),
  finishedAt: z.string(),
});

export type FixCheck = z.infer<typeof fixCheckSchema>;
export type FixReport = z.infer<typeof fixReportSchema>;
export type RepoFix = z.infer<typeof repoFixSchema>;
