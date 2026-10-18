import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { EnvironmentKind } from "../../../shared/constants.js";
import { type KmsKeyStatus, kmsKeyStatusSchema } from "../../../shared/schemas/kms.js";
import { request } from "./http.js";

const key = (projectId: string) => ["kms", projectId] as const;

const kmsPath = (projectId: string, environment: EnvironmentKind): string =>
  `/api/projects/${encodeURIComponent(projectId)}/environments/${environment}/kms-key`;

export const useKmsStatus = (
  projectId: string,
  environment: EnvironmentKind,
  enabled = true,
): UseQueryResult<KmsKeyStatus> =>
  useQuery({
    queryKey: [...key(projectId), environment],
    queryFn: ({ signal }) => request(kmsPath(projectId, environment), kmsKeyStatusSchema, { signal }),
    enabled,
  });

const useKmsMutation = <TInput>(
  projectId: string,
  action: (input: TInput) => Promise<KmsKeyStatus>,
): UseMutationResult<KmsKeyStatus, Error, TInput> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: () => client.invalidateQueries({ queryKey: key(projectId) }),
  });
};

export const useSaveKmsKey = (
  projectId: string,
): UseMutationResult<KmsKeyStatus, Error, { readonly environment: EnvironmentKind; readonly value: string }> =>
  useKmsMutation(projectId, ({ environment, value }) =>
    request(kmsPath(projectId, environment), kmsKeyStatusSchema, { method: "PUT", body: { value } }),
  );

export const useClearKmsKey = (
  projectId: string,
): UseMutationResult<KmsKeyStatus, Error, { readonly environment: EnvironmentKind }> =>
  useKmsMutation(projectId, ({ environment }) =>
    request(kmsPath(projectId, environment), kmsKeyStatusSchema, { method: "DELETE" }),
  );
