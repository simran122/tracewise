import { type ReactElement, useState } from "react";
import {
  DATA_SOURCE_LABELS,
  DEFAULT_SETTINGS,
  type DataSourceDto,
  type DataSourceKind,
  type DataSourceScope,
  PROJECT_SCOPE,
  SECRET_FIELDS,
  kindsForScope,
  saveDataSourceRequestSchema,
} from "../../../../shared/schemas/data-source.js";
import {
  useCreateDataSource,
  useSaveCredential,
  useUpdateDataSource,
} from "../../../shared/api/data-sources.js";
import { errorText } from "../../../shared/api/http.js";
import { useSshKeys } from "../../../shared/api/ssh-keys.js";
import { AddSshKeyDialog } from "../../settings/AddSshKeyDialog.js";
import { Button } from "../../../shared/ui/Button.js";
import { DataSourceLogo } from "../../../shared/ui/DataSourceLogo.js";
import { Dialog } from "../../../shared/ui/Dialog.js";
import { FieldFrame, TextArea, TextField } from "../../../shared/ui/Field.js";
import { Select } from "../../../shared/ui/Select.js";
import { PII_KINDS, SETTING_FIELDS } from "./fields.js";
import { Switch } from "../../../shared/ui/Switch.js";
import { TagInput } from "../../../shared/ui/TagInput.js";

type Values = Readonly<Record<string, string>>;

const asValues = (settings: object): Values =>
  Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, String(v)]));

/** Form values → the kind's settings (ports are numbers). */
interface PiiState {
  readonly maskPii: boolean;
  readonly piiFields: readonly string[];
}

const DEFAULT_PII: PiiState = { maskPii: true, piiFields: [] };

/** The SSH key picker's "no saved key" choice: a key or password stored for this server only. */
const OWN_KEY = "own";

const toSettings = (
  kind: DataSourceKind,
  values: Values,
  pii: PiiState,
  sshKeyId: string | null,
): Record<string, unknown> => ({
  ...Object.fromEntries(
    SETTING_FIELDS[kind].map((f) => [
      f.key,
      f.numeric ? Number(values[f.key] ?? "") : (values[f.key] ?? "").trim(),
    ]),
  ),
  ...(PII_KINDS.has(kind) ? { maskPii: pii.maskPii, piiFields: [...pii.piiFields] } : {}),
  ...(kind === "server" ? { sshKeyId } : {}),
});

const piiOf = (source: DataSourceDto | undefined): PiiState =>
  source && "maskPii" in source.settings
    ? { maskPii: source.settings.maskPii, piiFields: source.settings.piiFields }
    : DEFAULT_PII;

export interface DataSourceDialogProps {
  readonly projectId: string;
  /** An environment, or "project" for APIs every environment uses. */
  readonly environment: DataSourceScope;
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
  const kinds = kindsForScope(environment);
  const project = environment === PROJECT_SCOPE;
  const firstKind = kinds[0] ?? "postgres";
  // An API is called by its provider's name: no separate name to type.
  const [kind, setKind] = useState<DataSourceKind>(source?.kind ?? firstKind);
  const [name, setName] = useState(source?.name ?? "");
  const [networkHint, setNetworkHint] = useState(source?.networkHint ?? "");
  const [values, setValues] = useState<Values>(asValues(source?.settings ?? DEFAULT_SETTINGS[firstKind]));
  const [secrets, setSecrets] = useState<Values>({});
  const [pii, setPii] = useState<PiiState>(piiOf(source));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const sshKeys = useSshKeys().data ?? [];
  const [keyChoice, setKeyChoice] = useState<string | null>(null);
  // Editing: the server's key. Adding: your default key (keys load after the dialog opens).
  const sshKey =
    keyChoice ??
    (source?.kind === "server"
      ? (source.settings.sshKeyId ?? OWN_KEY)
      : (sshKeys.find((k) => k.isDefault)?.id ?? OWN_KEY));
  const usesSavedKey = kind === "server" && sshKey !== OWN_KEY;
  const [addingKey, setAddingKey] = useState(false);
  const named = kind === "api";
  const busy = create.isPending || update.isPending || saveCredential.isPending;

  const chooseKind = (next: DataSourceKind): void => {
    setKind(next);
    setValues(asValues(DEFAULT_SETTINGS[next]));
    setSecrets({});
    setPii(DEFAULT_PII);
    setKeyChoice(null);
    setErrors({});
  };

