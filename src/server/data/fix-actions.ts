import type { EnvironmentKind } from "../../shared/constants.js";
import type { Clock } from "../core/system.js";

/**
 * Fix actions (PLAN §10d): data tools that change a machine. They exist on local, dev and staging only, and each
 * call runs only after the user approves the exact command. Three walls: the permission chain refuses them in
 * production and investigation runs and asks otherwise; the data tool service runs one only against a matching
 * approval it consumes; and it refuses production again on its own.
 */

/** What the user sees before approving. */
export interface FixPreview {
  /** E.g. "Restart container shop-api on web-1". */
  readonly action: string;
  /** The exact command or API call. */
  readonly command: string;
  /** How to roll it back, or why there's nothing to roll back. */
  readonly undo: string;
}

export const previewText = (preview: FixPreview): string =>
  `${preview.action}: ${preview.command}. Undo: ${preview.undo}`;

/**
 * Approved actions: data tools that run only against the user's yes to the exact call. A fix action changes a
 * machine; an app call uses one of the project's app credentials.
 */
export type ApprovedActionKind = "machineFix" | "appCredential";

/**
 * How an approved action is decided in one environment: refused outright; asked every time, in Manual and Auto alike
 * (the approval text starts with `marker`); or asked in Manual and approved on the record in Auto.
 */
export type ActionVerdict =
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "askAlways"; readonly marker: string }
  | { readonly kind: "askInManualAutoApprove" };

const ASK_IN_MANUAL: ActionVerdict = { kind: "askInManualAutoApprove" };

interface ApprovedActionPolicy {
  /** The verdict per environment; one not listed asks in Manual and is approved on the record in Auto. */
  readonly environments: Partial<Readonly<Record<EnvironmentKind, ActionVerdict>>>;
  /** The audit log command prefix (`fix:server_fix`). */
  readonly audit: string;
  /** A fix's short output is kept in the audit log; an app's response body (its data) is not. */
  readonly auditsResult: boolean;
}

/**
 * The one policy point for approved actions: the permission chain and the data tool service both read it.
 * Production is read-only, with one deliberate exception (the user's decision, 2026-10-20): an app call there asks
 * the user every time, even in Auto.
 */
const APPROVED_ACTION_POLICIES: Readonly<Record<ApprovedActionKind, ApprovedActionPolicy>> = {
  machineFix: {
    environments: {
      production: {
        kind: "refuse",
        reason: "Production is read-only: put this fix in the RCA for the user to apply.",
      },
    },
    audit: "fix",
    auditsResult: true,
  },
  appCredential: {
    environments: { production: { kind: "askAlways", marker: "PRODUCTION" } },
    audit: "credential",
    auditsResult: false,
  },
};

export const approvedActionPolicy = (kind: ApprovedActionKind): ApprovedActionPolicy =>
  APPROVED_ACTION_POLICIES[kind];

/** How this kind of action is decided in this environment. */
export const actionVerdict = (kind: ApprovedActionKind, environment: EnvironmentKind): ActionVerdict =>
  APPROVED_ACTION_POLICIES[kind].environments[environment] ?? ASK_IN_MANUAL;

/** What the user approves: the preview, behind the verdict's marker when it has one ("PRODUCTION · …"). */
export const approvalText = (verdict: ActionVerdict, preview: FixPreview): string =>
  verdict.kind === "askAlways" ? `${verdict.marker} · ${previewText(preview)}` : previewText(preview);

/** The permission chain's view of the fix tools and confirmations (implemented by the data tool service). */
export interface FixActionCatalog {
  /** Any approved action: a fix action or an app call with a credential. */
  isFixAction(toolName: string): boolean;
  /** How this approved action is decided in this environment (see {@link actionVerdict}). */
  verdict(toolName: string, environment: EnvironmentKind): ActionVerdict;
  /** Throws when the arguments don't make a valid action. */
  preview(toolName: string, input: Readonly<Record<string, unknown>>): FixPreview;
  /** Changes to Tracewise's own settings that you confirm every time, in every environment and mode. */
  isConfirmation(toolName: string): boolean;
  /** The question to ask; throws when the arguments are invalid. */
  confirmation(toolName: string, input: Readonly<Record<string, unknown>>): string;
  /**
   * A confirmation whose effect is already in place for this project (e.g. the host is already approved): it runs
   * without asking again, so two agents don't both prompt for the same thing. False when it isn't, or on bad input.
   */
  confirmationSettled(toolName: string, input: Readonly<Record<string, unknown>>, projectId: string): boolean;
}

export interface FixApproval {
  readonly approvalId: string;
  /** Where the user approved it: "dashboard" or "slack". */
  readonly via: string;
}

/** A grant unused for this long is dropped: an approval is for now, not for later. */
const GRANT_TTL_MS = 10 * 60_000;

/** JSON with sorted keys, so the same arguments always give the same key. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

/** Approved fix actions waiting to run: each approval runs exactly the approved call, once. */
export class FixApprovals {
  private readonly grants = new Map<string, FixApproval & { readonly at: number }>();

  constructor(private readonly clock: Clock) {}

  grant(runId: string, toolName: string, input: unknown, approval: FixApproval): void {
    this.grants.set(this.key(runId, toolName, input), { ...approval, at: this.clock.now().getTime() });
  }

  /** The approval for exactly this call, consumed; null when there is none (or it expired). */
  take(runId: string, toolName: string, input: unknown): FixApproval | null {
    const key = this.key(runId, toolName, input);
    const grant = this.grants.get(key);
    if (!grant) return null;
    this.grants.delete(key);
    if (this.clock.now().getTime() - grant.at > GRANT_TTL_MS) return null;
    return { approvalId: grant.approvalId, via: grant.via };
  }

  private key(runId: string, toolName: string, input: unknown): string {
    return `${runId}\n${toolName}\n${canonical(input ?? {})}`;
  }
}
