import { Link, Outlet, useParams } from "@tanstack/react-router";
import { type ReactElement, useId, useState } from "react";
import type { RunSummary } from "../../../shared/schemas/api.js";
import { ALL_PROJECTS, openNewRun, projectFilter } from "../../app/ui-state.js";
import { useRunHistory, useRuns } from "../../shared/api/queries.js";
import { ENVIRONMENT_KINDS, TRIGGER_KINDS } from "../../../shared/constants.js";
import { Select, type SelectOption } from "../../shared/ui/Select.js";
import {
  ANY,
  type HistoryFilters,
  NO_FILTERS,
  STATUS_GROUPS,
  type StatusGroup,
  activeFilterCount,
  historyFilters,
  toRunQuery,
} from "./history-filters.js";
import { leadAgent } from "../../shared/lib/agents.js";
import { TimeAgo } from "../../shared/ui/TimeAgo.js";
import { RUN_STATUS } from "../../shared/lib/status.js";
import { cx } from "../../shared/lib/cx.js";
import { useStore } from "../../shared/lib/store.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState } from "../../shared/ui/Panel.js";
import { VirtualList } from "../../shared/ui/VirtualList.js";
import { runTitle } from "./run-title.js";

const RunItem = ({ run }: { readonly run: RunSummary }): ReactElement => {
  const status = RUN_STATUS[run.status];
  return (
    <Link
      to="/runs/$runId"
      params={{ runId: run.id }}
      search={{ tab: "conversation" }}
      className="run-item"
      activeProps={{ "aria-current": "true" }}
    >
      <AgentIcon agent={leadAgent} status={status.tone} working={status.active} />
      <span className="run-item-text">
        <span className="run-line">
          <span className="run-title ellipsis">{runTitle(run)}</span>
          <time className="run-time" dateTime={run.updatedAt}>
            <TimeAgo iso={run.updatedAt} />
          </time>
        </span>
        <span className="run-preview ellipsis">
          {status.label} · {run.projectId} · {run.environment}
        </span>
      </span>
    </Link>
  );
};

const ENV_OPTIONS: SelectOption<HistoryFilters["environment"]>[] = [
  { value: ANY, label: "Any environment" },
  ...ENVIRONMENT_KINDS.map((kind) => ({ value: kind, label: kind })),
];

const STATUS_OPTIONS: SelectOption<HistoryFilters["status"]>[] = [
  { value: ANY, label: "Any status" },
  ...(Object.keys(STATUS_GROUPS) as StatusGroup[]).map((group) => ({
    value: group,
    label: STATUS_GROUPS[group].label,
  })),
];

const TRIGGER_OPTIONS: SelectOption<HistoryFilters["trigger"]>[] = [
  { value: ANY, label: "Any trigger" },
  ...TRIGGER_KINDS.map((kind) => ({ value: kind, label: kind })),
];

const FilterPanel = ({ filters }: { readonly filters: HistoryFilters }): ReactElement => {
  const set = <K extends keyof HistoryFilters>(key: K, value: HistoryFilters[K]): void => {
    historyFilters.set({ ...filters, [key]: value });
  };
  return (
    <div className="run-filters" role="group" aria-label="Filter runs">
      <Select
        label="Environment"
        options={ENV_OPTIONS}
        value={filters.environment}
        onChange={(v) => {
          set("environment", v);
        }}
      />
      <Select
        label="Status"
        options={STATUS_OPTIONS}
        value={filters.status}
        onChange={(v) => {
          set("status", v);
        }}
      />
      <Select
        label="Trigger"
        options={TRIGGER_OPTIONS}
        value={filters.trigger}
        onChange={(v) => {
          set("trigger", v);
        }}
      />
      {activeFilterCount(filters) > 0 ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            historyFilters.set(NO_FILTERS);
          }}
        >
          Clear filters
        </Button>
      ) : null}
    </div>
  );
};

export const RunsLayout = (): ReactElement => {
  // A run is open: in a narrow window it gets the whole height (the list is under Runs in the menu).
  const runOpen = useParams({ strict: false }).runId !== undefined;
  const project = useStore(projectFilter);
  const filters = useStore(historyFilters);
  const [showFilters, setShowFilters] = useState(activeFilterCount(filters) > 0);
  const [query, setQuery] = useState("");
  const searchId = useId();
  const { data: runs = [], isPending } = useRunHistory(
    toRunQuery(filters, project === ALL_PROJECTS ? null : project),
  );
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? runs.filter(
        (run) => runTitle(run).toLowerCase().includes(needle) || run.problem.toLowerCase().includes(needle),
      )
    : runs;
  const filterCount = activeFilterCount(filters);
  return (
    <div className={cx("runs-layout", runOpen && "run-open")}>
      <section className="run-list" aria-label="Runs">
        <div className="run-search">
          <Icon name="search" size={16} className="muted" />
          <label htmlFor={searchId} className="visually-hidden">
            Search runs
          </label>
          <input
            id={searchId}
            className="grow"
            placeholder="Search runs"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
          <Button
            variant={filterCount > 0 ? "quiet" : "ghost"}
            size="sm"
            icon="funnel"
            aria-label={filterCount > 0 ? `Filters (${filterCount} active)` : "Filters"}
            aria-expanded={showFilters}
            onClick={() => {
              setShowFilters(!showFilters);
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            icon="plus"
            aria-label="New run"
            onClick={() => {
              openNewRun();
            }}
          />
        </div>
        {showFilters ? <FilterPanel filters={filters} /> : null}
        {isPending ? (
          <div className="stack run-skeletons" aria-hidden="true">
            {[0, 1, 2, 3].map((n) => (
              <div key={n} className="skeleton" style={{ height: 52 }} />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <p className="muted run-list-empty">
            {runs.length === 0 && filterCount === 0 && !needle ? "No runs yet." : "No runs match."}
          </p>
        ) : (
          <VirtualList
            items={visible}
            getKey={(run) => run.id}
            label="Run list"
            estimateSize={62}
            renderItem={(run) => <RunItem run={run} />}
          />
        )}
      </section>
      <Outlet />
    </div>
  );
};

export const RunsIndex = (): ReactElement => {
  const runs = useRuns().data ?? [];
  const waiting = runs.filter((run) => RUN_STATUS[run.status].needsYou).length;
  return (
    <div className="run-detail">
      <h1 className="visually-hidden">Runs</h1>
      <EmptyState
        title={runs.length === 0 ? "Start your first run" : "Pick a run"}
        art={<AgentIcon agent={leadAgent} size={34} />}
        action={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              openNewRun();
            }}
          >
            New run
          </Button>
        }
      >
        {runs.length === 0
          ? "Describe a bug. The Lead triages it across your repos, hands off to specialists, and writes an RCA."
          : waiting > 0
            ? `${waiting} run(s) are waiting for you.`
            : "Open a run on the left to follow the conversation, read the RCA, and check the evidence."}
      </EmptyState>
    </div>
  );
};
