import { type UseQueryResult, keepPreviousData, useQuery } from "@tanstack/react-query";
import { type MemoryPage, type MemoryQuery, memoryPageSchema } from "../../../shared/schemas/memory.js";
import { request } from "./http.js";
import { queryKeys } from "./keys.js";

/** One page of past RCAs; the server searches, filters, sorts and pages. Refreshed when a new RCA is ready. */
export const useMemory = (query: MemoryQuery): UseQueryResult<MemoryPage> =>
  useQuery({
    queryKey: queryKeys.memory(query),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") params.set(key, String(value));
      }
      return request(`/api/memory?${params.toString()}`, memoryPageSchema, { signal });
    },
    placeholderData: keepPreviousData,
  });
