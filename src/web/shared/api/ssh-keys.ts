import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import {
  type ImportSshKeyRequest,
  type SaveSshKeyRequest,
  type SshKeyDto,
  sshKeyDtoSchema,
  sshKeyFilesSchema,
} from "../../../shared/schemas/ssh-key.js";
import { request, requestVoid } from "./http.js";

const KEYS = ["ssh-keys"] as const;

export const useSshKeys = (): UseQueryResult<SshKeyDto[]> =>
  useQuery({
    queryKey: KEYS,
    queryFn: ({ signal }) => request("/api/ssh-keys", z.array(sshKeyDtoSchema), { signal }),
  });

/** Private key files in ~/.ssh, asked for only while the Add dialog shows that option. */
export const useSshKeyFiles = (enabled: boolean): UseQueryResult<string[]> =>
  useQuery({
    queryKey: [...KEYS, "files"],
    queryFn: ({ signal }) => request("/api/ssh-keys/files", sshKeyFilesSchema, { signal }),
    enabled,
  });

/** Key changes also change which data sources are ready and who uses which key. */
const useKeyMutation = <TInput, TResult>(
  action: (input: TInput) => Promise<TResult>,
): UseMutationResult<TResult, Error, TInput> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: KEYS });
      await client.invalidateQueries({ queryKey: ["data-sources"] });
    },
  });
};

export type AddSshKey =
  | { readonly via: "paste"; readonly body: SaveSshKeyRequest }
  | { readonly via: "import"; readonly body: ImportSshKeyRequest };

export const useAddSshKey = (): UseMutationResult<SshKeyDto, Error, AddSshKey> =>
  useKeyMutation((input: AddSshKey) =>
    request(input.via === "paste" ? "/api/ssh-keys" : "/api/ssh-keys/import", sshKeyDtoSchema, {
      method: "POST",
      body: input.body,
    }),
  );

export const useDefaultSshKey = (): UseMutationResult<SshKeyDto, Error, string> =>
  useKeyMutation((id: string) =>
    request(`/api/ssh-keys/${encodeURIComponent(id)}/default`, sshKeyDtoSchema, { method: "PUT" }),
  );

export const useRemoveSshKey = (): UseMutationResult<void, Error, string> =>
  useKeyMutation((id: string) =>
    requestVoid(`/api/ssh-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  );
