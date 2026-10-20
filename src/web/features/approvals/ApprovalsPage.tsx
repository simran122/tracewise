import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import type { ApprovalDto, RunSummary } from "../../../shared/schemas/api.js";
import { useJiraUpdates, usePendingApprovals, useRuns } from "../../shared/api/queries.js";
import { TimeAgo } from "../../shared/ui/TimeAgo.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { runTitle } from "../runs/run-title.js";
import { ApprovalCard, type JiraSendState } from "./ApprovalCard.js";

const Context = ({
  approval,
  run,
}: {
  readonly approval: ApprovalDto;
  readonly run: RunSummary | undefined;
}): ReactElement => (
  <span className="row">
    <Link to="/runs/$runId" params={{ runId: approval.runId }} search={{ tab: "conversation" }}>
      {run ? runTitle(run) : approval.runId}
    </Link>
    {approval.source.repoId ? <span className="mono">{approval.source.repoId}</span> : null}
    <span>
      <TimeAgo iso={approval.createdAt} />
    </span>
  </span>
);

/** Approved Jira updates that didn't land (or are landing): each says why, with Send again. */
const NEEDS_ATTENTION: ReadonlySet<string> = new Set(["failed", "sending"]);

const toSendState = (approval: ApprovalDto): JiraSendState | null =>
  approval.jiraAction && approval.jiraAction.state !== "drafted"
    ? { state: approval.jiraAction.state, detail: approval.jiraAction.detail }
    : null;

const Card = ({
  approval,
  run,
}: {
  readonly approval: ApprovalDto;
  readonly run: RunSummary | undefined;
}): ReactElement => (
  <ApprovalCard
    approvalId={approval.id}
    kind={approval.kind}
    toolName={approval.toolName}
    input={approval.input}
    reason={approval.reason}
    state={approval.status}
    note={approval.note}
    jira={toSendState(approval)}
    context={<Context approval={approval} run={run} />}
  />
);

export const ApprovalsPage = (): ReactElement => {
  const { data: pending = [], isPending } = usePendingApprovals();
  const unsent = (useJiraUpdates().data ?? []).filter(
    (approval) => approval.jiraAction !== undefined && NEEDS_ATTENTION.has(approval.jiraAction.state),
  );
  const runs = new Map((useRuns().data ?? []).map((run) => [run.id, run]));
  return (
    <>
      <PageHeader title="Approvals" subtitle="Actions outside the read-only list wait here for you." />
      <div className="page-body">
        {isPending ? null : pending.length === 0 && unsent.length === 0 ? (
          <EmptyState title="Nothing is waiting" art={<Icon name="shield-check" size={34} />}>
            Agents' risky actions and Jira drafts show up here.
          </EmptyState>
        ) : (
          <>
            {pending.length > 0 ? (
              <section className="section" aria-labelledby="pending-head">
                <div className="section-head">
                  <h2 id="pending-head">Waiting for you</h2>
                  <Pill tone="warn">{pending.length} pending</Pill>
                </div>
                <div className="approval-grid">
                  {pending.map((approval) => (
                    <Card key={approval.id} approval={approval} run={runs.get(approval.runId)} />
                  ))}
                </div>
              </section>
            ) : null}
            {unsent.length > 0 ? (
              <section className="section" aria-labelledby="jira-head">
                <div className="section-head">
                  <h2 id="jira-head">Jira updates not sent</h2>
                  <Pill tone="err">{unsent.length}</Pill>
                </div>
                <div className="approval-grid">
                  {unsent.map((approval) => (
                    <Card key={approval.id} approval={approval} run={runs.get(approval.runId)} />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </>
  );
};
