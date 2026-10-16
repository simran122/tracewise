import {
  type PublicKeyCredentialCreationOptionsJSON,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type AuthState,
  type ChangePasswordRequest,
  type LoginRequest,
  type PasskeySummary,
  type SetupRequest,
  authStateSchema,
  ceremonyOptionsSchema,
  passkeyLoginOptionsSchema,
  passkeySummarySchema,
} from "../../../shared/schemas/auth.js";
import { request, requestVoid } from "./http.js";

export const AUTH_KEY = ["auth"] as const;

export const useAuthState = (): UseQueryResult<AuthState> =>
  useQuery({
    queryKey: AUTH_KEY,
    queryFn: ({ signal }) => request("/api/auth/state", authStateSchema, { signal }),
    staleTime: Infinity,
    // Server starting or restarting: keep trying every 2 seconds instead of showing an error.
    retry: true,
    retryDelay: 2000,
  });

/** After any sign-in change, re-read who is signed in (this swaps the screen) and drop cached data. */
const useAuthChange = <TInput>(
  action: (input: TInput) => Promise<void>,
): UseMutationResult<void, Error, TInput> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: async () => {
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== AUTH_KEY[0] });
      await client.invalidateQueries({ queryKey: AUTH_KEY });
    },
  });
};

export const useSetup = (): UseMutationResult<void, Error, SetupRequest> =>
  useAuthChange((body: SetupRequest) => requestVoid("/api/auth/setup", { method: "POST", body }));

export const usePasswordSignIn = (): UseMutationResult<void, Error, LoginRequest> =>
  useAuthChange((body: LoginRequest) => requestVoid("/api/auth/login", { method: "POST", body }));

export const useSignOut = (): UseMutationResult<void, Error, undefined> =>
  useAuthChange(() => requestVoid("/api/auth/logout", { method: "POST" }));

export const useChangePassword = (): UseMutationResult<void, Error, ChangePasswordRequest> =>
  useAuthChange((body: ChangePasswordRequest) => requestVoid("/api/auth/password", { method: "POST", body }));

/** Touch ID sign-in: the server's challenge → the browser's passkey prompt → the server verifies. */
export const usePasskeySignIn = (): UseMutationResult<void, Error, undefined> =>
  useAuthChange(async () => {
    const { challengeId, options } = await request("/api/auth/passkey/options", passkeyLoginOptionsSchema, {
      method: "POST",
    });
    // Options come from the server's WebAuthn library and go to the browser untouched.
    const response = await startAuthentication({
      optionsJSON: options,
    });
    await requestVoid("/api/auth/passkey", { method: "POST", body: { challengeId, response } });
  });

export const useAddPasskey = (): UseMutationResult<PasskeySummary, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      const options = await request("/api/auth/passkeys/options", ceremonyOptionsSchema, { method: "POST" });
      const response = await startRegistration({
        optionsJSON: options as unknown as PublicKeyCredentialCreationOptionsJSON,
      });
      return request("/api/auth/passkeys", passkeySummarySchema, {
        method: "POST",
        body: { name, response },
      });
    },
    onSuccess: () => client.invalidateQueries({ queryKey: AUTH_KEY }),
  });
};

export const useRemovePasskey = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestVoid(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: AUTH_KEY }),
  });
};

/** The browser can do passkeys and this Mac has a platform authenticator (Touch ID). */
export const touchIdAvailable = async (): Promise<boolean> =>
  typeof PublicKeyCredential !== "undefined" &&
  (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false));
