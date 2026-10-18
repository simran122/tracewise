import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactElement, useState } from "react";
import { SELF_HEAL_PROJECT_ID } from "../../../shared/constants.js";
import type { RunDetail } from "../../../shared/schemas/api.js";
import {
  useDeleteRun,
  useProjects,
  useRestartForSelfHeal,
  useStopRun,
} from "../../shared/api/queries.js";
import { leadAgent } from "../../shared/lib/agents.js";
import { cx } from "../../shared/lib/cx.js";
import { EFFORT_LABELS, MODE_LABELS } from "../../shared/lib/run-modes.js";
import { PHASE_STEPS, RUN_STATUS, isLive, phaseIndex } from "../../shared/lib/status.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { Button } from "../../shared/ui/Button.js";
import { Pill, StatusPill } from "../../shared/ui/Pill.js";
import { ENV_TONE } from "../projects/environments.js";
import { runTitle } from "./run-title.js";

export const RunHeader = ({ run }: { readonly run: RunDetail }): ReactElement => {
  const project = useProjects().data?.find((p) => p.id === run.projectId);
  const stop = useStopRun();
  const remove = useDeleteRun();
  const restart = useRestartForSelfHeal();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [restartConfirming, setRestartConfirming] = useState(false);
  const status = RUN_STATUS[run.status];
  // A self-heal run whose fix is applied can be loaded by rebuilding and restarting Tracewise — with your confirm.
  const canRestart =
    run.projectId === SELF_HEAL_PROJECT_ID &&
    (run.rca?.fix.status === "applied" || run.rca?.fix.status === "partial");
  // A finished or failed run keeps the furthest phase it reached.
  const reached = run.rca ? 3 : run.investigations.length > 0 ? 1 : run.triage ? 0 : -1;
  const current = phaseIndex(run.status, reached);
  return (
    <header className="run-head">
      <AgentIcon agent={leadAgent} size={26} status={status.tone} working={status.active} />
      <div className="grow">
        <h1 className="ellipsis">{runTitle(run)}</h1>
        <div className="row run-meta">
          <Link
            to="/projects/$projectId"
            params={{ projectId: run.projectId }}
            search={{ tab: "general" }}
            className="pill tone-neutral"
          >
            {project?.name ?? run.projectId}
          </Link>
          <Pill tone={ENV_TONE[run.environment]}>{run.environment}</Pill>
          <Pill>{run.effort ? `${run.model} · ${EFFORT_LABELS[run.effort]}` : run.model}</Pill>
          <Pill tone={run.mode === "auto" ? "warn" : "neutral"}>{MODE_LABELS[run.mode]}</Pill>
          {run.sandbox ? <Pill tone="ok">sandbox</Pill> : null}
        </div>
      </div>
      <ol className="phases" aria-label="Progress">
        {PHASE_STEPS.map((step, index) => (
          <li
            key={step.key}
            className={cx("phase", index < current && "phase-done", index === current && "phase-now")}
            aria-current={index === current ? "step" : undefined}
          >
            {step.label}
          </li>
        ))}
      </ol>
      <StatusPill status={run.status} />
      {canRestart ? (
        <Button
          variant={restartConfirming ? "danger" : "primary"}
          size="sm"
          icon="refresh-cw"
          busy={restart.isPending}
          onClick={() => {
            if (!restartConfirming) {
              setRestartConfirming(true);
              return;
            }
            restart.mutate();
          }}
        >
          {restartConfirming ? "Rebuild & restart now" : "Apply & restart"}
        </Button>
      ) : null}
      {isLive(run.status) ? (
        <Button
          variant="quiet"
          size="sm"
          icon="square"
          busy={stop.isPending}
          onClick={() => {
            stop.mutate(run.id);
          }}
        >
          Stop
        </Button>
      ) : (
        <Button
          variant={confirming ? "danger" : "ghost"}
          size="sm"
          icon="trash-2"
          busy={remove.isPending}
          aria-label={confirming ? "Confirm deleting this run" : "Delete this run"}
          onClick={() => {
            if (!confirming) {
              setConfirming(true);
              return;
            }
            // Leave the run's page first, so its detail query can't refetch the now-deleted run and 404.
            void navigate({ to: "/runs" });
            remove.mutate(run.id);
          }}
        >
          {confirming ? "Delete run" : undefined}
        </Button>
      )}
    </header>
  );
};
