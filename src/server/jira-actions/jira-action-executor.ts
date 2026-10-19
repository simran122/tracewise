import { type JiraConnection, type JiraTicket, jiraKeySchema } from "../../shared/schemas/jira.js";
import {
  type JiraActionKind,
  type JiraActionState,
  jiraCommentPayloadSchema,
  jiraTransitionPayloadSchema,
  isJiraActionKind,
} from "../../shared/schemas/jira-actions.js";
import {
  AtlassianUnavailableError,
  JiraActionFailedError,
  NotFoundError,
  ValidationError,
  errorMessage,
} from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock } from "../core/system.js";
import { JiraActionFinished, type RunEvent } from "../domain/run/run-events.js";
import type { AtlassianSite } from "../integrations/atlassian-payloads.js";
import type { JiraGateway } from "../integrations/jira-gateway.js";
import { requireOwnTicket } from "../integrations/jira-ownership.js";
import type { JiraWriteTools } from "../integrations/jira-writer.js";
import { type JiraActionRecords, hashJiraPayload } from "./jira-drafts.js";

/** Approve sends a fresh draft; Send again (your click) retries one that failed. Nothing else sends. */
export type JiraSendTrigger = "approve" | "sendAgain";

const SENDS_FROM: Readonly<Record<JiraSendTrigger, JiraActionState>> = {
  approve: "drafted",
  sendAgain: "failed",
};

/** Why a claim was refused, by the state the action is really in. */
const NOT_SENDABLE: Readonly<Record<JiraActionState, string>> = {
  drafted: "This Jira update hasn't been sent yet: approve it first.",
  sending: "This Jira update is already being sent.",
  sent: "This Jira update was already sent.",
  failed: "This Jira update failed: use Send again.",
};

export interface JiraSendResult {
  readonly approvalId: string;
  readonly issueKey: string;
  /** "Already In Review" when nothing needed writing; null otherwise. */
  readonly detail: string | null;
}

interface SendContext {
  readonly input: Readonly<Record<string, unknown>>;
  readonly ticket: JiraTicket;
  readonly site: AtlassianSite;
  readonly writer: JiraWriteTools;
}

/** Strategy per kind: how one approved payload is written. Returns a note, or null. */
const SEND: Readonly<Record<JiraActionKind, (context: SendContext) => Promise<string | null>>> = {
  jiraComment: async ({ input, site, writer }) => {
    const payload = jiraCommentPayloadSchema.parse(input);
    await writer.addComment(site.cloudId, payload.issueKey, payload.body);
    return null;
  },
  jiraTransition: async ({ input, ticket, site, writer }) => {
    const payload = jiraTransitionPayloadSchema.parse(input);
    const target = payload.toStatus.toLowerCase();
    if (ticket.status.toLowerCase() === target) return `Already ${ticket.status}`;
    const transition = (await writer.transitions(site.cloudId, payload.issueKey)).find(
      (candidate) => candidate.toStatus.toLowerCase() === target,
    );
    if (!transition) {
      throw new JiraActionFailedError(`No '${payload.toStatus}' transition from '${ticket.status}'`);
    }
    await writer.transition(site.cloudId, payload.issueKey, transition.id);
    return null;
  },
};

export interface JiraActionExecutorDeps {
  readonly records: JiraActionRecords;
  /** Tracewise's own Atlassian login: connected, and granted Jira write. */
  readonly connection: { status(): Promise<JiraConnection> };
  /** The direct read gateway (the accountId comes from Jira's API, not a model). */
  readonly jira: JiraGateway;
  readonly site: () => Promise<AtlassianSite>;
  readonly writer: JiraWriteTools;
  readonly events: EventPublisher<RunEvent>;
  readonly clock: Clock;
}

const RUN_SOURCE = { phase: "run" } as const;

/**
 * Sends exactly one approved Jira payload through Tracewise's own Atlassian login (PLAN §9.3) — no model in the
 * path. It refuses unless the approval is a Jira draft you approved, its payload is the one you saw, and it isn't
 * sent or sending already (one conditional UPDATE, so a double click or a race writes once). Right before writing it
 * re-checks the login can write and the ticket is still yours. A failure is recorded with its reason; it is only
 * ever sent again by your Send again.
 */
export class JiraActionExecutor {
  constructor(private readonly deps: JiraActionExecutorDeps) {}

  async send(approvalId: string, trigger: JiraSendTrigger): Promise<JiraSendResult> {
    const { records } = this.deps;
    const approval = records.approval(approvalId);
    const action = records.action(approvalId);
    if (!approval || !action || !isJiraActionKind(approval.kind))
      throw new NotFoundError(`No Jira draft ${approvalId}`);
    if (approval.status !== "approved")
      throw new ValidationError(`This Jira draft is ${approval.status}, not approved: nothing was sent.`);
    if (hashJiraPayload(approval.input) !== action.payloadHash)
      throw new ValidationError("This Jira draft changed after it was drafted: nothing was sent.");
    if (!records.claim(approvalId, SENDS_FROM[trigger])) {
      const current = records.action(approvalId)?.state ?? action.state;
      throw new ValidationError(NOT_SENDABLE[current]);
    }

    try {
      await this.assertCanWrite();
      // Right before writing, on the key being written: the ticket may have been reassigned since the draft.
      const ticket = await requireOwnTicket(this.deps.jira, jiraKeySchema.parse(approval.input["issueKey"]));
      const site = await this.deps.site();
      const detail = await SEND[approval.kind]({
        input: approval.input,
        ticket,
        site,
        writer: this.deps.writer,
      });
      records.finish(approvalId, "sent", detail);
      this.publish(approval.runId, approvalId, action.issueKey, "sent", detail);
      return { approvalId, issueKey: action.issueKey, detail };
    } catch (error: unknown) {
      const reason = errorMessage(error);
      records.finish(approvalId, "failed", reason);
      this.publish(approval.runId, approvalId, action.issueKey, "failed", reason);
      throw new JiraActionFailedError(reason, { cause: error });
    }
  }

  private async assertCanWrite(): Promise<void> {
    const status = await this.deps.connection.status();
    if (!status.connected)
      throw new AtlassianUnavailableError("Atlassian isn't connected. Connect in Settings → Jira to send.");
    if (!status.jiraWrite)
      throw new AtlassianUnavailableError("Reconnect in Settings → Jira to allow writes.");
  }

  private publish(
    runId: string,
    approvalId: string,
    issueKey: string,
    outcome: "sent" | "failed",
    detail: string | null,
  ): void {
    this.deps.events.publish(
      new JiraActionFinished(runId, this.deps.clock.now(), RUN_SOURCE, approvalId, issueKey, outcome, detail),
    );
  }
}
