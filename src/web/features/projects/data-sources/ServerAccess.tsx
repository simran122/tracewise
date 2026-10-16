import { type ReactElement, useState } from "react";
import {
  type DataSourceDto,
  LOG_TARGET_LABELS,
  type LogTarget,
  logTargetId,
  logTargetSchema,
} from "../../../../shared/schemas/data-source.js";
import { usePinHostKey, useSaveLogTargets } from "../../../shared/api/data-sources.js";
import { errorText } from "../../../shared/api/http.js";
import { Button } from "../../../shared/ui/Button.js";
import { TextField } from "../../../shared/ui/Field.js";
import { Icon } from "../../../shared/ui/Icon.js";
import { Pill } from "../../../shared/ui/Pill.js";
import { Switch } from "../../../shared/ui/Switch.js";

/** Test connection met a host key you haven't trusted: compare it with the server's, then trust it. */
export const HostKeyPrompt = ({
  projectId,
  source,
  fingerprint,
  changed,
  onTrusted,
}: {
  readonly projectId: string;
  readonly source: DataSourceDto;
  readonly fingerprint: string;
  readonly changed: boolean;
  readonly onTrusted: () => void;
}): ReactElement => {
  const pin = usePinHostKey(projectId);
  return (
    <div className="host-key" role="status">
      <span className={changed ? "test-fail" : "test-warning"}>
        <Icon name={changed ? "triangle-alert" : "key-round"} size={15} />
        {changed
          ? "This server's host key changed since you trusted it. Trust the new key only if the server was rebuilt or re-keyed."
          : "First connection: check this is your server before trusting it."}
      </span>
      <code className="host-key-fingerprint">{fingerprint}</code>
      <span className="field-hint">
        On the server, <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> prints the same
        fingerprint.
      </span>
      <div className="row">
        <Button
          size="sm"
          variant={changed ? "danger" : "primary"}
          icon="shield-check"
          busy={pin.isPending}
          onClick={() => {
            pin.mutate(
              { environment: source.environment, id: source.id, fingerprint },
              { onSuccess: onTrusted },
            );
          }}
        >
          {changed ? "Trust the new key" : "Trust this server"}
        </Button>
        {pin.error ? <span className="test-fail">{errorText(pin.error)}</span> : null}
      </div>
    </div>
  );
};

/** Logs agents may read on this server: the ones you chose plus any Test connection found. Saved on toggle. */
export const LogTargetsPanel = ({
  projectId,
  source,
  discovered,
}: {
  readonly projectId: string;
  readonly source: DataSourceDto;
  readonly discovered: readonly LogTarget[];
}): ReactElement => {
  const save = useSaveLogTargets(projectId);
  const [path, setPath] = useState("");
  const [pathError, setPathError] = useState<string | undefined>(undefined);
  const chosen = new Set(source.logTargets.map(logTargetId));
  const rows = [...source.logTargets, ...discovered.filter((t) => !chosen.has(logTargetId(t)))];

  const saveTargets = (targets: readonly LogTarget[]): void => {
    save.mutate({ environment: source.environment, id: source.id, targets });
  };

  const addFile = (): void => {
    const target = logTargetSchema.safeParse({ type: "file", ref: path });
    if (!target.success) {
      setPathError(
        target.error.issues[0]?.message === "Not a valid log target"
          ? "Use an absolute path like /var/log/app/error.log"
          : (target.error.issues[0]?.message ?? "Not a valid path"),
      );
      return;
    }
    setPathError(undefined);
    if (!chosen.has(logTargetId(target.data))) saveTargets([...source.logTargets, target.data]);
    setPath("");
  };

  return (
    <section className="log-targets" aria-label="Logs agents may read">
      <div className="env-urls-head">
        <span className="label">Logs agents may read</span>
        <span className="field-hint">
          Only these can be read, with fixed read-only commands. Saved right away.
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="muted">Test the connection to find this server's logs, or add a log file below.</p>
      ) : (
        <ul className="log-target-list">
          {rows.map((target) => {
            const id = logTargetId(target);
            const on = chosen.has(id);
            return (
              <li key={id} className="log-target">
                <Pill tone={on ? "ok" : "neutral"}>{LOG_TARGET_LABELS[target.type]}</Pill>
                <code className="grow log-target-ref">{target.ref}</code>
                <Switch
                  checked={on}
                  disabled={save.isPending}
                  label={`Agents may read ${id}`}
                  onChange={(next) => {
                    saveTargets(
                      next
                        ? [...source.logTargets, target]
                        : source.logTargets.filter((t) => logTargetId(t) !== id),
                    );
                  }}
                />
              </li>
            );
          })}
        </ul>
      )}
      <div className="log-target-add">
        <TextField
          label="Add a log file"
          placeholder="/var/log/app/error.log"
          value={path}
          error={pathError}
          onChange={(event) => {
            setPath(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addFile();
            }
          }}
        />
        <Button size="sm" icon="plus" disabled={!path.trim()} busy={save.isPending} onClick={addFile}>
          Add
        </Button>
      </div>
      {save.error ? <span className="test-fail">{errorText(save.error)}</span> : null}
    </section>
  );
};
