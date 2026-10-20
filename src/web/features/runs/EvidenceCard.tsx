import type { ReactElement } from "react";
import type { DataSourceKind } from "../../../shared/schemas/data-source.js";
import type { RepoStack } from "../../../shared/schemas/project.js";
import type { EvidenceItem, EvidenceKind } from "../../../shared/schemas/rca.js";
import { useDataSources } from "../../shared/api/data-sources.js";
import { useProjects } from "../../shared/api/queries.js";
import { agentMeta } from "../../shared/lib/agents.js";
import { clockTime, dateTime } from "../../shared/lib/format.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { CopyChip } from "../../shared/ui/CopyChip.js";
import { DataSourceLogo } from "../../shared/ui/DataSourceLogo.js";
import { Icon } from "../../shared/ui/Icon.js";
import type { IconName } from "../../shared/ui/icons.js";
import type { EvidenceRow } from "./evidence.js";

const KIND_ICON: Readonly<Record<EvidenceKind, IconName>> = {
  code: "file-code",
  log: "scroll-text",
  trace: "activity",
  metric: "gauge",
  query: "database",
  cache: "database",
  browser: "app-window",
  ticket: "ticket",
  pipeline: "git-branch",
  config: "settings",
  web: "globe",
  other: "info",
};

/** The project's repos and data sources by id, to show where a piece of evidence came from. */
export interface EvidenceOrigins {
  readonly repos: ReadonlyMap<string, RepoStack>;
  readonly sources: ReadonlyMap<string, DataSourceKind>;
}

export const useEvidenceOrigins = (projectId: string): EvidenceOrigins => {
  const project = useProjects().data?.find((p) => p.id === projectId);
  const sources = useDataSources(projectId).data ?? [];
  return {
    repos: new Map(project?.repos.map((repo) => [repo.id, repo.stack]) ?? []),
    sources: new Map(sources.map((source) => [source.id, source.kind])),
  };
};

/**
 * The source's logo: the data source the agent named (only if this project has it; the id comes from an agent, so it's
 * never trusted as is), else the repo's stack when the source is a repo id, else the kind's icon.
 */
const OriginMark = ({
  item,
  origins,
}: {
  readonly item: EvidenceItem;
  readonly origins: EvidenceOrigins;
}): ReactElement => {
  const sourceKind = item.dataSourceId ? origins.sources.get(item.dataSourceId) : undefined;
  if (sourceKind) return <DataSourceLogo kind={sourceKind} size={16} />;
  const stack = origins.repos.get(item.source);
  if (stack) return <BrandLogo stack={stack} size={16} />;
  return <Icon name={KIND_ICON[item.kind]} size={16} className="evidence-kind" label={item.kind} />;
};

export interface EvidenceCardProps {
  readonly row: EvidenceRow;
  readonly origins: EvidenceOrigins;
  readonly timeZone: string;
}

/** One piece of evidence: where it came from, the exact pointer (copies), when, who found it, and the excerpt. */
export const EvidenceCard = ({ row, origins, timeZone }: EvidenceCardProps): ReactElement => {
  const { item } = row;
  const observed = item.observedAt && !Number.isNaN(Date.parse(item.observedAt)) ? item.observedAt : null;
  return (
    <article className="card evidence-card">
      <header className="evidence-head">
        <OriginMark item={item} origins={origins} />
        <span className="evidence-kind-label">{item.kind}</span>
        <CopyChip text={item.reference} />
        <span className="grow" />
        {observed ? (
          <time className="evidence-time" dateTime={observed} title={dateTime(observed, timeZone)}>
            {clockTime(observed, timeZone)}
          </time>
        ) : null}
        <AgentIcon agent={agentMeta(row.agent)} size={16} labelled />
        <span className="muted">{row.origin}</span>
      </header>
      <p className="evidence-source">{item.source}</p>
      {item.excerpt ? <CodeBlock code={item.excerpt} label={`Excerpt from ${item.reference}`} copy /> : null}
    </article>
  );
};
