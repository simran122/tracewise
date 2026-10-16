import { z } from "zod";
import { ENVIRONMENT_KINDS, RUN_MODES, RUN_PHASES, SPECIALIST_NAMES } from "../constants.js";
import { runBriefSchema } from "./brief.js";
import { runStatusSchema } from "./events.js";
import { rcaReportSchema, repoFindingsSchema, triagePlanSchema } from "./rca.js";

/** HTTP API contracts, shared by the server (validation) and the web app (types). */

export const startRunRequestSchema = z.strictObject({
  projectId: z.string().min(1),
  environment: z.enum(ENVIRONMENT_KINDS),
  problem: z.string().trim().min(1).max(20_000),
  mode: z.enum(RUN_MODES).default("approve"),
  model: z.string().min(1).optional(),
  sandbox: z.boolean().default(false),
  pinnedSpecialist: z.enum(SPECIALIST_NAMES).optional(),
});

export const runSummarySchema = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  mode: z.enum(RUN_MODES),
  model: z.string(),
  problem: z.string(),
  status: runStatusSchema,
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const investigationDtoSchema = z.strictObject({
  repoId: z.string(),
  specialist: z.enum(SPECIALIST_NAMES),
  focus: z.string(),
  status: z.enum(["pending", "running", "completed", "failed"]),
  sessionId: z.string().nullable(),
  findings: repoFindingsSchema.nullable(),
  failure: z.string().nullable(),
});

export const runDetailSchema = runSummarySchema.extend({
  sandbox: z.boolean(),
  triage: triagePlanSchema.nullable(),
  rca: rcaReportSchema.nullable(),
  brief: runBriefSchema.nullable(),
  failure: z.string().nullable(),
  investigations: z.array(investigationDtoSchema),
});

export const approvalDtoSchema = z.strictObject({
  id: z.string(),
  runId: z.string(),
  kind: z.enum(["tool", "jiraComment", "jiraTransition"]),
  source: z.strictObject({ phase: z.enum([...RUN_PHASES, "run"]), repoId: z.string().optional() }),
  toolName: z.string(),
  input: z.record(z.string(), z.unknown()),
  reason: z.string(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  decidedVia: z.enum(["dashboard", "slack", "timeout", "system"]).nullable(),
  note: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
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

export const errorResponseSchema = z.strictObject({ error: z.string(), code: z.string() });

export type StartRunRequest = z.infer<typeof startRunRequestSchema>;
export type RunSummary = z.infer<typeof runSummarySchema>;
export type InvestigationDto = z.infer<typeof investigationDtoSchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type ApprovalDto = z.infer<typeof approvalDtoSchema>;
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;
export type PermissionPrompt = z.infer<typeof permissionPromptSchema>;
