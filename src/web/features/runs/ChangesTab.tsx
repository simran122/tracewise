import type { ReactElement } from "react";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { agentMeta } from "../../shared/lib/agents.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, Panel } from "../../shared/ui/Panel.js";

interface ChangeRow {
  readonly key: string;
  readonly agent: string;
  readonly repoId: string;
  readonly description: string;
  readonly diff: string | undefined;
  readonly verification: readonly string[];
}

const collectChanges = (run: RunDetail): ChangeRow[] => [
  ...(run.rca?.fix.changes ?? []).map((change, index) => ({
    key: `rca-${index}`,
    agent: "lead",
    repoId: change.repoId,
    description: change.description,
    diff: change.diff,
    verification: run.rca?.fix.verification ?? [],
  })),
  ...run.investigations.flatMap((inv) =>
    inv.findings?.proposedFix && !run.rca
      ? [
          {
            key: `inv-${inv.repoId}`,
            agent: inv.specialist,
            repoId: inv.repoId,
            description: inv.findings.proposedFix.description,
            diff: inv.findings.proposedFix.diff,
            verification: inv.findings.proposedFix.verification,
          },
        ]
      : [],
  ),
];

/** Proposed (or applied) code changes per repo; once the RCA exists it holds the consolidated fix. */
export const ChangesTab = ({ run }: { readonly run: RunDetail }): ReactElement => {
  const changes = collectChanges(run);
  return (
    <div className="tab-scroll">
      <div className="changes">
        {changes.length === 0 ? (
          <EmptyState title="No code changes proposed" art={<Icon name="file-diff" size={28} />}>
            When an agent proposes a fix, the diff for each repo shows here before anything is applied.
          </EmptyState>
        ) : (
          changes.map((change) => (
            <Panel
              key={change.key}
              title={
                <span className="row">
                  <AgentIcon agent={agentMeta(change.agent)} size={18} labelled />
                  <span className="mono">{change.repoId}</span>
                </span>
              }
            >
              <p>{change.description}</p>
              {change.diff ? <CodeBlock code={change.diff} diff label={`Diff for ${change.repoId}`} /> : null}
              {change.verification.length > 0 ? (
                <ul className="muted">
                  {change.verification.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ul>
              ) : null}
            </Panel>
          ))
        )}
      </div>
    </div>
  );
};