  const submit = async (): Promise<void> => {
    const parsed = saveDataSourceRequestSchema.safeParse({
      name: named ? (values["provider"] ?? "") : name,
      networkHint: named ? undefined : networkHint,
      kind,
      settings: toSettings(kind, values, pii, usesSavedKey ? sshKey : null),
    });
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
      title={source ? `Edit ${source.name}` : project ? "Add API" : "Add data source"}
      width={named ? "sm" : "lg"}
      description={
        project
          ? "Agents only GET from it. The key goes to the Keychain only."
          : "Read-only for agents. Secrets go to the Keychain only."
      }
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
        {kinds.length > 1 ? (
          <FieldFrame label="Kind" hint={source ? "The kind can't change." : undefined}>
            {({ id }) => (
              <Select
                id={id}
                disabled={Boolean(source)}
                options={kinds.map((k) => ({
                  value: k,
                  label: DATA_SOURCE_LABELS[k],
                  icon: <DataSourceLogo kind={k} size={16} />,
                }))}
                value={kind}
                onChange={chooseKind}
              />
            )}
          </FieldFrame>
        ) : null}
        {named ? null : (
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
        )}
        {SETTING_FIELDS[kind].map((field, index) => (
          <TextField
            key={`${kind}-${field.key}`}
            label={field.label}
            placeholder={field.placeholder}
            inputMode={field.numeric ? "numeric" : undefined}
            value={values[field.key] ?? ""}
            error={errors[field.key]}
            wide={named}
            autoComplete="off"
            {...(named && index === 0 ? { "data-autofocus": true } : {})}
            onChange={(event) => {
              setValues({ ...values, [field.key]: event.target.value });
            }}
          />
        ))}
        {named ? null : (
          <TextField
            label="Network note (optional)"
            placeholder="e.g. Needs WireGuard"
            value={networkHint}
            error={errors["networkHint"]}
            onChange={(event) => {
              setNetworkHint(event.target.value);
            }}
          />
        )}
        {kind === "server" ? (
          <FieldFrame
            label="SSH key"
            hint={
              sshKeys.length === 0 ? "No saved key yet: add yours once." : "Saved in Settings → SSH keys."
            }
          >
            {({ id }) => (
              <div className="row key-picker">
                <Select
                  id={id}
                  options={[
                    ...sshKeys.map((k) => ({
                      value: k.id,
                      label: k.isDefault ? `${k.name} (default)` : k.name,
                      hint: k.fingerprint.slice(0, 15),
                    })),
                    { value: OWN_KEY, label: "Key or password for this server only" },
                  ]}
                  value={sshKey}
                  onChange={setKeyChoice}
                />
                <Button
                  size="sm"
                  icon="plus"
                  onClick={() => {
                    setAddingKey(true);
                  }}
                >
                  Add key
                </Button>
              </div>
            )}
          </FieldFrame>
        ) : null}
        {PII_KINDS.has(kind) ? (
          <div className="field-wide pii-row">
            <FieldFrame
              label="Mask personal data"
              hint={
                environment === "production"
                  ? "Always on in production."
                  : project
                    ? "Always on in production runs."
                    : undefined
              }
            >
              {({ id }) => (
                <Switch
                  id={id}
                  label="Mask personal data"
                  checked={environment === "production" || pii.maskPii}
                  disabled={environment === "production"}
                  onChange={(maskPii) => {
                    setPii({ ...pii, maskPii });
                  }}
                />
              )}
            </FieldFrame>
            <TagInput
              label="Fields to mask"
              placeholder="e.g. address, user.phone"
              hint="More field names or dotted paths to hide."
              values={pii.piiFields}
              onChange={(piiFields) => {
                setPii({ ...pii, piiFields });
              }}
            />
          </div>
        ) : null}
        {source || usesSavedKey
          ? null
          : SECRET_FIELDS[kind].map((spec) =>
              spec.multiline ? (
                <TextArea
                  key={`${kind}-${spec.field}`}
                  label={spec.label}
                  tall
                  className="mono key-input"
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
                  className="mono"
                  placeholder={spec.placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  value={secrets[spec.field] ?? ""}
                  wide={named || SECRET_FIELDS[kind].length === 1}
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
      {addingKey ? (
        <AddSshKeyDialog
          onClose={() => {
            setAddingKey(false);
          }}
          onSaved={(key) => {
            setKeyChoice(key.id);
          }}
        />
      ) : null}
    </Dialog>
  );
};
