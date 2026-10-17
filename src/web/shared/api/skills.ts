import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import {
  type InstallSkillRequest,
  type InstalledSkill,
  type SkillReview,
  type SkillSearchResult,
  type SkillSuggestion,
  type SkillUpdateCheck,
  type SkillUpdateReview,
  type UpdateSkillRequest,
  type UploadSkillRequest,
  installedSkillSchema,
  skillReviewSchema,
  skillSearchResultSchema,
  skillSuggestionSchema,
  skillUpdateCheckSchema,
  skillUpdateReviewSchema,
} from "../../../shared/schemas/skills.js";
import { request, requestVoid } from "./http.js";

const KEYS = ["skills"] as const;
const name = (skill: string): string => encodeURIComponent(skill);

export const useSkills = (): UseQueryResult<InstalledSkill[]> =>
  useQuery({
    queryKey: KEYS,
    queryFn: ({ signal }) => request("/api/skills", z.array(installedSkillSchema), { signal }),
  });

/** Every skill in your trusted sources, fetched once and filtered in the browser as you type. */
export const useSkillCandidates = (): UseQueryResult<SkillSearchResult> =>
  useQuery({
    queryKey: [...KEYS, "candidates"],
    queryFn: ({ signal }) => request("/api/skills/search", skillSearchResultSchema, { signal }),
    staleTime: 5 * 60_000,
  });

export const useSkillReview = (id: string | null): UseQueryResult<SkillReview> =>
  useQuery({
    queryKey: [...KEYS, "review", id],
    queryFn: ({ signal }) =>
      request(`/api/skills/review?id=${encodeURIComponent(id ?? "")}`, skillReviewSchema, { signal }),
    enabled: id !== null,
  });

export const useSkillUpdate = (skill: string | null): UseQueryResult<SkillUpdateReview> =>
  useQuery({
    queryKey: [...KEYS, "update", skill],
    queryFn: ({ signal }) =>
      request(`/api/skills/${name(skill ?? "")}/update`, skillUpdateReviewSchema, { signal }),
    enabled: skill !== null,
  });

export const useSkillSuggestions = (): UseQueryResult<SkillSuggestion[]> =>
  useQuery({
    queryKey: [...KEYS, "suggestions"],
    queryFn: ({ signal }) => request("/api/skill-suggestions", z.array(skillSuggestionSchema), { signal }),
  });

/** Any skill change refreshes the installed list and the search results' "Installed" marks. */
const useSkillMutation = <TInput, TResult>(
  action: (input: TInput) => Promise<TResult>,
): UseMutationResult<TResult, Error, TInput> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: () => client.invalidateQueries({ queryKey: KEYS }),
  });
};

export const useInstallSkill = (): UseMutationResult<InstalledSkill, Error, InstallSkillRequest> =>
  useSkillMutation((body: InstallSkillRequest) =>
    request("/api/skills", installedSkillSchema, { method: "POST", body }),
  );

export const useUploadSkill = (): UseMutationResult<InstalledSkill, Error, UploadSkillRequest> =>
  useSkillMutation((body: UploadSkillRequest) =>
    request("/api/skills/upload", installedSkillSchema, { method: "POST", body }),
  );

export const useChangeSkill = (): UseMutationResult<
  InstalledSkill,
  Error,
  { readonly name: string; readonly change: UpdateSkillRequest }
> =>
  useSkillMutation(
    ({ name: skill, change }: { readonly name: string; readonly change: UpdateSkillRequest }) =>
      request(`/api/skills/${name(skill)}`, installedSkillSchema, { method: "PATCH", body: change }),
  );

export const useRemoveSkill = (): UseMutationResult<void, Error, string> =>
  useSkillMutation((skill: string) => requestVoid(`/api/skills/${name(skill)}`, { method: "DELETE" }));

export const useCheckSkillUpdates = (): UseMutationResult<SkillUpdateCheck, Error, void> =>
  useSkillMutation(() => request("/api/skills/check-updates", skillUpdateCheckSchema, { method: "POST" }));

export const useApproveSkillUpdate = (): UseMutationResult<
  InstalledSkill,
  Error,
  { readonly name: string; readonly toSha: string }
> =>
  useSkillMutation(({ name: skill, toSha }: { readonly name: string; readonly toSha: string }) =>
    request(`/api/skills/${name(skill)}/update`, installedSkillSchema, { method: "POST", body: { toSha } }),
  );

export const useDismissSuggestion = (): UseMutationResult<void, Error, number> =>
  useSkillMutation((id: number) => requestVoid(`/api/skill-suggestions/${String(id)}`, { method: "DELETE" }));
