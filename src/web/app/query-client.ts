import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { AUTH_KEY } from "../shared/api/auth.js";
import { ApiError } from "../shared/api/http.js";

/** A 401 anywhere means the session ended (expired, signed out elsewhere, password changed): show sign-in. */
const onUnauthenticated = (error: unknown): void => {
  if (error instanceof ApiError && error.status === 401)
    void queryClient.invalidateQueries({ queryKey: AUTH_KEY });
};

/** One cache for the app: server data lives here, nowhere else. */
export const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onUnauthenticated }),
  mutationCache: new MutationCache({ onError: onUnauthenticated }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // 4xx answers won't change on retry.
      retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
    },
  },
});
