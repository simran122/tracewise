import type { ReactElement } from "react";
import type { DataSourceDto } from "../../../../shared/schemas/data-source.js";
import { usePinHostKey } from "../../../shared/api/data-sources.js";
import { errorText } from "../../../shared/api/http.js";
import { Button } from "../../../shared/ui/Button.js";
import { Icon } from "../../../shared/ui/Icon.js";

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
        {changed ? "This server's key changed since you trusted it." : "New server: trust its key?"}
        <code className="host-key-fingerprint">{fingerprint}</code>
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
