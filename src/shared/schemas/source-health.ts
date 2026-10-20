import { z } from "zod";
import { DATA_SOURCE_KINDS } from "./data-source.js";

/**
 * Source reachability (P4d run 97dbc07c: a VPN that was off read as "the dev host refuses SSH"). A data source that
 * can't be reached is a precondition, never a finding: the run checks every source before triage, pauses to ask you
 * when one is unreachable, and records what it saw as facts in the brief.
 */

/** reachable: connected · unreachable: a network-level failure (refused, timed out, no route, no DNS) · failed: other. */
export const SOURCE_STATES = ["reachable", "unreachable", "failed"] as const;
export type SourceState = (typeof SOURCE_STATES)[number];

/** When it was seen: the pre-flight before triage, or a data tool call later in the run. */
export const SOURCE_SEEN = ["preflight", "midRun"] as const;

export const sourceHealthSchema = z.strictObject({
  sourceId: z.string(),
  name: z.string(),
  kind: z.enum(DATA_SOURCE_KINDS),
  state: z.enum(SOURCE_STATES),
  /** The error code for the record (ECONNREFUSED, SSH_HANDSHAKE_TIMEOUT…); null when reachable. */
  code: z.string().nullable(),
  /** "failed" only: what went wrong, redacted and short. */
  detail: z.string().nullable(),
  /** Your note on the source, e.g. "Needs WireGuard". */
  networkHint: z.string().nullable(),
  seen: z.enum(SOURCE_SEEN),
  /** You chose "Continue without" it. */
  skipped: z.boolean(),
});

export type SourceHealth = z.infer<typeof sourceHealthSchema>;

/** Your answer to "Can't reach …": test again, or go on without the unreachable sources. */
export const SOURCE_CHECK_ACTIONS = ["retry", "continue"] as const;
export type SourceCheckAction = (typeof SOURCE_CHECK_ACTIONS)[number];
export const sourceCheckRequestSchema = z.strictObject({ action: z.enum(SOURCE_CHECK_ACTIONS) });

/** How the question ended: everything reachable on a retry, you continued without, or Auto's wait ran out. */
export const SOURCE_CHECK_OUTCOMES = ["reachable", "continued", "timedOut"] as const;
export type SourceCheckOutcome = (typeof SOURCE_CHECK_OUTCOMES)[number];
