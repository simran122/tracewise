import { type ReactElement, useState } from "react";
import type { EnvironmentKind } from "../../../../shared/constants.js";
import {
  DATA_SOURCE_KINDS,
  DATA_SOURCE_LABELS,
  DEFAULT_SETTINGS,
  type DataSourceDto,
  type DataSourceKind,
  SECRET_FIELDS,
  saveDataSourceRequestSchema,
} from "../../../../shared/schemas/data-source.js";
import {
  useCreateDataSource,
  useSaveCredential,
  useUpdateDataSource,
} from "../../../shared/api/data-sources.js";
import { errorText } from "../../../shared/api/http.js";
import { Button } from "../../../shared/ui/Button.js";
import { DataSourceLogo } from "../../../shared/ui/DataSourceLogo.js";
import { Dialog } from "../../../shared/ui/Dialog.js";
import { FieldFrame, TextArea, TextField } from "../../../shared/ui/Field.js";
import { Select } from "../../../shared/ui/Select.js";
import { SETTING_FIELDS } from "./fields.js";

type Values = Readonly<Record<string, string>>;

const asValues = (settings: object): Values =>
  Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, String(v)]));

/** Form values → the kind's settings (ports are numbers). */
const toSettings = (kind: DataSourceKind, values: Values): Record<string, string | number> =>
  Object.fromEntries(
    SETTING_FIELDS[kind].map((f) => [
      f.key,
      f.numeric ? Number(values[f.key] ?? "") : (values[f.key] ?? "").trim(),
    ]),
  );

export interface DataSourceDialogProps {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  /** Edit this source; omitted to add a new one. */
  readonly source?: DataSourceDto;
  readonly onClose: () => void;
}

/** Add or edit a data source. On add, secrets can be typed here too; they go straight to the Keychain. */
export const DataSourceDialog = ({
  projectId,
  environment,
  source,
  onClose,
}: DataSourceDialogProps): ReactElement => {
  const create = useCreateDataSource(projectId);
  const update = useUpdateDataSource(projectId);
  const saveCredential = useSaveCredential(projectId);
  const [kind, setKind] = useState<DataSourceKind>(source?.kind ?? "postgres");
  const [name, setName] = useState(source?.name ?? "");
  const [values, setValues] = useState<Values>(asValues(source?.settings ?? DEFAULT_SETTINGS.postgres));
  const [secrets, setSecrets] = useState<Values>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const busy = create.isPending || update.isPending || saveCredential.isPending;

  const chooseKind = (next: DataSourceKind): void => {
    setKind(next);
    setValues(asValues(DEFAULT_SETTINGS[next]));
    setSecrets({});
    setErrors({});
  };

  const submit = async (): Promise<void> => {
    const parsed = saveDataSourceRequestSchema.safeParse({ name, kind, settings: toSettings(kind, values) });
    if (!parsed.success) {
      setErrors(
        Object.fromEntries(
          parsed.error.issues.map((issue) => [String(issue.path.at(-1) ?? "name"), issue.message]),
        ),
      );
      return;
    }
    setErrors({});
    setFailure(null);
    try {
      const saved = source
        ? await update.mutateAsync({ environment, id: source.id, body: parsed.data })
        : await create.mutateAsync({ environment, body: parsed.data });
      for (const [field, value] of Object.entries(secrets)) {
        if (value) await saveCredential.mutateAsync({ environment, id: saved.id, field, value });
      }
      setSecrets({});
      onClose();
    } catch (error: unknown) {
      setFailure(errorText(error));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={source ? `Edit ${source.name}` : "Add data source"}
      description="Agents read it read-only. Secrets go to your Mac's Keychain and are never shown again."
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            {source ? "Save" : "Add"}
          </Button>
        </>
      }
    >
      <div className="form-grid">
        <FieldFrame label="Kind" hint={source ? "The kind can't change." : undefined}>
          {({ id }) => (
            <Select
              id={id}
              disabled={Boolean(source)}
              options={DATA_SOURCE_KINDS.map((k) => ({
                value: k,
                label: DATA_SOURCE_LABELS[k],
                icon: <DataSourceLogo kind={k} size={16} />,
              }))}
              value={kind}
              onChange={chooseKind}
            />
          )}
        </FieldFrame>
        <TextField
          label="Name"
          placeholder="Orders DB"
          value={name}
          error={errors["name"]}
          data-autofocus
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        {SETTING_FIELDS[kind].map((field) => (
          <TextField
            key={`${kind}-${field.key}`}
            label={field.label}
            placeholder={field.placeholder}
            inputMode={field.numeric ? "numeric" : undefined}
            value={values[field.key] ?? ""}
            error={errors[field.key]}
            onChange={(event) => {
              setValues({ ...values, [field.key]: event.target.value });
            }}
          />
        ))}
        {source
          ? null
          : SECRET_FIELDS[kind].map((spec) =>
              spec.multiline ? (
                <TextArea
                  key={`${kind}-${spec.field}`}
                  label={spec.label}
                  wide
                  className="mono"
                  rows={4}
                  placeholder={spec.placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  value={secrets[spec.field] ?? ""}
                  hint={kind === "server" ? "A private key or a password." : undefined}
                  onChange={(event) => {
                    setSecrets({ ...secrets, [spec.field]: event.target.value });
                  }}
                />
              ) : (
                <TextField
                  key={`${kind}-${spec.field}`}
                  label={spec.label}
                  type="password"
                  className="mono"
                  placeholder={spec.placeholder}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={secrets[spec.field] ?? ""}
                  wide={SECRET_FIELDS[kind].length === 1}
                  onChange={(event) => {
                    setSecrets({ ...secrets, [spec.field]: event.target.value });
                  }}
                />
              ),
            )}
      </div>
      {failure ? (
        <p className="field-error" role="alert">
          {failure}
        </p>
      ) : null}
    </Dialog>
  );
};
