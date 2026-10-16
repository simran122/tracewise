import { type ReactElement, useState } from "react";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { type EvidenceKind, evidenceKindSchema } from "../../../shared/schemas/rca.js";
import { agentMeta } from "../../shared/lib/agents.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Select, type SelectOption } from "../../shared/ui/Select.js";
import { VirtualList } from "../../shared/ui/VirtualList.js";
import { type EvidenceRow, collectEvidence } from "./evidence.js";

type KindFilter = EvidenceKind | "all";

const EvidenceCard = ({ row }: { readonly row: EvidenceRow }): ReactElement => (
  <article className="card evidence-card">
    <header className="row">
      <Pill>{row.item.kind}</Pill>
      <span className="mono ellipsis grow">{row.item.reference}</span>
      <AgentIcon agent={agentMeta(row.agent)} size={16} labelled />
      <span className="muted">{row.origin}</span>
    </header>
    <p className="muted">{row.item.source}</p>
    {row.item.excerpt ? (
      <CodeBlock code={row.item.excerpt} label={`Excerpt from ${row.item.reference}`} />
    ) : null}
  </article>
);

export const EvidenceTab = ({ run }: { readonly run: RunDetail }): ReactElement => {
  const [kind, setKind] = useState<KindFilter>("all");
  const rows = collectEvidence(run);
  const counts = new Map<EvidenceKind, number>();
  for (const row of rows) counts.set(row.item.kind, (counts.get(row.item.kind) ?? 0) + 1);
  const options: SelectOption<KindFilter>[] = [
    { value: "all", label: "All kinds", hint: `${rows.length}` },
    ...evidenceKindSchema.options
      .filter((k) => counts.has(k))
      .map((k) => ({ value: k, label: k, hint: `${counts.get(k) ?? 0}` })),
  ];
  const visible = kind === "all" ? rows : rows.filter((row) => row.item.kind === kind);

  if (rows.length === 0) {
    return (
      <div className="tab-scroll">
        <EmptyState title="No evidence yet" art={<Icon name="file-text" size={28} />}>
          Logs, code excerpts, queries and browser captures collected by the agents appear here as they
          report.
        </EmptyState>
      </div>
    );
  }
  return (
    <div className="evidence">
      <div className="toolbar">
        <span className="muted">{visible.length} items</span>
        <div className="toolbar-control">
          <Select label="Evidence kind" options={options} value={kind} onChange={setKind} />
        </div>
      </div>
      <VirtualList
        items={visible}
        getKey={(row) => row.key}
        label="Evidence"
        estimateSize={160}
        gap={12}
        className="evidence-list"
        renderItem={(row) => <EvidenceCard row={row} />}
      />
    </div>
  );
};
