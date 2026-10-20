import type { FixActionCatalog, FixApprovals } from "../data/fix-actions.js";
import type { ApprovalBroker } from "./approval-broker.js";
import type { DenialReports } from "./denial-reports.js";
import {
  BrowserScopeHandler,
  DangerousCommandHandler,
  ConfirmationHandler,
  FixActionHandler,
  JiraWriteBlockHandler,
  PathScopeHandler,
  ProductionGuardHandler,
  RemoteAccessHandler,
  SecretAccessHandler,
} from "./guard-handlers.js";
import {
  ModePolicyHandler,
  ReadOnlyAllowlistHandler,
  SkillScopeHandler,
  UnsandboxedCommandHandler,
  WebFetchDomainHandler,
  WebQueryGuardHandler,
} from "./decision-handlers.js";
import type { PermissionHandler, PermissionRequest, Verdict } from "./permission-chain.js";

/** What Claude Code's `--permission-prompt-tool` expects back (spike #2). */
export type PromptToolDecision =
  | { readonly behavior: "allow"; readonly updatedInput: Readonly<Record<string, unknown>> }
  | { readonly behavior: "deny"; readonly message: string };

/** Fix actions: which tools they are, and where an approved call is handed to the data tool service. */
export interface FixActionGate {
  readonly catalog: FixActionCatalog;
  readonly approvals: FixApprovals;
}

/**
 * Proxy in front of tool execution: every permission prompt from a session passes the chain; "ask" verdicts
 * become approvals the user decides in the dashboard or Slack, or, in Auto mode, approvals recorded as automatic.
 */
export class PermissionGate {
  private readonly chain: PermissionHandler;

  constructor(
    private readonly approvals: ApprovalBroker,
    private readonly fixes: FixActionGate,
    /** Each denial shows in the chat when it's decided, not when the session ends. */
    private readonly denials: Pick<DenialReports, "report">,
  ) {
    const handlers: PermissionHandler[] = [
      new SecretAccessHandler(),
      new RemoteAccessHandler(),
      new JiraWriteBlockHandler(),
      new ConfirmationHandler(fixes.catalog),
      new FixActionHandler(fixes.catalog),
      new ProductionGuardHandler(),
      new BrowserScopeHandler(),
      new PathScopeHandler(),
      new DangerousCommandHandler(),
      new WebQueryGuardHandler(),
      new WebFetchDomainHandler(),
      new SkillScopeHandler(),
      new UnsandboxedCommandHandler(),
      new ReadOnlyAllowlistHandler(),
      new ModePolicyHandler(),
    ];
    const [first, ...rest] = handlers;
    if (!first) throw new Error("Permission chain is empty");
    rest.reduce<PermissionHandler>((previous, handler) => previous.setNext(handler), first);
    this.chain = first;
  }

  /** Runs only the chain (no human step). Exposed for tests and previews. */
  verdict(request: PermissionRequest): Promise<Verdict> {
    return this.chain.handle(request);
  }

  async decide(request: PermissionRequest): Promise<PromptToolDecision> {
    const decision = await this.judge(request);
    if (decision.behavior === "deny") this.denials.report(request);
    return decision;
  }

  private async judge(request: PermissionRequest): Promise<PromptToolDecision> {
    const verdict = await this.chain.handle(request);
    if (verdict.kind === "allow") return { behavior: "allow", updatedInput: request.input };
    if (verdict.kind === "deny") return { behavior: "deny", message: verdict.message };

    const approval = {
      runId: request.runId,
      kind: "tool",
      source: request.source,
      toolName: request.toolName,
      input: request.input,
      reason: verdict.reason,
      toolUseId: request.toolUseId,
    } as const;
    // Auto mode answers a question itself, on the record; Manual waits for you. Questions marked `always`
    // (confirmations, production app calls) always wait.
    const resolution =
      request.mode === "auto" && !verdict.always
        ? this.approvals.approveAutomatically(approval)
        : await this.approvals.request(approval);
    if (
      resolution.outcome === "approved" &&
      (this.fixes.catalog.isConfirmation(request.toolName) ||
        this.fixes.catalog.isFixAction(request.toolName))
    ) {
      this.fixes.approvals.grant(request.runId, request.toolName, request.input, {
        approvalId: resolution.approvalId,
        via: resolution.via,
      });
    }
    return resolution.outcome === "approved"
      ? { behavior: "allow", updatedInput: request.input }
      : {
          behavior: "deny",
          message:
            resolution.outcome === "denied"
              ? `The user denied this${resolution.note ? `: ${resolution.note}` : "."} Continue without it.`
              : "No decision was made in time. Continue without it.",
        };
  }
}
