import type { EnvironmentKind } from "../../../shared/constants.js";
import type { EnvironmentAccess } from "../../../shared/schemas/project.js";
import type { Tone } from "../../shared/lib/status.js";

export const ENV_TONE: Readonly<Record<EnvironmentKind, Tone>> = {
  local: "neutral",
  dev: "ok",
  staging: "run",
  production: "err",
};

export const ENV_LABEL: Readonly<Record<EnvironmentKind, string>> = {
  local: "Local",
  dev: "Dev",
  staging: "Staging",
  production: "Production",
};

export const ENV_ACCESS_LABEL: Readonly<Record<EnvironmentAccess, string>> = {
  readWrite: "read + write",
  readOnly: "read-only",
};

/** Production is read-only everywhere (PLAN §9.1): the editor never offers write access there. */
export const ACCESS_LOCKED: Readonly<Record<EnvironmentKind, EnvironmentAccess | null>> = {
  local: null,
  dev: null,
  staging: null,
  production: "readOnly",
};
