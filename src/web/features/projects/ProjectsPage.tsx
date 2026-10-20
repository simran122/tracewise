import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import { NEW_PROJECT_ID } from "../../app/routes.js";
import { openNewRun, setProjectFilter } from "../../app/ui-state.js";
import { useProjects, useRuns } from "../../shared/api/queries.js";
import { plural } from "../../shared/lib/format.js";
import { TimeAgo } from "../../shared/ui/TimeAgo.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader, Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { ENV_ACCESS_LABEL, ENV_TONE } from "./environments.js";

const ProjectCard = ({
  project,
  runCount,
  lastRun,
}: {
  readonly project: ProjectDto;
  readonly runCount: number;
  readonly lastRun: string | null;
}): ReactElement => (
  <Panel
    as="article"
    className="project-card"
    title={
      <Link
        to="/projects/$projectId"
        params={{ projectId: project.id }}
        search={{ tab: "general" }}
        className="card-link"
      >
        {project.name}
      </Link>
    }
    actions={
      <Button
        size="sm"
        variant="quiet"
        icon="play"
        onClick={() => {
          setProjectFilter(project.id);
          openNewRun();
        }}
      >
        Debug
      </Button>
    }
  >
    <ul className="list">
      {project.repos.map((repo) => (
        <li key={repo.id} className="list-item">
          <BrandLogo stack={repo.stack} />
          <span className="grow">
            <b>{repo.name}</b> <span className="muted">{repo.role}</span>
            <span className="mono muted ellipsis repo-path" title={repo.localPath}>
              {repo.localPath}
            </span>
          </span>
          {repo.primary ? <Pill tone="run">primary</Pill> : null}
        </li>
      ))}
    </ul>
    <div className="row">
      {project.environments.map((env) => (
        <Pill key={env.kind} tone={ENV_TONE[env.kind]}>
          {env.kind} · {ENV_ACCESS_LABEL[env.access]}
        </Pill>
      ))}
    </div>
    <p className="muted">
      {plural(runCount, "run")}
      {lastRun ? (
        <>
          {" · last "}
          <TimeAgo iso={lastRun} />
        </>
      ) : null}
      {project.jiraProjectKey ? ` · Jira ${project.jiraProjectKey}` : ""}
    </p>
  </Panel>
);

export const ProjectsPage = (): ReactElement => {
  const { data: projects = [], isPending } = useProjects();
  const runs = useRuns().data ?? [];
  return (
    <>
      <PageHeader
        title="Projects"
        subtitle="Repos and environments agents work in."
        actions={
          <Link
            to="/projects/$projectId"
            params={{ projectId: NEW_PROJECT_ID }}
            search={{ tab: "general" }}
            className="btn btn-primary"
          >
            <Icon name="plus" size={16} />
            New project
          </Link>
        }
      />
      <div className="page-body">
        {isPending ? null : projects.length === 0 ? (
          <EmptyState
            title="Add your first project"
            art={
              <>
                <BrandLogo stack="react" size={26} />
                <BrandLogo stack="node" size={26} />
                <BrandLogo stack="python" size={26} />
              </>
            }
            action={
              <Link
                to="/projects/$projectId"
                params={{ projectId: NEW_PROJECT_ID }}
                search={{ tab: "general" }}
                className="btn btn-primary"
              >
                New project
              </Link>
            }
          >
            Add your repos, their paths and environments.
          </EmptyState>
        ) : (
          <div className="grid-cards">
            {projects.map((project) => {
              const own = runs.filter((run) => run.projectId === project.id);
              return (
                <ProjectCard
                  key={project.id}
                  project={project}
                  runCount={own.length}
                  lastRun={own[0]?.updatedAt ?? null}
                />
              );
            })}
          </div>
        )}
      </div>
    </>
  );
};
