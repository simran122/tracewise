import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import type { ApprovalDto, RunSummary } from "../../../shared/schemas/api.js";
import { usePendingApprovals, useRuns } from "../../shared/api/queries.js";
import { timeAgo } from "../../shared/lib/format.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { runTitle } from "../runs/run-title.js";
import { ApprovalCard } from "./ApprovalCard.js";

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
    <span>{timeAgo(approval.createdAt)}</span>
  </span>
);

export const ApprovalsPage = (): ReactElement => {
  const { data: pending = [], isPending } = usePendingApprovals();
  const runs = new Map((useRuns().data ?? []).map((run) => [run.id, run]));
  return (
    <>
      <PageHeader
        title="Approvals"
        subtitle="Every action outside the read-only list waits here. Production stays read-only; Jira writes always need you."
      />
      <div className="page-body">
        <section className="section" aria-labelledby="pending-head">
          <div className="section-head">
            <h2 id="pending-head">Waiting for you</h2>
            {pending.length > 0 ? <Pill tone="warn">{pending.length} pending</Pill> : null}
          </div>
          {isPending ? null : pending.length === 0 ? (
            <EmptyState title="Nothing is waiting" art={<Icon name="shield-check" size={28} />}>
              When an agent wants to run a command or change something, the exact action shows up here and in
              the run's conversation.
            </EmptyState>
          ) : (
            <div className="approval-grid">
              {pending.map((approval) => (
                <ApprovalCard
                  key={approval.id}
                  approvalId={approval.id}
                  toolName={approval.toolName}
                  input={approval.input}
                  reason={approval.reason}
                  state="pending"
                  note={approval.note}
                  context={<Context approval={approval} run={runs.get(approval.runId)} />}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
};
