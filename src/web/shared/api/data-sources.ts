import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import type { EnvironmentKind } from "../../../shared/constants.js";
import {
  type ConnectionTestResultDto,
  type DataSourceDto,
  type LogTarget,
  type SaveDataSourceRequest,
  connectionTestResultSchema,
  dataSourceDtoSchema,
} from "../../../shared/schemas/data-source.js";
import { request, requestVoid } from "./http.js";

const key = (projectId: string) => ["data-sources", projectId] as const;

const sourcePath = (projectId: string, environment: EnvironmentKind, id?: string): string =>
  `/api/projects/${encodeURIComponent(projectId)}/environments/${environment}/data-sources${id ? `/${encodeURIComponent(id)}` : ""}`;

export const useDataSources = (projectId: string, enabled = true): UseQueryResult<DataSourceDto[]> =>
  useQuery({
    queryKey: key(projectId),
    queryFn: ({ signal }) =>
      request(`/api/projects/${encodeURIComponent(projectId)}/data-sources`, z.array(dataSourceDtoSchema), {
        signal,
      }),
    enabled,
  });

interface SourceRef {
  readonly environment: EnvironmentKind;
  readonly id: string;
}

/** All data-source changes refresh the project's list (credential status included). */
const useSourceMutation = <TInput, TResult>(
  projectId: string,
  action: (input: TInput) => Promise<TResult>,
): UseMutationResult<TResult, Error, TInput> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: () => client.invalidateQueries({ queryKey: key(projectId) }),
  });
};

export const useCreateDataSource = (
  projectId: string,
): UseMutationResult<
  DataSourceDto,
  Error,
  { readonly environment: EnvironmentKind; readonly body: SaveDataSourceRequest }
> =>
  useSourceMutation(projectId, ({ environment, body }) =>
    request(sourcePath(projectId, environment), dataSourceDtoSchema, { method: "POST", body }),
  );

export const useUpdateDataSource = (
  projectId: string,
): UseMutationResult<DataSourceDto, Error, SourceRef & { readonly body: SaveDataSourceRequest }> =>
  useSourceMutation(projectId, ({ environment, id, body }) =>
    request(sourcePath(projectId, environment, id), dataSourceDtoSchema, { method: "PUT", body }),
  );

export const useRemoveDataSource = (projectId: string): UseMutationResult<void, Error, SourceRef> =>
  useSourceMutation(projectId, ({ environment, id }) =>
    requestVoid(sourcePath(projectId, environment, id), { method: "DELETE" }),
  );

/** Write-only: the value goes to the server (then the Keychain) and is never read back. */
export const useSaveCredential = (
  projectId: string,
): UseMutationResult<DataSourceDto, Error, SourceRef & { readonly field: string; readonly value: string }> =>
  useSourceMutation(projectId, ({ environment, id, field, value }) =>
    request(`${sourcePath(projectId, environment, id)}/credentials/${field}`, dataSourceDtoSchema, {
      method: "PUT",
      body: { value },
    }),
  );

export const useClearCredential = (
  projectId: string,
): UseMutationResult<DataSourceDto, Error, SourceRef & { readonly field: string }> =>
  useSourceMutation(projectId, ({ environment, id, field }) =>
    request(`${sourcePath(projectId, environment, id)}/credentials/${field}`, dataSourceDtoSchema, {
      method: "DELETE",
    }),
  );

/** Connects with the saved credentials and reports what it reached (never the credentials). */
export const useTestConnection = (
  projectId: string,
): UseMutationResult<ConnectionTestResultDto, Error, SourceRef> =>
  useMutation({
    mutationFn: ({ environment, id }) =>
      request(`${sourcePath(projectId, environment, id)}/test`, connectionTestResultSchema, {
        method: "POST",
      }),
  });

/** Trust the host key Test connection showed (servers). */
export const usePinHostKey = (
  projectId: string,
): UseMutationResult<DataSourceDto, Error, SourceRef & { readonly fingerprint: string }> =>
  useSourceMutation(projectId, ({ environment, id, fingerprint }) =>
    request(`${sourcePath(projectId, environment, id)}/host-key`, dataSourceDtoSchema, {
      method: "PUT",
      body: { fingerprint },
    }),
  );

/** Which logs agents may read on a server. */
export const useSaveLogTargets = (
  projectId: string,
): UseMutationResult<DataSourceDto, Error, SourceRef & { readonly targets: readonly LogTarget[] }> =>
  useSourceMutation(projectId, ({ environment, id, targets }) =>
    request(`${sourcePath(projectId, environment, id)}/log-targets`, dataSourceDtoSchema, {
      method: "PUT",
      body: { targets },
    }),
  );
