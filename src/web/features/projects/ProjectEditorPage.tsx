import { zodResolver } from "@hookform/resolvers/zod";
import { Link, getRouteApi, useNavigate } from "@tanstack/react-router";
import { type ChangeEvent, type ReactElement, useEffect } from "react";
import {
  type Control,
  Controller,
  type UseFormReturn,
  useFieldArray,
  useForm,
  useFormState,
  useWatch,
} from "react-hook-form";
import type { z } from "zod";
import { ENVIRONMENT_KINDS, type EnvironmentKind } from "../../../shared/constants.js";
import {
  type ProjectDto,
  projectSchema,
  repoRoleSchema,
  repoStackSchema,
} from "../../../shared/schemas/project.js";
import { uniqueSlug } from "../../../shared/slug.js";
import { NEW_PROJECT_ID, type ProjectTab } from "../../app/routes.js";
import { errorText } from "../../shared/api/http.js";
import { useCreateProject, useProjects, useSaveProject } from "../../shared/api/queries.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Button } from "../../shared/ui/Button.js";
import { FieldFrame, TextField } from "../../shared/ui/Field.js";
import { PageHeader, Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Select } from "../../shared/ui/Select.js";
import { Switch } from "../../shared/ui/Switch.js";
import { Tabs } from "../../shared/ui/Tabs.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";
import { DataSourcesSection } from "./data-sources/DataSourcesSection.js";
import { ACCESS_LOCKED, ENV_ACCESS_LABEL, ENV_LABEL, ENV_TONE } from "./environments.js";

type ProjectInput = z.input<typeof projectSchema>;
type Form = UseFormReturn<ProjectInput, unknown, ProjectDto>;

const projectRoute = getRouteApi("/projects/$projectId");

const BLANK: ProjectInput = {
  id: "",
  name: "",
  repos: [{ id: "", name: "", role: "frontend", stack: "react", localPath: "", primary: true }],
  environments: [{ kind: "local", access: "readWrite", urls: [], sites: [] }],
};

const TABS: readonly { readonly value: ProjectTab; readonly label: string }[] = [
  { value: "general", label: "General" },
  { value: "environments", label: "Environments" },
];

/** Which tab holds each top-level field, so a failed save opens the tab with the first error. */
const TAB_OF_FIELD: Readonly<Record<keyof ProjectInput, ProjectTab>> = {
  id: "general",
  name: "general",
  jiraProjectKey: "general",
  repos: "general",
  environments: "environments",
};

/**
 * Ids are generated from names, never typed: "Billing Service" → "billing-service" (then "-2", "-3" when taken).
 * A saved id never changes: URLs and past runs refer to it.
 */
const generateProjectId =
  (form: Form, taken: ReadonlySet<string>) =>
  (event: ChangeEvent<HTMLInputElement>): void => {
    form.setValue("id", uniqueSlug(event.target.value, taken), {
      shouldValidate: Boolean(form.getFieldState("id").error),
    });
  };

const generateRepoId =
  (form: Form, index: number, savedIds: ReadonlySet<string>) =>
  (event: ChangeEvent<HTMLInputElement>): void => {
    const previous = form.getValues(`repos.${index}.id`);
    if (savedIds.has(previous)) return;
    const others = new Set(
      form
        .getValues("repos")
        .filter((_repo, i) => i !== index)
        .map((repo) => repo.id),
    );
    const next = uniqueSlug(event.target.value, others);
    form.setValue(`repos.${index}.id`, next, {
      shouldValidate: Boolean(form.getFieldState(`repos.${index}.id`).error),
    });
  };

/** The id rule fails only when the name has no letters or digits; say so on the Name field. */
const nameError = (
  name: { readonly message?: string } | undefined,
  id: { readonly message?: string } | undefined,
): string | undefined => name?.message ?? (id ? "Use at least one letter or digit in the name." : undefined);

const message = (error: { readonly message?: string } | undefined): string | undefined => error?.message;

// ---------------------------------------------------------------- General
/** Project details and its repos on one tab. */
const GeneralTab = ({ form, isNew }: { readonly form: Form; readonly isNew: boolean }): ReactElement => (
  <div className="editor-sections">
    <ProjectPanel form={form} isNew={isNew} />
    <ReposSection form={form} />
  </div>
);

