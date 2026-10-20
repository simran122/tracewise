"use no memo";
// React Hook Form's `register` and `reset` keep field state outside React: the compiler would memoize `register(…)`
// so a field never re-registers after `reset` and shows stale or empty values (e.g. the saved Jira key).

import { zodResolver } from "@hookform/resolvers/zod";
import { ENV_LABEL, defaultRunEnvironment } from "../projects/environments.js";
import { useNavigate } from "@tanstack/react-router";
import type { UseMutationResult } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { Controller, useForm, useFormState, useWatch } from "react-hook-form";
import { ENVIRONMENT_KINDS, type EnvironmentKind, RUN_MODES } from "../../../shared/constants.js";
import { type RunSummary, type StartRunRequest, startRunRequestSchema } from "../../../shared/schemas/api.js";
import type { ProjectDto } from "../../../shared/schemas/project.js";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import {
  ALL_PROJECTS,
  closeNewRun,
  newRunDialog,
  projectFilter,
  type RunTriggerRef,
} from "../../app/ui-state.js";
import { errorText } from "../../shared/api/http.js";
import { useProjects, useSettings, useStartRun } from "../../shared/api/queries.js";
import { specialistOptions } from "../../shared/lib/agents.js";
import { useStore } from "../../shared/lib/store.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog, DialogError, DialogLoading } from "../../shared/ui/Dialog.js";
import { FieldFrame, TextArea } from "../../shared/ui/Field.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { MODE_HELP, MODE_LABELS } from "../../shared/lib/run-modes.js";
import { Select } from "../../shared/ui/Select.js";

const AUTO = "auto";

/** The environments a run on `project` can target; every kind until a project is chosen. */
const environmentsOf = (project: ProjectDto | undefined): readonly EnvironmentKind[] =>
  project?.environments.map((env) => env.kind) ?? ENVIRONMENT_KINDS;

/** The form's id: Start run sits in the dialog's footer, outside the form. */
const FORM_ID = "new-run-form";

interface NewRunFormProps {
  readonly projects: readonly ProjectDto[];
  readonly settings: AppSettings;
  readonly initialProjectId: string;
  readonly problem: string;
  /** When started from a Jira ticket (etc.): the run records its origin. */
  readonly trigger?: RunTriggerRef;
  readonly start: UseMutationResult<RunSummary, Error, StartRunRequest>;
}

/** Mounted when the dialog opens, so defaults come from the current settings and a refetch never wipes your typing. */
const NewRunForm = ({
  projects,
  settings,
  initialProjectId,
  problem,
  trigger,
  start,
}: NewRunFormProps): ReactElement => {
  const navigate = useNavigate();
  const form = useForm<StartRunRequest>({
    resolver: zodResolver(startRunRequestSchema),
    defaultValues: {
      projectId: initialProjectId,
      environment: defaultRunEnvironment(environmentsOf(projects.find((p) => p.id === initialProjectId))),
      problem,
      mode: settings.defaultMode,
      model: settings.defaultModel,
    },
  });
  const { errors } = useFormState({ control: form.control });
  const projectId = useWatch({ control: form.control, name: "projectId" });
  const mode = useWatch({ control: form.control, name: "mode" }) ?? "manual";
  const project = projects.find((p) => p.id === projectId);
  const environments = environmentsOf(project);

  const submit = form.handleSubmit((values) => {
    const request = trigger
      ? { ...values, triggerKind: trigger.kind, triggerReference: trigger.reference }
      : values;
    start.mutate(request, {
      onSuccess: (run) => {
        closeNewRun();
        void navigate({ to: "/runs/$runId", params: { runId: run.id }, search: { tab: "conversation" } });
      },
    });
  });

  return (
    <form id={FORM_ID} className="form-grid" onSubmit={(event) => void submit(event)} noValidate>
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
                onChange={(value) => {
                  field.onChange(value);
                  // Never keep an environment the newly chosen project doesn't have.
                  form.setValue(
                    "environment",
                    defaultRunEnvironment(environmentsOf(projects.find((p) => p.id === value))),
                  );
                }}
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
                options={environments.map((kind) => ({ value: kind, label: ENV_LABEL[kind] }))}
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
                value={field.value ?? "manual"}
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
      {start.error ? (
        <p className="field-error field-wide" role="alert">
          {errorText(start.error)}
        </p>
      ) : null}
    </form>
  );
};

export const NewRunDialog = (): ReactElement => {
  const state = useStore(newRunDialog);
  const filter = useStore(projectFilter);
  const projects = useProjects();
  const settings = useSettings();
  const start = useStartRun();
  const failed = projects.error ?? settings.error;
  return (
    <Dialog
      open={state.open}
      onClose={closeNewRun}
      title="New run"
      description="Describe the problem; the Lead writes the RCA."
      width="lg"
      footer={
        <>
          <Button variant="quiet" onClick={closeNewRun}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="play"
            busy={start.isPending}
            disabled={!projects.data || !settings.data}
            type="submit"
            form={FORM_ID}
          >
            Start run
          </Button>
        </>
      }
    >
      {projects.data && settings.data ? (
        <NewRunForm
          projects={projects.data}
          settings={settings.data}
          initialProjectId={
            state.projectId && projects.data.some((p) => p.id === state.projectId)
              ? state.projectId
              : filter !== ALL_PROJECTS && projects.data.some((p) => p.id === filter)
                ? filter
                : (projects.data[0]?.id ?? "")
          }
          problem={state.problem ?? ""}
          {...(state.trigger ? { trigger: state.trigger } : {})}
          start={start}
        />
      ) : failed ? (
        <DialogError message={errorText(failed)} />
      ) : (
        <DialogLoading />
      )}
    </Dialog>
  );
};
