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

/** Which environment a new run starts on: the project's first in this order (lower first). */
const RUN_ENVIRONMENT_RANK: Readonly<Record<EnvironmentKind, number>> = {
  local: 0,
  dev: 1,
  staging: 2,
  production: 3,
};

/** The environment a new run starts on, out of the ones offered (never one the project doesn't have). */
export const defaultRunEnvironment = (offered: readonly EnvironmentKind[]): EnvironmentKind =>
  offered.reduce<EnvironmentKind | null>(
    (best, kind) => (best === null || RUN_ENVIRONMENT_RANK[kind] < RUN_ENVIRONMENT_RANK[best] ? kind : best),
    null,
  ) ?? "local"; // unreachable: a project has at least one environment, and no project offers every kind
