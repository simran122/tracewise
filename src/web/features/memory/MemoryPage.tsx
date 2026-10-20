import { Link, getRouteApi } from "@tanstack/react-router";
import { type ReactElement, useDeferredValue } from "react";
import { ENVIRONMENT_KINDS } from "../../../shared/constants.js";
import {
  FIX_STATUSES,
  MEMORY_PAGE_SIZES,
  type MemorySort,
  type PastFix,
  SEVERITIES,
  type SortDirection,
} from "../../../shared/schemas/memory.js";
import type { MemorySearch } from "../../app/routes.js";
import { ALL_PROJECTS, projectFilter } from "../../app/ui-state.js";
import { useMemory } from "../../shared/api/memory.js";
import { useProjects, useTimeZone } from "../../shared/api/queries.js";
import { dateTime } from "../../shared/lib/format.js";
import { TimeAgo } from "../../shared/ui/TimeAgo.js";
import { SEVERITY_TONE, type Tone } from "../../shared/lib/status.js";
import { useStore } from "../../shared/lib/store.js";
import { type Column, DataTable, Pagination, TableSkeleton } from "../../shared/ui/DataTable.js";
import { TextField } from "../../shared/ui/Field.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Select, type SelectOption } from "../../shared/ui/Select.js";

const route = getRouteApi("/memory");
const ANY = "any";

const FIX_LABEL: Readonly<Record<PastFix["fixStatus"], { readonly label: string; readonly tone: Tone }>> = {
  applied: { label: "Applied", tone: "ok" },
  partial: { label: "Partly applied", tone: "warn" },
  proposed: { label: "Proposed", tone: "run" },
  none: { label: "None", tone: "neutral" },
};

/** First click on a column sorts its natural way: newest, worst, A→Z. */
const FIRST_DIR: Readonly<Record<MemorySort, SortDirection>> = {
  relevance: "asc",
  date: "desc",
  severity: "desc",
  title: "asc",
};

type Any = typeof ANY;

const anyOf = <T extends string>(
  label: string,
  values: readonly T[],
  text: (v: T) => string,
): SelectOption<T | Any>[] => [
  { value: ANY, label },
  ...values.map((value) => ({ value, label: text(value) })),
];

const ENV_OPTIONS = anyOf("All environments", ENVIRONMENT_KINDS, (e) => e);
const SEVERITY_OPTIONS = anyOf("All severities", SEVERITIES, (s) => s.toUpperCase());
const FIX_OPTIONS = anyOf("Any fix status", FIX_STATUSES, (f) => `Fix ${FIX_LABEL[f].label.toLowerCase()}`);

const columns = (
  projectName: ((id: string) => string) | null,
  timeZone: string,
): Column<PastFix, MemorySort>[] => [
  {
    key: "title",
    header: "RCA",
    sort: "title",
    width: "34%",
    render: (fix) => (
      <Link
        to="/runs/$runId"
        params={{ runId: fix.runId }}
        search={{ tab: "rca" }}
        className="cell-ellipsis"
        title={fix.title}
      >
        {fix.title}
      </Link>
    ),
  },
  ...(projectName
    ? [
        {
          key: "project",
          header: "Project",
          width: "12%",
          render: (fix: PastFix) => <span className="cell-ellipsis">{projectName(fix.projectId)}</span>,
        },
      ]
    : []),
  { key: "environment", header: "Env", width: "8%", render: (fix) => fix.environment },
  {
    key: "severity",
    header: "Severity",
    sort: "severity",
    width: "9%",
    render: (fix) => <Pill tone={SEVERITY_TONE[fix.severity]}>{fix.severity.toUpperCase()}</Pill>,
  },
  {
    key: "fix",
    header: "Fix",
    width: "10%",
    render: (fix) => <Pill tone={FIX_LABEL[fix.fixStatus].tone}>{FIX_LABEL[fix.fixStatus].label}</Pill>,
  },
  {
    key: "cause",
    header: "Root cause",
    render: (fix) => (
      <code
        className="cell-ellipsis memory-cause"
        title={`${fix.rootCause.location} — ${fix.rootCause.mechanism}`}
      >
        {fix.rootCause.location}
      </code>
    ),
  },
  {
    key: "date",
    header: "When",
    sort: "date",
    width: "10%",
    render: (fix) => (
      <time dateTime={fix.createdAt} title={dateTime(fix.createdAt, timeZone)}>
        <TimeAgo iso={fix.createdAt} />
      </time>
    ),
  },
];

