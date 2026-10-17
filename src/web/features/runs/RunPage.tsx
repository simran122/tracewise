import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { type ReactElement, useEffect } from "react";
import { followProject } from "../../app/ui-state.js";
import type { RunTab } from "../../app/routes.js";
import { useRun } from "../../shared/api/queries.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Tabs, type TabItem } from "../../shared/ui/Tabs.js";
import { ChangesTab } from "./ChangesTab.js";
import { ConversationTab } from "./ConversationTab.js";
import { collectEvidence } from "./evidence.js";
import { EvidenceTab } from "./EvidenceTab.js";
import { RcaTab } from "./RcaTab.js";
import { RunHeader } from "./RunHeader.js";
import type { RunDetail } from "../../../shared/schemas/api.js";

const TAB_VIEWS: Readonly<Record<RunTab, (props: { readonly run: RunDetail }) => ReactElement>> = {
  conversation: ConversationTab,
  rca: RcaTab,
  evidence: EvidenceTab,
  changes: ChangesTab,
};

const runRoute = getRouteApi("/runs/$runId");

const count = (value: number): ReactElement | undefined =>
  value > 0 ? <span className="count">{value}</span> : undefined;

export const RunPage = (): ReactElement => {
  const { runId } = runRoute.useParams();
  const { tab } = runRoute.useSearch();
  const navigate = useNavigate();
  const { data: run, isPending, error } = useRun(runId);
  // The run list beside this page follows the project picker: switch it to this run's project (e.g. a run you just
  // started in another project). Only when the run changes, so a project you pick afterwards stays picked.
  const runProject = run?.projectId;
  useEffect(() => {
    if (runProject) followProject(runProject);
  }, [runId, runProject]);

  if (isPending) {
    return (
      <div className="loading" role="status">
        <Icon name="loader-circle" className="spin" /> Loading run…
      </div>
    );
  }
  if (error) throw error;

  const changeCount =
    (run.rca?.fix.changes.length ?? 0) ||
    run.investigations.filter((inv) => inv.findings?.proposedFix).length;
  const items: TabItem<RunTab>[] = [
    { value: "conversation", label: "Conversation" },
    {
      value: "rca",
      label: "RCA",
      ...(run.rca ? { badge: <Icon name="circle-check" size={14} className="tab-ok" label="ready" /> } : {}),
    },
    { value: "evidence", label: "Evidence", badge: count(collectEvidence(run).length) },
    { value: "changes", label: "Changes", badge: count(changeCount) },
  ];
  const View = TAB_VIEWS[tab];
  return (
    <section className="run-detail" aria-label="Run">
      <RunHeader run={run} />
      <Tabs
        label="Run views"
        items={items}
        value={tab}
        onChange={(next) => {
          void navigate({ to: "/runs/$runId", params: { runId }, search: { tab: next }, replace: true });
        }}
      >
        <View run={run} />
      </Tabs>
    </section>
  );
};
