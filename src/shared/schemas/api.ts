import { z } from "zod";
import {
  EFFORT_LEVELS,
  ENVIRONMENT_KINDS,
  RUN_MODES,
  RUN_PHASES,
  SPECIALIST_NAMES,
  TRIGGER_KINDS,
} from "../constants.js";
import { repoFixSchema } from "./fix.js";
import { runBriefSchema } from "./brief.js";
import { APPROVAL_KINDS, decisionChannelSchema, runStatusSchema } from "./events.js";
import { jiraActionStatusSchema } from "./jira-actions.js";
import { rcaReportSchema, repoFindingsSchema, triagePlanSchema } from "./rca.js";

/** HTTP API contracts, shared by the server (validation) and the web app (types). */

export const startRunRequestSchema = z.strictObject({
  projectId: z.string().min(1),
  environment: z.enum(ENVIRONMENT_KINDS),
  problem: z.string().trim().min(1).max(20_000),
  mode: z.enum(RUN_MODES).optional(),
  model: z.enum(["opus", "sonnet"]).optional(),
  sandbox: z.boolean().optional(),
  pinnedSpecialist: z.enum(SPECIALIST_NAMES).optional(),
  /** Where the run was started from; defaults to the dashboard. `triggerReference` is the Jira key, … */
  triggerKind: z.enum(TRIGGER_KINDS).optional(),
  triggerReference: z.string().trim().max(200).optional(),
});

/** What "Debug this" on a Jira ticket resolves to: a Tracewise project and a pre-filled problem for the New run dialog. */
export const jiraRunPrepSchema = z.strictObject({
  projectId: z.string(),
  ticketKey: z.string(),
  problem: z.string(),
});
export type JiraRunPrep = z.infer<typeof jiraRunPrepSchema>;

/** `/mode manual|auto` on a run (PLAN §9.6). */
export const changeModeRequestSchema = z.strictObject({ mode: z.enum(RUN_MODES) });

export const runSummarySchema = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  mode: z.enum(RUN_MODES),
  model: z.string(),
  effort: z.enum(EFFORT_LEVELS).nullable(),
  problem: z.string(),
  status: runStatusSchema,
  trigger: z.enum(TRIGGER_KINDS),
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** History filters for GET /api/runs. `status` is a comma-separated list, e.g. `failed,stopped,timedOut`. */
export const runListQuerySchema = z.strictObject({
  projectId: z.string().optional(),
  environment: z.enum(ENVIRONMENT_KINDS).optional(),
  trigger: z.enum(TRIGGER_KINDS).optional(),
  status: z
    .string()
    .transform((value) => value.split(",").filter(Boolean))
    .pipe(z.array(runStatusSchema).min(1))
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const investigationDtoSchema = z.strictObject({
  repoId: z.string(),
  specialist: z.enum(SPECIALIST_NAMES),
  focus: z.string(),
  status: z.enum(["pending", "running", "completed", "failed"]),
  sessionId: z.string().nullable(),
  findings: repoFindingsSchema.nullable(),
  failure: z.string().nullable(),
  /** The latest fix applied in this repo (PLAN §10d). */
  fix: repoFixSchema.nullable(),
});

export const runDetailSchema = runSummarySchema.extend({
  sandbox: z.boolean(),
  /** What the run was started from, e.g. the Jira key for a Jira-triggered run. */
  triggerReference: z.string().nullable(),
  triage: triagePlanSchema.nullable(),
  rca: rcaReportSchema.nullable(),
  brief: runBriefSchema.nullable(),
  failure: z.string().nullable(),
  investigations: z.array(investigationDtoSchema),
});

export const approvalDtoSchema = z.strictObject({
  id: z.string(),
  runId: z.string(),
  kind: z.enum(APPROVAL_KINDS),
  source: z.strictObject({ phase: z.enum([...RUN_PHASES, "run"]), repoId: z.string().optional() }),
  toolName: z.string(),
  input: z.record(z.string(), z.unknown()),
  reason: z.string(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  decidedVia: decisionChannelSchema.nullable(),
  note: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  /** Jira drafts only: where the approved write stands (PLAN §9.3). */
  jiraAction: jiraActionStatusSchema.optional(),
});

export const decisionRequestSchema = z.strictObject({
  approve: z.boolean(),
  note: z.string().trim().max(2000).optional(),
});

export const permissionPromptSchema = z.strictObject({
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  toolUseId: z.string().nullable(),
});

export const chatMessageRequestSchema = z.strictObject({ text: z.string().trim().min(1).max(8000) });

export const sandboxChoiceRequestSchema = z.strictObject({ enabled: z.boolean() });

/** One repo Fix it will edit, and where it stands, so your own uncommitted or unpushed work is never a surprise. */
export const fixPreviewRepoSchema = z.strictObject({
  repoId: z.string(),
  /** False: not a git repository (no branch, no diff to show afterwards). */
  git: z.boolean(),
  branch: z.string().nullable(),
  uncommitted: z.number().int().min(0),
  /** Commits not pushed to the branch's upstream; null without an upstream. */
  unpushed: z.number().int().min(0).nullable(),
});

/** What Fix it will do (`GET /api/runs/:id/fix`): the repos it edits; refused with the reason when it can't run. */
export const fixPreviewSchema = z.strictObject({ repos: z.array(fixPreviewRepoSchema) });

export const HEALTH_NOTICE_KINDS = ["crash"] as const;
export const healthNoticeSchema = z.strictObject({
  id: z.number(),
  kind: z.enum(HEALTH_NOTICE_KINDS),
  detail: z.string(),
  createdAt: z.string(),
});

export const errorResponseSchema = z.strictObject({
  error: z.string(),
  code: z.string(),
  /** Validation problems by input (e.g. { name: "Give it a name" }), for showing under each field. */
  fields: z.record(z.string(), z.string()).optional(),
});

export type ErrorResponse = z.infer<typeof errorResponseSchema>;
export type StartRunRequest = z.infer<typeof startRunRequestSchema>;
export type RunListQuery = z.infer<typeof runListQuerySchema>;
export type RunSummary = z.infer<typeof runSummarySchema>;
export type InvestigationDto = z.infer<typeof investigationDtoSchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type ApprovalDto = z.infer<typeof approvalDtoSchema>;
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;
export type PermissionPrompt = z.infer<typeof permissionPromptSchema>;
export type SandboxChoiceRequest = z.infer<typeof sandboxChoiceRequestSchema>;
export type FixPreview = z.infer<typeof fixPreviewSchema>;
export type FixPreviewRepo = z.infer<typeof fixPreviewRepoSchema>;
export type ChatMessageRequest = z.infer<typeof chatMessageRequestSchema>;
export type HealthNotice = z.infer<typeof healthNoticeSchema>;
