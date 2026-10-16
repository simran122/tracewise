import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../shared/api/http.js";

/** One cache for the app: server data lives here, nowhere else. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // 4xx answers won't change on retry.
      retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
    },
  },
});
