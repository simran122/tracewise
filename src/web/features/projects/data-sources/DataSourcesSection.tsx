import { type ReactElement, useState } from "react";
import type { EnvironmentKind } from "../../../../shared/constants.js";
import {
  DATA_SOURCE_LABELS,
  type DataSourceDto,
  SECRET_FIELDS,
} from "../../../../shared/schemas/data-source.js";
import { errorText } from "../../../shared/api/http.js";
import { useSshKeys } from "../../../shared/api/ssh-keys.js";
import { Icon } from "../../../shared/ui/Icon.js";
import {
  useTestConnection,
  useClearCredential,
  useDataSources,
  useRemoveDataSource,
  useSaveCredential,
} from "../../../shared/api/data-sources.js";
import { Button } from "../../../shared/ui/Button.js";
import { DataSourceLogo } from "../../../shared/ui/DataSourceLogo.js";
import { Pill } from "../../../shared/ui/Pill.js";
import { SecretField } from "../../../shared/ui/SecretField.js";
import { DataSourceDialog } from "./DataSourceDialog.js";
import { summary } from "./fields.js";
import { HostKeyPrompt, LogTargetsPanel } from "./ServerAccess.js";

const SourceCard = ({
  projectId,
  source,
  onEdit,
}: {
  readonly projectId: string;
  readonly source: DataSourceDto;
  readonly onEdit: () => void;
}): ReactElement => {
  const save = useSaveCredential(projectId);
  const clear = useClearCredential(projectId);
  const remove = useRemoveDataSource(projectId);
  const test = useTestConnection(projectId);
  const [confirming, setConfirming] = useState(false);
  const ref = { environment: source.environment, id: source.id };
  const keys = useSshKeys().data ?? [];
  const sshKeyId = source.kind === "server" ? source.settings.sshKeyId : null;
  // A server using a saved key (Settings → SSH keys) stores no key of its own.
  const savedKey = sshKeyId === null ? null : (keys.find((k) => k.id === sshKeyId) ?? undefined);
  return (
    <article className="source-card" aria-label={source.name}>
      <header className="row">
        <DataSourceLogo kind={source.kind} size={20} />
        <span className="grow">
          <b>{source.name}</b> <span className="muted">{DATA_SOURCE_LABELS[source.kind]}</span>
          <span className="muted source-summary">{summary(source)}</span>
        </span>
        <Pill tone={source.ready ? "ok" : "warn"} dot>
          {source.ready ? "Ready" : "Needs credentials"}
        </Pill>
        <Button
          variant="quiet"
          size="sm"
          icon="activity"
          busy={test.isPending}
          disabled={!source.ready}
          onClick={() => {
            test.mutate(ref);
          }}
        >
          Test connection
        </Button>
        <Button variant="ghost" size="sm" icon="pencil" aria-label={`Edit ${source.name}`} onClick={onEdit} />
        <Button
          variant={confirming ? "danger" : "ghost"}
          size="sm"
          icon="trash-2"
          aria-label={confirming ? `Confirm removing ${source.name}` : `Remove ${source.name}`}
          busy={remove.isPending}
          onClick={() => {
            if (confirming) remove.mutate(ref);
            else setConfirming(true);
          }}
        >
          {confirming ? "Remove" : undefined}
        </Button>
      </header>
      {source.kind === "server" && source.hostKey ? (
        <span className="muted host-key-trusted">
          <Icon name="shield-check" size={14} /> Host key trusted · <code>{source.hostKey}</code>
        </span>
      ) : null}
      {test.data?.hostKey ? (
        <HostKeyPrompt
          projectId={projectId}
          source={source}
          fingerprint={test.data.hostKey.fingerprint}
          changed={test.data.hostKey.changed}
          onTrusted={() => {
            test.mutate(ref);
          }}
        />
      ) : test.data || test.error ? (
        <div className="test-result" role="status">
          {test.data ? (
            <>
              <span className={test.data.ok ? "test-ok" : "test-fail"}>
                <Icon name={test.data.ok ? "circle-check" : "circle-x"} size={15} />
                {test.data.ok ? "Connected" : "Couldn't connect"}: {test.data.summary}
              </span>
              {test.data.warnings.map((warning) => (
                <span key={warning} className="test-warning">
                  <Icon name="triangle-alert" size={15} />
                  {warning}
                </span>
              ))}
            </>
          ) : (
            <span className="test-fail">{errorText(test.error)}</span>
          )}
        </div>
      ) : null}
      {source.kind === "server" && source.hostKey ? (
        <LogTargetsPanel projectId={projectId} source={source} discovered={test.data?.discovered ?? []} />
      ) : null}
      {savedKey !== null ? (
        <span className="muted saved-key-line">
          <Icon name="key-round" size={14} /> SSH key: <b>{savedKey?.name ?? sshKeyId}</b>
          {savedKey ? <code>{savedKey.fingerprint}</code> : null}
        </span>
      ) : (
        <div className="form-grid">
          {SECRET_FIELDS[source.kind].map((spec) => {
            const status = source.credentials[spec.field];
            return (
              <SecretField
                key={`${source.id}-${spec.field}-${status?.updatedAt ?? "none"}`}
                label={spec.label}
                placeholder={spec.placeholder}
                multiline={spec.multiline ?? false}
                saved={status?.saved ?? false}
                updatedAt={status?.updatedAt ?? null}
                onSave={(value) => save.mutateAsync({ ...ref, field: spec.field, value })}
                onClear={() => clear.mutateAsync({ ...ref, field: spec.field })}
              />
            );
          })}
        </div>
      )}
    </article>
  );
};

/** An environment's databases, Coroot and servers. Changes save right away (not with the project's Save). */
export const DataSourcesSection = ({
  projectId,
  environment,
  saved,
}: {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  /** The environment exists in the saved project (data sources attach to saved environments only). */
  readonly saved: boolean;
}): ReactElement => {
  const { data: all = [] } = useDataSources(projectId, saved);
  const sources = all.filter((s) => s.environment === environment);
  const [dialog, setDialog] = useState<{ readonly source?: DataSourceDto } | null>(null);
  return (
    <section className="field-wide data-sources" aria-label="Data sources">
      <div className="env-urls-head">
        <span className="label">Data sources</span>
        <span className="field-hint">
          Databases, Coroot and servers agents may read (read-only). Saved right away.
        </span>
      </div>
      {!saved ? (
        <p className="muted">Save the project first, then add this environment's data sources here.</p>
      ) : (
        <>
          {sources.length === 0 ? <p className="muted">No data sources yet.</p> : null}
          {sources.map((source) => (
            <SourceCard
              key={source.id}
              projectId={projectId}
              source={source}
              onEdit={() => {
                setDialog({ source });
              }}
            />
          ))}
          <div>
            <Button
              size="sm"
              icon="plus"
              onClick={() => {
                setDialog({});
              }}
            >
              Add data source
            </Button>
          </div>
        </>
      )}
      {dialog ? (
        <DataSourceDialog
          projectId={projectId}
          environment={environment}
          {...(dialog.source ? { source: dialog.source } : {})}
          onClose={() => {
            setDialog(null);
          }}
        />
      ) : null}
    </section>
  );
};
