import { type ReactElement, useState } from "react";
import type { JiraTicketSummary } from "../../../shared/schemas/jira.js";
import { ALL_PROJECTS, openRunFromTicket, projectFilter } from "../../app/ui-state.js";
import { errorText } from "../../shared/api/http.js";
import { useJiraMyWork, usePrepareJiraRun, useProjects, useSettings } from "../../shared/api/queries.js";
import { dateTime, timeAgo } from "../../shared/lib/format.js";
import { useStore } from "../../shared/lib/store.js";
import { type Column, DataTable, Pagination, TableSkeleton } from "../../shared/ui/DataTable.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";

const PAGE_SIZES = [10, 25, 50];

const columns = (
  timeZone: string,
  prepare: (key: string) => void,
  pendingKey: string | null,
): Column<JiraTicketSummary, string>[] => [
  {
    key: "key",
    header: "Key",
    width: "12%",
    render: (ticket) =>
      ticket.url ? (
        <a href={ticket.url} target="_blank" rel="noreferrer" className="cell-ellipsis" title={ticket.key}>
          {ticket.key}
        </a>
      ) : (
        <span className="cell-ellipsis">{ticket.key}</span>
      ),
  },
  {
    key: "summary",
    header: "Summary",
    render: (ticket) => (
      <span className="cell-ellipsis" title={ticket.summary}>
        {ticket.summary || "—"}
      </span>
    ),
  },
  {
    key: "status",
    header: "Status",
    width: "14%",
    render: (ticket) => (ticket.status ? <Pill tone="neutral">{ticket.status}</Pill> : "—"),
  },
  {
    key: "updated",
    header: "Updated",
    width: "12%",
    render: (ticket) =>
      ticket.updated ? (
        <time dateTime={ticket.updated} title={dateTime(ticket.updated, timeZone)}>
          {timeAgo(ticket.updated)}
        </time>
      ) : (
        "—"
      ),
  },
  {
    key: "debug",
    header: "",
    width: "9rem",
    render: (ticket) => (
      <Button
        variant="default"
        size="sm"
        icon="play"
        busy={pendingKey === ticket.key}
        disabled={pendingKey !== null}
        onClick={() => {
          prepare(ticket.key);
        }}
      >
        Debug this
      </Button>
    ),
  },
];

/** Your open Jira tickets, each with "Debug this" to start a run pre-filled from the ticket (PLAN §10 Jira, G2). */
export const MyWorkPage = (): ReactElement => {
  const filter = useStore(projectFilter);
  const projects = useProjects().data ?? [];
  const timeZone = useSettings().data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const projectKey =
    filter === ALL_PROJECTS ? undefined : projects.find((p) => p.id === filter)?.jiraProjectKey;
  const { data, isPending, error } = useJiraMyWork(projectKey);
  const prepare = usePrepareJiraRun();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const debugTicket = (key: string): void => {
    setPendingKey(key);
    prepare.mutate(key, {
      onSuccess: (prep) => {
        openRunFromTicket(prep);
      },
      onSettled: () => {
        setPendingKey(null);
      },
    });
  };

  const tickets = data ?? [];
  const size = pageSize ?? 10;
  const start = (page - 1) * size;
  const shown = tickets.slice(start, start + size);
  const cols = columns(timeZone, debugTicket, pendingKey);

  return (
    <>
      <PageHeader title="My work" subtitle="Jira bugs assigned to you. Debug one to start a run from it." />
      <div className="page-body">
        {prepare.error ? (
          <p className="field-error" role="alert">
            {errorText(prepare.error)}
          </p>
        ) : null}
        {isPending ? (
          <section className="my-work-table" aria-label="My Jira tickets">
            <TableSkeleton caption="My Jira tickets" columns={cols} />
          </section>
        ) : error ? (
          <EmptyState title="Couldn't reach Jira" art={<Icon name="triangle-alert" size={34} />}>
            {errorText(error)}
          </EmptyState>
        ) : tickets.length === 0 ? (
          <EmptyState title="No bugs assigned to you" art={<Icon name="circle-check" size={34} />}>
            Open Jira bugs assigned to you show up here, ready to debug.
          </EmptyState>
        ) : (
          <section className="my-work-table" aria-label="My Jira tickets">
            <DataTable
              caption="My Jira tickets"
              columns={cols}
              rows={shown}
              rowKey={(ticket) => ticket.key}
              sort={{ key: null, dir: "asc" }}
              onSort={() => undefined}
              fill
            />
            <Pagination
              page={page}
              pageSize={size}
              total={tickets.length}
              pageSizes={PAGE_SIZES}
              onPage={setPage}
              onPageSize={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          </section>
        )}
      </div>
    </>
  );
};
