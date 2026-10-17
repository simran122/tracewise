import { z } from "zod";

/**
 * Tolerant schemas for the subset of Claude Code stream-json we consume (recorded in docs/spikes.md #1).
 * Loose objects: new fields from future CLI versions are ignored, not fatal.
 */

export const textBlockSchema = z.looseObject({ type: z.literal("text"), text: z.string() });

export const toolUseBlockSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});

const toolResultContentSchema = z.union([
  z.string(),
  z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
]);

export const toolResultBlockSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  is_error: z.boolean().nullish(),
  content: toolResultContentSchema.optional(),
});

export const systemInitMessageSchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("init"),
  session_id: z.string(),
  model: z.string(),
  cwd: z.string(),
  mcp_servers: z.array(z.looseObject({ name: z.string(), status: z.string() })).default([]),
});

export const assistantMessageSchema = z.looseObject({
  type: z.literal("assistant"),
  session_id: z.string(),
  /** Set on a synthetic message when the API call failed (e.g. "authentication_failed", "rate_limit"). */
  error: z.string().optional(),
  message: z.looseObject({ content: z.array(z.unknown()) }),
});

export const userMessageSchema = z.looseObject({
  type: z.literal("user"),
  session_id: z.string(),
  message: z.looseObject({ content: z.union([z.string(), z.array(z.unknown())]) }),
});

const usageWindowSchema = z.looseObject({ utilization: z.number(), resetsAt: z.number() });

export const rateLimitEventSchema = z.looseObject({
  type: z.literal("rate_limit_event"),
  rate_limit_info: z.looseObject({
    status: z.string(),
    resetsAt: z.number().optional(),
    unifiedWindows: z
      .looseObject({ five_hour: usageWindowSchema.optional(), seven_day: usageWindowSchema.optional() })
      .optional(),
  }),
});

export const resultMessageSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  session_id: z.string(),
  is_error: z.boolean(),
  num_turns: z.number().int(),
  duration_ms: z.number(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  permission_denials: z.array(z.looseObject({ tool_name: z.string(), tool_use_id: z.string() })).default([]),
  terminal_reason: z.string().optional(),
});

/** `--include-partial-messages`: Anthropic stream events, of which we read text blocks and their deltas. */
export const streamEventSchema = z.looseObject({
  type: z.literal("stream_event"),
  event: z.looseObject({
    type: z.string(),
    content_block: z.looseObject({ type: z.string() }).optional(),
    delta: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
  }),
});

export const messageEnvelopeSchema = z.looseObject({ type: z.string() });

export type ToolResultContent = z.infer<typeof toolResultContentSchema>;