const ProjectPanel = ({ form, isNew }: { readonly form: Form; readonly isNew: boolean }): ReactElement => {
  const { errors } = useFormState({ control: form.control });
  const id = useWatch({ control: form.control, name: "id" });
  const takenIds = new Set((useProjects().data ?? []).map((project) => project.id));
  return (
    <Panel title="Project">
      <div className="form-grid">
        <TextField
          label="Project name"
          placeholder="Sample Shop"
          hint={id ? `Id: ${id}${isNew ? "" : " (fixed)"}` : "The id is made from the name."}
          error={nameError(errors.name, errors.id)}
          {...form.register("name", isNew ? { onChange: generateProjectId(form, takenIds) } : {})}
        />
        <TextField
          label="Jira project key"
          placeholder="SHOP"
          hint="Optional. Used from P5 to list your tickets."
          error={message(errors.jiraProjectKey)}
          {...form.register("jiraProjectKey", { setValueAs: (value: string) => value.trim() || undefined })}
        />
      </div>
    </Panel>
  );
};

// ---------------------------------------------------------------- Repos
const RepoCard = ({
  form,
  index,
  onRemove,
  canRemove,
}: {
  readonly form: Form;
  readonly index: number;
  readonly onRemove: () => void;
  readonly canRemove: boolean;
}): ReactElement => {
  const { errors, defaultValues } = useFormState({ control: form.control });
  const repoErrors = errors.repos?.[index];
  const savedIds = new Set(
    (defaultValues?.repos ?? []).map((repo) => repo?.id).filter((id): id is string => Boolean(id)),
  );
  const stack = useWatch({ control: form.control, name: `repos.${index}.stack` });
  const name = useWatch({ control: form.control, name: `repos.${index}.name` });
  const id = useWatch({ control: form.control, name: `repos.${index}.id` });
  return (
    <Panel
      title={
        <span className="row">
          <BrandLogo stack={stack} />
          {name || "New repo"}
        </span>
      }
      actions={
        canRemove ? (
          <Button variant="ghost" size="sm" icon="trash-2" onClick={onRemove}>
            Remove
          </Button>
        ) : null
      }
    >
      <div className="form-grid">
        <TextField
          label="Repo name"
          placeholder="Shop Web"
          hint={id ? `Id: ${id}${savedIds.has(id) ? " (fixed)" : ""}` : "The id is made from the name."}
          error={nameError(repoErrors?.name, repoErrors?.id)}
          {...form.register(`repos.${index}.name`, { onChange: generateRepoId(form, index, savedIds) })}
        />
        <Controller
          control={form.control}
          name={`repos.${index}.role`}
          render={({ field }) => (
            <FieldFrame label="Role">
              {({ id }) => (
                <Select
                  id={id}
                  options={repoRoleSchema.options.map((role) => ({ value: role, label: role }))}
                  value={field.value}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <Controller
          control={form.control}
          name={`repos.${index}.stack`}
          render={({ field }) => (
            <FieldFrame label="Stack">
              {({ id }) => (
                <Select
                  id={id}
                  options={repoStackSchema.options.map((s) => ({
                    value: s,
                    label: s,
                    icon: <BrandLogo stack={s} size={16} />,
                  }))}
                  value={field.value}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <Controller
          control={form.control}
          name={`repos.${index}.primary`}
          render={({ field }) => (
            <FieldFrame label="Primary repo" hint="The Lead starts here; other repos are readable from it.">
              {({ id }) => (
                <Switch
                  id={id}
                  label="Primary repo"
                  checked={field.value ?? false}
                  onChange={field.onChange}
                />
              )}
            </FieldFrame>
          )}
        />
        <TextField
          label="Local path"
          wide
          className="mono"
          placeholder="/Users/you/code/shop-web"
          hint="Absolute path on this Mac; its CLAUDE.md applies."
          error={message(repoErrors?.localPath)}
          {...form.register(`repos.${index}.localPath`)}
        />
      </div>
    </Panel>
  );
};

const ReposSection = ({ form }: { readonly form: Form }): ReactElement => {
  const repos = useFieldArray({ control: form.control, name: "repos" });
  const { errors } = useFormState({ control: form.control });
  const reposError = errors.repos?.root ?? errors.repos;
  return (
    <section className="stack" aria-labelledby="repos-heading">
      <div className="section-head">
        <h2 id="repos-heading">Repos</h2>
      </div>
      {reposError?.message ? (
        <p className="field-error" role="alert">
          {reposError.message}
        </p>
      ) : null}
      {repos.fields.map((field, index) => (
        <RepoCard
          key={field.id}
          form={form}
          index={index}
          canRemove={repos.fields.length > 1}
          onRemove={() => {
            repos.remove(index);
          }}
        />
      ))}
      <div>
        <Button
          icon="plus"
          onClick={() => {
            repos.append({ id: "", name: "", role: "backend", stack: "node", localPath: "", primary: false });
          }}
        >
          Add repo
        </Button>
      </div>
    </section>
  );
};

// ---------------------------------------------------------------- Environments
const URL_PLACEHOLDER: Readonly<Record<EnvironmentKind, string>> = {
  local: "http://localhost:3000",
  dev: "https://dev.example.com",
  staging: "https://staging.example.com",
  production: "https://example.com",
};

/** The two address lists of an environment (lookup map): the app itself, and other sites to look at only. */
const URL_LISTS = {
  urls: {
    title: "App URLs",
    hint: "Where the app runs; agents open these in Chrome.",
    empty: "No URLs yet.",
    add: "Add URL",
    labelPlaceholder: "e.g. Web app, Admin panel, API",
  },
  sites: {
    title: "Other sites (look only)",
    hint: "Grafana, Sentry…: agents may look, never click or type.",
    empty: "No other sites.",
    add: "Add site",
    labelPlaceholder: "e.g. Grafana, Sentry, Coroot",
  },
} as const;

/** One address list of an environment: a label (what's there) and the address, as many as needed. */
const UrlList = ({
  form,
  envIndex,
  kind,
  list,
}: {
  readonly form: Form;
  readonly envIndex: number;
  readonly kind: EnvironmentKind;
  readonly list: keyof typeof URL_LISTS;
}): ReactElement => {
  const copy = URL_LISTS[list];
  const urls = useFieldArray({ control: form.control, name: `environments.${envIndex}.${list}` });
  const { errors } = useFormState({ control: form.control });
  const urlErrors = errors.environments?.[envIndex]?.[list];
  return (
    <div className="field-wide env-urls">
      <div className="env-urls-head">
        <span className="label">{copy.title}</span>
        <span className="field-hint">{copy.hint}</span>
      </div>
      {urls.fields.length === 0 ? <p className="muted">{copy.empty}</p> : null}
      {urls.fields.map((field, urlIndex) => (
        <div key={field.id} className="url-row">
          <TextField
            label="Label"
            placeholder={copy.labelPlaceholder}
            error={message(urlErrors?.[urlIndex]?.label)}
            {...form.register(`environments.${envIndex}.${list}.${urlIndex}.label`)}
          />
          <TextField
            label="URL"
            className="mono"
            placeholder={list === "urls" ? URL_PLACEHOLDER[kind] : "https://grafana.example.com"}
            error={message(urlErrors?.[urlIndex]?.url)}
            {...form.register(`environments.${envIndex}.${list}.${urlIndex}.url`)}
          />
          <Button
            variant="ghost"
            size="sm"
            icon="trash-2"
            className="url-remove"
            aria-label={`Remove ${list === "urls" ? "URL" : "site"} ${urlIndex + 1}`}
            onClick={() => {
              urls.remove(urlIndex);
            }}
          />
        </div>
      ))}
      <div>
        <Button
          size="sm"
          icon="plus"
          onClick={() => {
            urls.append({ label: "", url: "" });
          }}
        >
          {copy.add}
        </Button>
      </div>
    </div>
  );
};

const EnvironmentCard = ({
  kind,
  control,
  form,
}: {
  readonly kind: EnvironmentKind;
  readonly control: Control<ProjectInput, unknown, ProjectDto>;
  readonly form: Form;
}): ReactElement => {
  const environments = useWatch({ control, name: "environments" });
  const index = environments.findIndex((env) => env.kind === kind);
  const env = environments[index];
  const locked = ACCESS_LOCKED[kind];
  const { isSubmitted } = useFormState({ control });
  const { projectId } = projectRoute.useParams();
  const savedProject = useProjects().data?.find((p) => p.id === projectId);

  const setEnvironments = (next: ProjectInput["environments"]): void => {
    form.setValue("environments", next, { shouldDirty: true, shouldValidate: isSubmitted });
  };
  const toggle = (on: boolean): void => {
    setEnvironments(
      on
        ? [...environments, { kind, access: locked ?? "readWrite", urls: [], sites: [] }]
        : environments.filter((e) => e.kind !== kind),
    );
  };
  return (
    <Panel
      className="env-card"
      title={
        <span className="row">
          <Pill tone={ENV_TONE[kind]} dot>
            {ENV_LABEL[kind]}
          </Pill>
          {env ? (
            <span className="muted">{ENV_ACCESS_LABEL[env.access]}</span>
          ) : (
            <span className="muted">not set up</span>
          )}
        </span>
      }
      actions={<Switch label={`${ENV_LABEL[kind]} environment`} checked={Boolean(env)} onChange={toggle} />}
    >
      {env ? (
        <div className="form-grid">
          <FieldFrame
            group
            label="Agent access"
            hint={locked ? "Production is read-only everywhere." : undefined}
          >
            {({ labelId }) => (
              <SegmentedControl
                label={{ labelledBy: labelId }}
                options={(locked ? [locked] : (["readWrite", "readOnly"] as const)).map((access) => ({
                  value: access,
                  label: ENV_ACCESS_LABEL[access],
                }))}
                value={env.access}
                onChange={(access) => {
                  form.setValue(`environments.${index}.access`, access, { shouldDirty: true });
                }}
              />
            )}
          </FieldFrame>
          <UrlList key={`${kind}-${index}-urls`} form={form} envIndex={index} kind={kind} list="urls" />
          <UrlList key={`${kind}-${index}-sites`} form={form} envIndex={index} kind={kind} list="sites" />
          <DataSourcesSection
            projectId={projectId}
            environment={kind}
            saved={savedProject?.environments.some((e) => e.kind === kind) ?? false}
          />
        </div>
      ) : (
        <p className="muted">Turn on to let runs target {ENV_LABEL[kind].toLowerCase()}.</p>
      )}
    </Panel>
  );
};

const EnvironmentsTab = ({ form }: { readonly form: Form }): ReactElement => (
  <div className="stack">
    {ENVIRONMENT_KINDS.map((kind) => (
      <EnvironmentCard key={kind} kind={kind} control={form.control} form={form} />
    ))}
  </div>
);

// ---------------------------------------------------------------- Page
const TAB_VIEWS: Readonly<
  Record<ProjectTab, (props: { readonly form: Form; readonly isNew: boolean }) => ReactElement>
> = {
  general: GeneralTab,
  environments: EnvironmentsTab,
};

export const ProjectEditorPage = (): ReactElement => {
  const { projectId } = projectRoute.useParams();
  const { tab } = projectRoute.useSearch();
  const navigate = useNavigate();
  const { data: projects, isPending } = useProjects();
  const isNew = projectId === NEW_PROJECT_ID;
  const [note, setNote] = useNote();
  const update = useSaveProject();
  const create = useCreateProject();
  const existing = projects?.find((p) => p.id === projectId);

  const form: Form = useForm<ProjectInput, unknown, ProjectDto>({
    resolver: zodResolver(projectSchema),
    defaultValues: BLANK,
  });
  const { isDirty } = useFormState({ control: form.control });

  useEffect(() => {
    if (existing) form.reset(existing);
  }, [existing, form]);

  const goTo = (next: ProjectTab): void => {
    void navigate({
      to: "/projects/$projectId",
      params: { projectId },
      search: { tab: next },
      replace: true,
    });
  };

  const submit = form.handleSubmit(
    (project) => {
      // New projects are created (never replacing another); existing ones are updated.
      (isNew ? create.mutate : update.mutate)(project, {
        onSuccess: () => {
          setNote({ tone: "ok", text: "Saved" });
          form.reset(project);
          if (isNew)
            void navigate({ to: "/projects/$projectId", params: { projectId: project.id }, search: { tab } });
        },
        onError: (error) => {
          setNote({ tone: "err", text: errorText(error) });
        },
      });
    },
    (errors) => {
      const first = (Object.keys(errors) as (keyof ProjectInput)[])[0];
      if (first) goTo(TAB_OF_FIELD[first]);
      setNote({ tone: "err", text: "Some fields need attention" });
    },
  );

  if (isPending)
    return (
      <div className="loading" role="status">
        Loading…
      </div>
    );
  if (!isNew && !existing) {
    return (
      <div className="page-body">
        <p>
          No project <code>{projectId}</code>. <Link to="/projects">Back to projects</Link>
        </p>
      </div>
    );
  }
  const View = TAB_VIEWS[tab];
  return (
    <form className="page project-editor" onSubmit={(event) => void submit(event)} noValidate>
      <PageHeader
        title={isNew ? "New project" : (existing?.name ?? projectId)}
        subtitle={isNew ? "Repos and environments the agents may work with." : `Project id ${projectId}`}
        actions={
          <>
            <InlineNote note={note} />
            <Link to="/projects" className="btn btn-quiet">
              Cancel
            </Link>
            <Button
              type="submit"
              variant="primary"
              icon="check"
              busy={create.isPending || update.isPending}
              disabled={!isNew && !isDirty}
            >
              Save
            </Button>
          </>
        }
      />
      <Tabs label="Project sections" items={TABS} value={tab} onChange={goTo}>
        <div className="page-body editor-body">
          <View form={form} isNew={isNew} />
        </div>
      </Tabs>
    </form>
  );
};
