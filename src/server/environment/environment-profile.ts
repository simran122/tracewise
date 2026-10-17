import type { EnvironmentKind } from "../../shared/constants.js";
import type { EnvironmentAccess } from "../../shared/schemas/project.js";
import type { Project } from "../domain/project/project.js";

export type BrowserInteraction = "allow" | "approve" | "deny";

/** Everything the safety layer needs to know about an environment. Produced only by an {@link EnvironmentFactory}. */
export interface EnvironmentProfile {
  readonly kind: EnvironmentKind;
  readonly access: EnvironmentAccess;
  /** Machine remediation (restart, free disk, …) — never in production (PLAN §10d). */
  readonly allowsMachineFixes: boolean;
  /** Clicking, typing, form filling, and running JS in the browser. */
  readonly browserInteraction: BrowserInteraction;
  /** Origins the browser may navigate to: the project's app URLs for this environment. */
  readonly allowedOrigins: readonly string[];
  /** Other sites the browser may open but never click, type or run scripts on (the environment's "other sites"). */
  readonly lookOnlyOrigins: readonly string[];
  /** Hostnames that must never appear in web search queries. */
  readonly internalHosts: readonly string[];
}

/** Abstract Factory: each environment kind produces a consistent profile family. */
export interface EnvironmentFactory {
  create(project: Project): EnvironmentProfile;
}

const appOrigins = (project: Project, kind: EnvironmentKind): string[] =>
  project.environment(kind).urls.map((appUrl) => new URL(appUrl.url).origin);

const siteOrigins = (project: Project, kind: EnvironmentKind): string[] =>
  project.environment(kind).sites.map((site) => new URL(site.url).origin);

const appHosts = (project: Project): string[] => [
  ...new Set(
    project
      .toDto()
      .environments.flatMap((env) => env.urls.map((appUrl) => new URL(appUrl.url).hostname))
      .filter((host) => host !== "localhost" && host !== "127.0.0.1"),
  ),
];

class LocalEnvironmentFactory implements EnvironmentFactory {
  create(project: Project): EnvironmentProfile {
    return {
      kind: "local",
      access: project.environment("local").access,
      allowsMachineFixes: true,
      browserInteraction: "allow",
      allowedOrigins: appOrigins(project, "local"),
      lookOnlyOrigins: siteOrigins(project, "local"),
      internalHosts: appHosts(project),
    };
  }
}

/** Dev and staging: shared servers, not your Mac. Browser interaction and machine fixes need your approval. */
class SharedServerEnvironmentFactory implements EnvironmentFactory {
  constructor(private readonly kind: "dev" | "staging") {}

  create(project: Project): EnvironmentProfile {
    return {
      kind: this.kind,
      access: project.environment(this.kind).access,
      allowsMachineFixes: true,
      browserInteraction: "approve",
      allowedOrigins: appOrigins(project, this.kind),
      lookOnlyOrigins: siteOrigins(project, this.kind),
      internalHosts: appHosts(project),
    };
  }
}

/** Production is read-only whatever the project file says. */
class ProductionEnvironmentFactory implements EnvironmentFactory {
  create(project: Project): EnvironmentProfile {
    return {
      kind: "production",
      access: "readOnly",
      allowsMachineFixes: false,
      browserInteraction: "deny",
      allowedOrigins: appOrigins(project, "production"),
      lookOnlyOrigins: siteOrigins(project, "production"),
      internalHosts: appHosts(project),
    };
  }
}

export const ENVIRONMENT_FACTORIES: ReadonlyMap<EnvironmentKind, EnvironmentFactory> = new Map<
  EnvironmentKind,
  EnvironmentFactory
>([
  ["local", new LocalEnvironmentFactory()],
  ["dev", new SharedServerEnvironmentFactory("dev")],
  ["staging", new SharedServerEnvironmentFactory("staging")],
  ["production", new ProductionEnvironmentFactory()],
]);

export const environmentProfile = (project: Project, kind: EnvironmentKind): EnvironmentProfile => {
  const factory = ENVIRONMENT_FACTORIES.get(kind);
  if (!factory) throw new Error(`No environment factory for ${kind}`);
  return factory.create(project);
};
