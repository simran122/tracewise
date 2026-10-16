import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { Controller, useForm, useFormState, useWatch } from "react-hook-form";
import { ENVIRONMENT_KINDS, RUN_MODES } from "../../../shared/constants.js";
import { type StartRunRequest, startRunRequestSchema } from "../../../shared/schemas/api.js";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { ALL_PROJECTS, closeNewRun, newRunDialog, projectFilter } from "../../app/ui-state.js";
import { errorText } from "../../shared/api/http.js";
import { useProjects, useSettings, useStartRun } from "../../shared/api/queries.js";
import { specialistOptions } from "../../shared/lib/agents.js";
import { useStore } from "../../shared/lib/store.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { FieldFrame, TextArea } from "../../shared/ui/Field.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Select } from "../../shared/ui/Select.js";
import { toast } from "../../shared/ui/Toast.js";

const AUTO = "auto";

const MODE_LABELS: Readonly<Record<(typeof RUN_MODES)[number], string>> = {
  investigate: "Investigate",
  approve: "Ask first",
  autoEdits: "Auto edits",
};

const MODE_HELP: Readonly<Record<(typeof RUN_MODES)[number], string>> = {
  investigate: "Read-only: agents look, never change anything.",
  approve: "Anything outside the read-only list waits for your Approve.",
  autoEdits: "Edits inside the repo are accepted; commands still ask.",
};

const ENV_LABELS: Readonly<Record<(typeof ENVIRONMENT_KINDS)[number], string>> = {
  local: "Local",
  staging: "Staging",
  production: "Production",
};

interface NewRunFormProps {
  readonly projects: readonly ProjectDto[];
  readonly settings: AppSettings;
  readonly initialProjectId: string;
  readonly problem: string;
}

/** Mounted when the dialog opens, so defaults come from the current settings and a refetch never wipes your typing. */
const NewRunForm = ({ projects, settings, initialProjectId, problem }: NewRunFormProps): ReactElement => {
  const start = useStartRun();
  const navigate = useNavigate();
  const form = useForm<StartRunRequest>({
    resolver: zodResolver(startRunRequestSchema),
    defaultValues: {
      projectId: initialProjectId,
      environment: "local",
      problem,
      mode: settings.defaultMode,
      model: settings.defaultModel,
    },
  });
  const { errors } = useFormState({ control: form.control });
  const projectId = useWatch({ control: form.control, name: "projectId" });
  const mode = useWatch({ control: form.control, name: "mode" }) ?? "approve";
  const project = projects.find((p) => p.id === projectId);
  const environments = project?.environments.map((env) => env.kind) ?? ENVIRONMENT_KINDS;

  const submit = form.handleSubmit((values) => {
    start.mutate(values, {
      onSuccess: (run) => {
        closeNewRun();
        toast("Run started. The Lead is triaging.", "ok");
        void navigate({ to: "/runs/$runId", params: { runId: run.id }, search: { tab: "conversation" } });
      },
      onError: (error) => {
        toast(errorText(error), "err");
      },
    });
  });

  return (
    <>
      <form id="new-run-form" className="form-grid" onSubmit={(event) => void submit(event)} noValidate>
        <Controller
          control={form.control}
          name="projectId"
          render={({ field, fieldState }) => (
            <FieldFrame label="Project" error={fieldState.error ? "Choose a project" : undefined}>
              {({ id }) => (
                <Select
                  id={id}
                  options={projects.map((p) => ({
                    value: p.id,
                    label: p.name,
                    hint: `${p.repos.length} repos`,
                    ...(p.repos[0] ? { icon: <BrandLogo stack={p.repos[0].stack} size={16} /> } : {}),
                  }))}
                  value={field.value || null}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  invalid={Boolean(fieldState.error)}
                  placeholder={projects.length === 0 ? "Add a project first" : "Choose…"}
                />
              )}
            </FieldFrame>
          )}
        />
        <Controller
          control={form.control}
          name="environment"
          render={({ field }) => (
            <FieldFrame
              group
              label="Environment"
              hint={field.value === "production" ? "Production is read-only." : undefined}
            >
              {({ labelId }) => (
                <SegmentedControl
                  label={{ labelledBy: labelId }}
                  options={environments.map((kind) => ({ value: kind, label: ENV_LABELS[kind] }))}
                  value={field.value}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <TextArea
          label="Problem"
          wide
          rows={5}
          placeholder="What's wrong, where you saw it, error text, since when…"
          data-autofocus
          error={errors.problem ? "Describe the problem" : undefined}
          {...form.register("problem")}
        />
        <Controller
          control={form.control}
          name="mode"
          render={({ field }) => (
            <FieldFrame group label="Mode" hint={MODE_HELP[mode]}>
              {({ labelId }) => (
                <SegmentedControl
                  label={{ labelledBy: labelId }}
                  options={RUN_MODES.map((m) => ({ value: m, label: MODE_LABELS[m] }))}
                  value={field.value ?? "approve"}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <Controller
          control={form.control}
          name="model"
          render={({ field }) => (
            <FieldFrame group label="Model" hint="Opus for the deepest analysis.">
              {({ labelId }) => (
                <SegmentedControl
                  label={{ labelledBy: labelId }}
                  options={[
                    { value: "opus", label: "Opus" },
                    { value: "sonnet", label: "Sonnet" },
                  ]}
                  value={field.value ?? "opus"}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <Controller
          control={form.control}
          name="pinnedSpecialist"
          render={({ field }) => (
            <FieldFrame label="Specialist" hint="Auto lets the Lead pick per repo.">
              {({ id }) => (
                <Select
                  id={id}
                  options={[
                    { value: AUTO, label: "Auto" },
                    ...specialistOptions.map((o) => ({
                      value: o.value,
                      label: o.meta.name,
                      icon: <AgentIcon agent={o.meta} size={16} />,
                    })),
                  ]}
                  value={field.value ?? AUTO}
                  onChange={(value) => {
                    field.onChange(value === AUTO ? undefined : value);
                  }}
                />
              )}
            </FieldFrame>
          )}
        />
      </form>
      <footer className="dialog-foot dialog-foot-inline">
        <Button variant="quiet" onClick={closeNewRun}>
          Cancel
        </Button>
        <Button variant="primary" icon="play" busy={start.isPending} type="submit" form="new-run-form">
          Start run
        </Button>
      </footer>
    </>
  );
};

export const NewRunDialog = (): ReactElement => {
  const state = useStore(newRunDialog);
  const filter = useStore(projectFilter);
  const projects = useProjects().data;
  const settings = useSettings().data;
  return (
    <Dialog
      open={state.open}
      onClose={closeNewRun}
      title="New run"
      description="Describe the problem. The Lead triages it across the project's repos and writes an RCA."
      width="lg"
    >
      {projects && settings ? (
        <NewRunForm
          projects={projects}
          settings={settings}
          initialProjectId={
            filter !== ALL_PROJECTS && projects.some((p) => p.id === filter)
              ? filter
              : (projects[0]?.id ?? "")
          }
          problem={state.problem ?? ""}
        />
      ) : (
        <div className="skeleton" style={{ height: 320 }} aria-hidden="true" />
      )}
    </Dialog>
  );
};
