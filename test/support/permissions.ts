import { homedir } from "node:os";
import type { RunMode } from "../../src/shared/constants.js";
import type { EnvironmentProfile } from "../../src/server/environment/environment-profile.js";
import type { PermissionRequest } from "../../src/server/permissions/permission-chain.js";

export const REPO = "/repos/shop-web";
export const HOME = homedir();

export const profile = (overrides: Partial<EnvironmentProfile> = {}): EnvironmentProfile => ({
  kind: "local",
  access: "readWrite",
  browserInteraction: "allow",
  allowedOrigins: ["http://localhost:5173"],
  internalHosts: ["api.shop.example", "staging.shop.example"],
  ...overrides,
});

export const permissionRequest = (
  toolName: string,
  input: Record<string, unknown>,
  options: { mode?: RunMode; environment?: Partial<EnvironmentProfile>; sandbox?: boolean } = {},
): PermissionRequest => ({
  runId: "run-1",
  projectId: "shop",
  source: { phase: "repoInvestigation", repoId: "shop-web" },
  toolName,
  input,
  toolUseId: "toolu_1",
  mode: options.mode ?? "manual",
  environment: profile(options.environment),
  repoPaths: [REPO, "/repos/shop-api"],
  cwd: REPO,
  trustedDocDomains: ["github.com", "react.dev", "developer.mozilla.org"],
  sandbox: options.sandbox ?? false,
});

export const bash = (
  command: string,
  options: Parameters<typeof permissionRequest>[2] = {},
): PermissionRequest => permissionRequest("Bash", { command }, options);
