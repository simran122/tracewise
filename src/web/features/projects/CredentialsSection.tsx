import { type ReactElement, useState } from "react";
import type { EnvironmentKind } from "../../../shared/constants.js";
import {
  type CredentialKind,
  type ProjectCredentialDto,
  loginRecipeSummary,
} from "../../../shared/schemas/credential.js";
import { useClearLoginRecipe, useProjectCredentials, useRemoveCredential } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Pill } from "../../shared/ui/Pill.js";
import { CredentialDialog } from "./CredentialDialog.js";

const KIND_LABEL: Readonly<Record<CredentialKind, string>> = {
  apiToken: "API token",
  login: "Email + password",
};

/** A login's recipe, read-only: agents propose it in a run and you approve it there. */
const LoginRecipeLine = ({
  projectId,
  credential,
}: {
  readonly projectId: string;
  readonly credential: ProjectCredentialDto;
}): ReactElement => {
  const clear = useClearLoginRecipe(projectId);
  return (
    <span className="muted host-key-trusted">
      <Icon name="user" size={14} />
      {credential.login ? (
        <>
          Login: <code>{loginRecipeSummary(credential.login)}</code>
          <Button
            variant="ghost"
            size="sm"
            icon="x"
            busy={clear.isPending}
            aria-label={`Clear the login recipe of ${credential.label}`}
            onClick={() => {
              clear.mutate(credential.id);
            }}
          />
        </>
      ) : (
        "Login: an agent proposes how, during a run; you approve it."
      )}
    </span>
  );
};

const CredentialCard = ({
  projectId,
  credential,
}: {
  readonly projectId: string;
  readonly credential: ProjectCredentialDto;
}): ReactElement => {
  const remove = useRemoveCredential(projectId);
  const [confirming, setConfirming] = useState(false);
  const summary = [KIND_LABEL[credential.kind], credential.username, credential.host]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return (
    <article className="source-card" aria-label={credential.label}>
      <header className="row">
        <Icon name="key-round" size={18} className="credential-icon" />
        <span className="grow">
          <b>{credential.label}</b>
          <span className="muted source-summary ellipsis" title={summary}>
            {summary}
          </span>
        </span>
        <Pill tone="ok" dot>
          In Keychain
        </Pill>
        <Button
          variant={confirming ? "danger" : "ghost"}
          size="sm"
          icon="trash-2"
          busy={remove.isPending}
          aria-label={confirming ? `Confirm removing ${credential.label}` : `Remove ${credential.label}`}
          onClick={() => {
            if (confirming) remove.mutate(credential.id);
            else setConfirming(true);
          }}
        >
          {confirming ? "Remove" : undefined}
        </Button>
      </header>
      {credential.kind === "login" ? <LoginRecipeLine projectId={projectId} credential={credential} /> : null}
    </article>
  );
};

/**
 * This environment's app credentials (an API token, or an email + password login) an agent may use during a run.
 * The secret goes to the Keychain; agents never see the raw value (PLAN §9.5). Scoped to one environment, so it
 * lives inside that environment's card — no environment picker. Adding opens a dialog, like data sources.
 */
export const CredentialsSection = ({
  projectId,
  environment,
}: {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
}): ReactElement => {
  const all = useProjectCredentials(projectId).data ?? [];
  const credentials = all.filter((credential) => credential.environment === environment);
  const [adding, setAdding] = useState(false);
  return (
    <section className="field-wide data-sources" aria-label="Credentials">
      <div className="env-urls-head">
        <span className="label">Credentials</span>
      </div>
      {credentials.length === 0 ? <p className="muted">No credentials yet.</p> : null}
      {credentials.map((credential) => (
        <CredentialCard key={credential.id} projectId={projectId} credential={credential} />
      ))}
      <div>
        <Button
          size="sm"
          icon="plus"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add credential
        </Button>
      </div>
      {adding ? (
        <CredentialDialog
          projectId={projectId}
          environment={environment}
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : null}
    </section>
  );
};
