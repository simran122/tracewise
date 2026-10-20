import { z } from "zod";
import { RUN_PHASES, SPECIALIST_NAMES } from "../constants.js";
import { FIX_OUTCOMES } from "./fix.js";
import { CONFIDENCE_LEVELS } from "../constants.js";
import { codeLocationSchema, likelyCauseSchema, rcaReportSchema } from "./rca.js";
import { SOURCE_CHECK_OUTCOMES, sourceHealthSchema } from "./source-health.js";

/** Wire format of run events: stored in SQLite, streamed over SSE, rendered by the UI. One schema for all (DRY). */

export const runStatusSchema = z.enum([
  "queued",
  "awaitingSandboxChoice",
  "awaitingSourceCheck",
  "triage",
  "repoInvestigation",
  "rcaSynthesis",
  "fixing",
  "awaitingApproval",
  "awaitingUserReply",
  "pausedForUsageLimit",
  "succeeded",
  "failed",
  "stopped",
  "timedOut",
]);

const base = {
  runId: z.string(),
  at: z.string(),
  phase: z.enum([...RUN_PHASES, "run"]),
  repoId: z.string().optional(),
};

const usageWindow = z.strictObject({ utilization: z.number(), resetsAt: z.string() }).nullable();

const participantSchema = z.strictObject({
  role: z.enum(["lead", "specialist", "user"]),
  agent: z.string(),
  repoId: z.string().nullable(),
});

/** What an approval is for: a tool call, a Jira write drafted for you (PLAN §9.3), or the Lead's RCA revision. */
export const APPROVAL_KINDS = ["tool", "jiraComment", "jiraTransition", "rcaRevision"] as const;

export const approvalDecisionSchema = z.enum(["approved", "denied", "expired"]);

/** How one of the Lead's answers to you ended: "interrupted" when the app stopped while it was answering. */
export const LEAD_TURN_ENDS = ["answered", "stopped", "failed", "interrupted"] as const;
export type LeadTurnEnd = (typeof LEAD_TURN_ENDS)[number];

/** Who decided an approval. "auto": approved without asking because the run is in Auto mode. */
export const DECISION_CHANNELS = ["dashboard", "slack", "timeout", "system", "auto"] as const;
export const decisionChannelSchema = z.enum(DECISION_CHANNELS);

