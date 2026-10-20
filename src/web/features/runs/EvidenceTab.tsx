import { type ReactElement, useState } from "react";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { type EvidenceKind, evidenceKindSchema } from "../../../shared/schemas/rca.js";
import { useTimeZone } from "../../shared/api/queries.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState } from "../../shared/ui/Panel.js";
import { Select, type SelectOption } from "../../shared/ui/Select.js";
import { VirtualList } from "../../shared/ui/VirtualList.js";
import { collectEvidence } from "./evidence.js";
import { EvidenceCard, useEvidenceOrigins } from "./EvidenceCard.js";

type KindFilter = EvidenceKind | "all";

export const EvidenceTab = ({ run }: { readonly run: RunDetail }): ReactElement => {
  const [kind, setKind] = useState<KindFilter>("all");
  const timeZone = useTimeZone();
  const origins = useEvidenceOrigins(run.projectId);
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
          Logs, code, queries and browser captures land here.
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
        renderItem={(row) => <EvidenceCard row={row} origins={origins} timeZone={timeZone} />}
      />
    </div>
  );
};
