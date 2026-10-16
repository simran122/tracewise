import { Link } from "@tanstack/react-router";
import { type ReactElement, useState } from "react";
import type { RunSummary } from "../../../shared/schemas/api.js";
import { ALL_PROJECTS, openNewRun, projectFilter } from "../../app/ui-state.js";
import { usePendingApprovals, useProjects, useRuns } from "../../shared/api/queries.js";
import { leadAgent, specialistOptions } from "../../shared/lib/agents.js";
import { Icon } from "../../shared/ui/Icon.js";
import { plural, timeAgo } from "../../shared/lib/format.js";
import { RUN_STATUS, type Tone } from "../../shared/lib/status.js";
import { useStore } from "../../shared/lib/store.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Button } from "../../shared/ui/Button.js";
import { EmptyState, PageHeader, Panel } from "../../shared/ui/Panel.js";
import { Pill, StatusPill } from "../../shared/ui/Pill.js";
import { toolLabel } from "../runs/conversation.js";
import { runTitle } from "../runs/run-title.js";

const WEEK_MS = 7 * 86_400_000;
const RECENT_SHOWN = 6;

interface Stat {
  readonly label: string;
  readonly value: number;
  readonly tone: Tone;
  readonly hint: string;
}

const stats = (runs: readonly RunSummary[], pending: number, now: number): Stat[] => {
  const week = runs.filter((run) => now - new Date(run.createdAt).getTime() < WEEK_MS);
  return [
    {
      label: "Running",
      value: runs.filter((r) => RUN_STATUS[r.status].active).length,
      tone: "run",
      hint: "agents working now",
    },
    { label: "Need you", value: pending, tone: "warn", hint: "approvals waiting" },
    {
      label: "RCAs this week",
      value: week.filter((r) => r.status === "succeeded").length,
      tone: "ok",
      hint: `of ${plural(week.length, "run")}`,
    },
    {
      label: "Failed this week",
      value: week.filter((r) => RUN_STATUS[r.status].tone === "err").length,
      tone: "err",
      hint: "stopped or errored",
    },
  ];
};

export const OverviewPage = (): ReactElement => {
  const filter = useStore(projectFilter);
  const allRuns = useRuns().data ?? [];
  const projects = useProjects().data ?? [];
  const pending = usePendingApprovals().data ?? [];
  const runs = filter === ALL_PROJECTS ? allRuns : allRuns.filter((run) => run.projectId === filter);
  const runIds = new Set(runs.map((run) => run.id));
  const myPending = pending.filter((approval) => runIds.has(approval.runId));
  // Fixed per visit: "this week" doesn't need to tick while the page is open.
  const [now] = useState(() => Date.now());

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle="Your debugging runs, what needs you, and your projects at a glance."
        actions={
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
      />
      <div className="page-body">
        <div className="grid-4">
          {stats(runs, myPending.length, now).map((stat) => (
            <Panel key={stat.label} className={`stat tone-${stat.tone}`}>
              <span className="label">{stat.label}</span>
              <span className="big-number">{stat.value}</span>
              <span className="muted">{stat.hint}</span>
            </Panel>
          ))}
        </div>

        <div className="grid-split">
          <Panel
            title="Recent runs"
            actions={
              <Link to="/runs" className="btn btn-ghost btn-sm">
                All runs
              </Link>
            }
          >
            {runs.length === 0 ? (
              <EmptyState
                title="No runs yet"
                art={
                  <>
                    <AgentIcon agent={leadAgent} size={26} />
                    {specialistOptions.slice(0, 4).map((o) => (
                      <AgentIcon key={o.value} agent={o.meta} size={26} />
                    ))}
                  </>
                }
                action={
                  <Button
                    icon="plus"
                    onClick={() => {
                      openNewRun();
                    }}
                  >
                    Start a run
                  </Button>
                }
              >
                The Lead triages your bug, hands off to a specialist per repo, and writes a root cause
                analysis.
              </EmptyState>
            ) : (
              <ul className="list">
                {runs.slice(0, RECENT_SHOWN).map((run) => (
                  <li key={run.id}>
                    <Link
                      to="/runs/$runId"
                      params={{ runId: run.id }}
                      search={{ tab: "conversation" }}
                      className="list-item"
                    >
                      <AgentIcon
                        agent={leadAgent}
                        status={RUN_STATUS[run.status].tone}
                        working={RUN_STATUS[run.status].active}
                      />
                      <span className="grow">
                        <span className="ellipsis run-title">{runTitle(run)}</span>
                        <span className="muted run-preview">
                          {run.projectId} · {run.environment} · {timeAgo(run.updatedAt)}
                        </span>
                      </span>
                      <StatusPill status={run.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <div className="stack">
            <Panel
              title="Waiting for you"
              actions={
                <Link to="/approvals" className="btn btn-ghost btn-sm">
                  Approvals
                </Link>
              }
            >
              {myPending.length === 0 ? (
                <p className="muted">
                  Nothing is waiting. Agents ask here before anything outside the read-only list runs.
                </p>
              ) : (
                <ul className="list">
                  {myPending.slice(0, 4).map((approval) => (
                    <li key={approval.id} className="list-item">
                      <Icon name="hand" size={16} className="approval-icon" />
                      <span className="mono ellipsis grow">
                        {toolLabel(approval.toolName)} · {JSON.stringify(approval.input).slice(0, 60)}
                      </span>
                      <Pill tone="warn">{timeAgo(approval.createdAt)}</Pill>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <Panel
              title="Projects"
              actions={
                <Link to="/projects" className="btn btn-ghost btn-sm">
                  Manage
                </Link>
              }
            >
              {projects.length === 0 ? (
                <p className="muted">
                  Add a project with its repos and environments to start debugging.{" "}
                  <Link to="/projects">Add a project</Link>
                </p>
              ) : (
                <ul className="list">
                  {projects.map((project) => (
                    <li key={project.id}>
                      <Link
                        to="/projects/$projectId"
                        params={{ projectId: project.id }}
                        search={{ tab: "general" }}
                        className="list-item"
                      >
                        <span className="logo-stack">
                          {project.repos.slice(0, 3).map((repo) => (
                            <BrandLogo key={repo.id} stack={repo.stack} />
                          ))}
                        </span>
                        <span className="grow">
                          <b>{project.name}</b>
                          <span className="muted run-preview">
                            {plural(project.repos.length, "repo")} ·{" "}
                            {project.environments.map((e) => e.kind).join(", ")}
                          </span>
                        </span>
                        <Pill>{plural(allRuns.filter((r) => r.projectId === project.id).length, "run")}</Pill>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>
        </div>
      </div>
    </>
  );
};
