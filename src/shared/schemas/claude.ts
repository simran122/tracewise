import { z } from "zod";

/** Whether Claude Code can run on your subscription (PLAN §10b). */
export const CLAUDE_AUTH_STATES = ["connected", "signedOut", "notSubscription", "unavailable"] as const;

export type ClaudeAuthState = (typeof CLAUDE_AUTH_STATES)[number];

export const claudeStatusSchema = z.strictObject({
  state: z.enum(CLAUDE_AUTH_STATES),
  /** One line for the dashboard: what's wrong and how to fix it. */
  message: z.string(),
  email: z.string().nullable(),
  /** Subscription type as the CLI reports it (e.g. "max", "team"). */
  plan: z.string().nullable(),
  checkedAt: z.iso.datetime(),
});

export type ClaudeStatus = z.infer<typeof claudeStatusSchema>;
