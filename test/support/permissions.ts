import { homedir } from "node:os";
import type { RunMode } from "../../src/shared/constants.js";
import type { EnvironmentProfile } from "../../src/server/environment/environment-profile.js";
import type { PermissionRequest } from "../../src/server/permissions/permission-chain.js";

export const REPO = "/repos/shop-web";
export const HOME = homedir();

export const profile = (overrides: Partial<EnvironmentProfile> = {}): EnvironmentProfile => ({
  kind: "local",
  access: "readWrite",
  allowsMachineFixes: true,
  browserInteraction: "allow",
  allowedOrigins: ["http://localhost:5173"],
  lookOnlyOrigins: ["https://grafana.example.com"],
  internalHosts: ["api.shop.example", "staging.shop.example"],
  ...overrides,
});

export const permissionRequest = (
  toolName: string,
  input: Record<string, unknown>,
  options: { mode?: RunMode; environment?: Partial<EnvironmentProfile> } = {},
): PermissionRequest => ({
  runId: "run-1",
  source: { phase: "repoInvestigation", repoId: "shop-web" },
  toolName,
  input,
  toolUseId: "toolu_1",
  mode: options.mode ?? "manual",
  environment: profile(options.environment),
  repoPaths: [REPO, "/repos/shop-api"],
  trustedDocDomains: ["github.com", "react.dev", "developer.mozilla.org"],
});

export const bash = (
  command: string,
  options: Parameters<typeof permissionRequest>[2] = {},
): PermissionRequest => permissionRequest("Bash", { command }, options);