/** Fix memory as a table: search, filter, sort and page every finished RCA. Follows the rail's project filter. */
export const MemoryPage = (): ReactElement => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const filter = useStore(projectFilter);
  const projectId = filter === ALL_PROJECTS ? null : filter;
  const projects = new Map((useProjects().data ?? []).map((p) => [p.id, p.name]));
  const timeZone = useTimeZone();
  const q = useDeferredValue(search.q.trim());
  const { data, isPending, isPlaceholderData } = useMemory({
    ...(projectId ? { projectId } : {}),
    q,
    ...(search.environment ? { environment: search.environment } : {}),
    ...(search.severity ? { severity: search.severity } : {}),
    ...(search.fixStatus ? { fixStatus: search.fixStatus } : {}),
    sort: search.sort,
    dir: search.dir,
    page: search.page,
    pageSize: search.pageSize,
  });
  const searching = q.length > 0;
  // "Best match" orders by relevance, which no column shows; without words the server sorts by date.
  const shownSort = search.sort === "relevance" ? (searching ? null : "date") : search.sort;
  const filtered = Boolean(search.environment ?? search.severity ?? search.fixStatus);

  /** Changes to the view; anything but paging starts again at page 1. */
  const set = (next: Partial<MemorySearch>): void => {
    void navigate({ search: (prev) => ({ ...prev, page: 1, ...next }), replace: true });
  };

  const sortBy = (key: MemorySort): void => {
    set({ sort: key, dir: key === shownSort ? (search.dir === "asc" ? "desc" : "asc") : FIRST_DIR[key] });
  };

  const onQuery = (text: string): void => {
    const nowSearching = text.trim().length > 0;
    // Starting a search switches to best match; clearing the box goes back to newest first.
    const sort = nowSearching && !searching ? { sort: "relevance" as const } : {};
    const unsort =
      !nowSearching && search.sort === "relevance" ? { sort: "date" as const, dir: "desc" as const } : {};
    set({ q: text, ...sort, ...unsort });
  };

  const total = data?.total ?? 0;
  return (
    <>
      <PageHeader title="Memory" subtitle="Every finished RCA, searchable by symptom, file or fix." />
      <div className="page-body">
        <div className="memory-toolbar">
          <TextField
            label="Search past RCAs"
            placeholder="Error, file, component or fix: timeout, quote.js, null.toFixed"
            value={search.q}
            autoComplete="off"
            onChange={(event) => {
              onQuery(event.target.value);
            }}
          />
          <Select
            label="Environment"
            options={ENV_OPTIONS}
            value={search.environment ?? ANY}
            onChange={(value) => {
              set({ environment: value === ANY ? undefined : value });
            }}
          />
          <Select
            label="Severity"
            options={SEVERITY_OPTIONS}
            value={search.severity ?? ANY}
            onChange={(value) => {
              set({ severity: value === ANY ? undefined : value });
            }}
          />
          <Select
            label="Fix status"
            options={FIX_OPTIONS}
            value={search.fixStatus ?? ANY}
            onChange={(value) => {
              set({ fixStatus: value === ANY ? undefined : value });
            }}
          />
        </div>
        {isPending ? (
          <section className="memory-table" aria-label="Past RCAs">
            <TableSkeleton
              caption="Past RCAs"
              columns={columns(projectId ? null : (id) => projects.get(id) ?? id, timeZone)}
            />
          </section>
        ) : total === 0 && (data?.items.length ?? 0) === 0 && search.page === 1 ? (
          <EmptyState
            title={searching || filtered ? "No past RCA matches" : "No RCAs yet"}
            art={<Icon name="brain" size={34} />}
          >
            {searching || filtered
              ? "Try other words or fewer filters: an error message, a file name or the component that broke."
              : "Every finished run's RCA lands here, so the next similar bug starts from what you learned."}
          </EmptyState>
        ) : (
          <section className="memory-table" aria-label="Past RCAs">
            {searching && search.sort === "relevance" ? (
              <p className="muted memory-order">Best match first. Click a column to sort by it instead.</p>
            ) : null}
            <DataTable
              caption="Past RCAs"
              columns={columns(projectId ? null : (id) => projects.get(id) ?? id, timeZone)}
              rows={data?.items ?? []}
              rowKey={(fix) => fix.runId}
              sort={{ key: shownSort, dir: search.dir }}
              onSort={sortBy}
              busy={isPlaceholderData}
              fill
            />
            <Pagination
              page={search.page}
              pageSize={search.pageSize}
              total={total}
              pageSizes={MEMORY_PAGE_SIZES}
              onPage={(page) => {
                set({ page });
              }}
              onPageSize={(pageSize) => {
                set({ pageSize });
              }}
            />
          </section>
        )}
      </div>
    </>
  );
};