export const runEventDtoSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("status"), status: runStatusSchema }),
  z.strictObject({
    ...base,
    type: z.literal("sessionStarted"),
    sessionId: z.string(),
    model: z.string(),
    cwd: z.string(),
  }),
  z.strictObject({ ...base, type: z.literal("agentText"), text: z.string() }),
  z.strictObject({
    ...base,
    type: z.literal("toolCall"),
    toolUseId: z.string(),
    toolName: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ...base,
    type: z.literal("toolResult"),
    toolUseId: z.string(),
    isError: z.boolean(),
    summary: z.string(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("permissionDenied"),
    toolName: z.string(),
    toolUseId: z.string(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("usage"),
    status: z.string(),
    resetsAt: z.string().nullable(),
    fiveHour: usageWindow,
    sevenDay: usageWindow,
  }),
  z.strictObject({
    ...base,
    type: z.literal("sessionCompleted"),
    sessionId: z.string(),
    numTurns: z.number(),
    isError: z.boolean(),
    durationMs: z.number(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("investigationStarted"),
    specialist: z.enum(SPECIALIST_NAMES),
    focus: z.string(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("investigationCompleted"),
    summary: z.string(),
    /** What the specialist concluded; missing on events stored before 2026-10-17. */
    rootCause: codeLocationSchema.nullable().optional(),
    confidence: z.enum(CONFIDENCE_LEVELS).optional(),
  }),
  /** The Lead starts answering your message (it may have waited for an earlier answer): "Thinking…" shows. */
  z.strictObject({ ...base, type: z.literal("leadTurnStarted") }),
  z.strictObject({ ...base, type: z.literal("leadTurnEnded"), reason: z.enum(LEAD_TURN_ENDS) }),
  /** Triage's best guess at the root cause, shown at once while specialists verify it. */
  z.strictObject({ ...base, type: z.literal("likelyCause"), cause: likelyCauseSchema }),
  z.strictObject({ ...base, type: z.literal("investigationFailed"), reason: z.string() }),
  z.strictObject({ ...base, type: z.literal("rcaReady"), report: rcaReportSchema }),
  z.strictObject({ ...base, type: z.literal("fixStarted"), specialist: z.enum(SPECIALIST_NAMES) }),
  z.strictObject({
    ...base,
    type: z.literal("fixFinished"),
    outcome: z.enum(FIX_OUTCOMES),
    summary: z.string(),
    filesChanged: z.number().int().min(0),
  }),
  z.strictObject({ ...base, type: z.literal("runFailed"), reason: z.string() }),
  z.strictObject({ ...base, type: z.literal("titled"), title: z.string() }),
  z.strictObject({
    ...base,
    type: z.literal("approvalRequested"),
    approvalId: z.string(),
    toolName: z.string(),
    input: z.record(z.string(), z.unknown()),
    reason: z.string(),
    /** Missing on events stored before it was recorded (2026-10-17); null when the CLI gave none. */
    toolUseId: z.string().nullable().optional(),
    /** A tool call or a Jira draft (PLAN §9.3). Missing on events stored before Jira drafts: a tool call. */
    kind: z.enum(APPROVAL_KINDS).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("approvalResolved"),
    approvalId: z.string(),
    decision: approvalDecisionSchema,
    note: z.string().nullable(),
    /** Missing on events stored before it was recorded (2026-10-17). */
    via: decisionChannelSchema.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("agentMessage"),
    from: participantSchema,
    to: participantSchema,
    text: z.string(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("sandboxChoiceRequested"),
    preselected: z.boolean(),
    recommended: z.boolean(),
    reason: z.string(),
  }),
  /** An approved Jira action was sent, or failed with why (Send again on the approval). */
  z.strictObject({
    ...base,
    type: z.literal("jiraActionFinished"),
    approvalId: z.string(),
    issueKey: z.string(),
    outcome: z.enum(["sent", "failed"]),
    detail: z.string().nullable(),
  }),
  /** "Can't reach: …" before triage (Retry / Continue without); a retry that still fails asks again. */
  z.strictObject({
    ...base,
    type: z.literal("sourceCheckRequested"),
    sources: z.array(sourceHealthSchema),
    /** Auto mode: when the run continues without them by itself; null in Manual (it waits for you). */
    autoContinueAt: z.string().nullable(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("sourceCheckAnswered"),
    outcome: z.enum(SOURCE_CHECK_OUTCOMES),
    /** The sources the run goes on without. */
    unavailable: z.array(z.string()),
  }),
  /** A Lead note its agent never read before its lane or the run ended (repoId: the agent's lane). */
  z.strictObject({ ...base, type: z.literal("leadNoteUndelivered"), message: z.string() }),
  z.strictObject({
    ...base,
    type: z.literal("sandboxChosen"),
    enabled: z.boolean(),
    via: z.enum(["dashboard", "slack"]),
  }),
]);

export const storedRunEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  event: runEventDtoSchema,
});

export type RunStatusDto = z.infer<typeof runStatusSchema>;
export type RunEventDto = z.infer<typeof runEventDtoSchema>;
export type StoredRunEvent = z.infer<typeof storedRunEventSchema>;
/**
 * An agent's message while it's still being written (CLI partial messages): the text so far, pushed live and never
 * stored. The finished message arrives as an `agentText` event; an empty text clears the draft.
 */
export const textDraftSchema = z.strictObject({
  runId: z.string(),
  phase: z.enum([...RUN_PHASES, "run"]),
  repoId: z.string().optional(),
  text: z.string(),
});

export type TextDraft = z.infer<typeof textDraftSchema>;

/**
 * The live stream (`GET /api/stream`): one per browser. `ready` names it, so runs can be added to it
 * (`PUT /api/stream/:streamId/runs/:runId`) and removed (`DELETE …`) without reconnecting.
 */
export const liveStreamReadySchema = z.strictObject({ streamId: z.string().min(1) });

/** Adds a run to a live stream: its stored events after `after` are replayed first (per-run resume). */
export const liveRunSubscriptionSchema = z.strictObject({ after: z.number().int().min(0) });

/** "This run changed": lists, the overview and the approvals inbox refresh. Never carries event contents. */
export const listChangeSchema = z.strictObject({ runId: z.string(), type: z.string() });

export type ListChange = z.infer<typeof listChangeSchema>;

export type ApprovalDecisionDto = z.infer<typeof approvalDecisionSchema>;
