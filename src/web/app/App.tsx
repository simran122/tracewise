import { APP_NAME } from "../../shared/constants.js";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { type ReactElement, Suspense, lazy, useState } from "react";
import { useAuthState } from "../shared/api/auth.js";
import { Icon } from "../shared/ui/Icon.js";
import { queryClient } from "./query-client.js";
import { router } from "./router.js";

// Only needed when signed out, so they stay out of the signed-in bundle.
const SignInScreen = lazy(() =>
  import("../features/auth/SignInScreen.js").then((m) => ({ default: m.SignInScreen })),
);
const SetupScreen = lazy(() =>
  import("../features/auth/SetupScreen.js").then((m) => ({ default: m.SetupScreen })),
);
const TouchIdOffer = lazy(() =>
  import("../features/auth/TouchIdOffer.js").then((m) => ({ default: m.TouchIdOffer })),
);

/** While the server is starting (or restarting), wait quietly and keep retrying; no commands to type. */
const Splash = ({ connecting = false }: { readonly connecting?: boolean }): ReactElement => (
  <div className="splash" role="status">
    <Icon name="loader-circle" className="spin" /> {connecting ? `Connecting to ${APP_NAME}…` : "Loading…"}
  </div>
);

/** Who is here decides the screen: create the account, sign in, offer Touch ID once, or the app. */
const AuthGate = (): ReactElement => {
  const { data: auth, failureCount } = useAuthState();
  const [justCreated, setJustCreated] = useState(false);
  const [offerDone, setOfferDone] = useState(false);

  if (!auth) return <Splash connecting={failureCount > 0} />;
  if (auth.setupRequired) {
    return (
      <SetupScreen
        onCreated={() => {
          setJustCreated(true);
        }}
      />
    );
  }
  if (!auth.user) return <SignInScreen passkeySignIn={auth.passkeySignIn} />;
  if (justCreated && !offerDone && auth.user.passkeys.length === 0) {
    return (
      <TouchIdOffer
        onDone={() => {
          setOfferDone(true);
        }}
      />
    );
  }
  return <RouterProvider router={router} />;
};

export const App = (): ReactElement => (
  <QueryClientProvider client={queryClient}>
    <Suspense fallback={<Splash />}>
      <AuthGate />
    </Suspense>
  </QueryClientProvider>
);
