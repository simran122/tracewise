import { type ReactElement, useEffect, useState } from "react";
import { touchIdAvailable, useAddPasskey } from "../../shared/api/auth.js";
import { Button } from "../../shared/ui/Button.js";
import { AuthLayout } from "./AuthLayout.js";
import { passkeyErrorText } from "./messages.js";

const OFFER_DISMISSED_KEY = "debug-agent.touch-id-offer";

const dismissed = (): boolean => {
  try {
    return localStorage.getItem(OFFER_DISMISSED_KEY) === "yes";
  } catch {
    return false;
  }
};

/** Right after setup (or while no passkey exists): one tap to add Touch ID, or skip. Settings can add it later. */
export const TouchIdOffer = ({ onDone }: { readonly onDone: () => void }): ReactElement | null => {
  const add = useAddPasskey();
  const [available, setAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    void touchIdAvailable().then((value) => {
      if (active) setAvailable(value);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (available === false) onDone();
  }, [available, onDone]);

  const skip = (): void => {
    try {
      localStorage.setItem(OFFER_DISMISSED_KEY, "yes");
    } catch {
      // Storage blocked: the offer may show again next time.
    }
    onDone();
  };

  if (!available) return null;
  const addProblem = add.error ? passkeyErrorText(add.error) : null;
  return (
    <AuthLayout title="Add Touch ID" subtitle="Sign in with your fingerprint, not a password.">
      <div className="stack">
        <Button
          variant="primary"
          icon="fingerprint"
          busy={add.isPending}
          onClick={() => {
            add.mutate("This Mac", { onSuccess: onDone });
          }}
        >
          Use Touch ID
        </Button>
        {addProblem ? (
          <p className="field-error" role="alert">
            {addProblem}
          </p>
        ) : null}
        <Button variant="ghost" onClick={skip}>
          Not now
        </Button>
      </div>
    </AuthLayout>
  );
};

export const shouldOfferTouchId = (passkeyCount: number): boolean => passkeyCount === 0 && !dismissed();
