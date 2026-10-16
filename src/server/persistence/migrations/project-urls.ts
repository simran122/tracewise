import type { DatabaseSync } from "node:sqlite";

/**
 * Migration 3: app URLs belong to the project's environment, each with a label saying what runs there.
 * Before: `environments[].deployments: [{ repoId, url }]`. After: `environments[].urls: [{ label, url }]`,
 * labelled generically from the repo's role: "Web app", "API", "Worker", "App" (" 2", " 3" when one repeats).
 * Works on plain JSON on purpose: it must keep running even after the zod schema evolves.
 */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Generic labels by repo role; never the repo's or project's name. */
const LABEL_BY_ROLE: Readonly<Record<string, string>> = {
  frontend: "Web app",
  backend: "API",
  worker: "Worker",
  shared: "App",
};

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

export const projectUrlsFromDeployments = (definition: unknown): unknown => {
  if (!isObject(definition)) return definition;
  const repoLabels = new Map<string, string>();
  for (const repo of asArray(definition["repos"])) {
    if (!isObject(repo)) continue;
    const id = text(repo["id"]);
    if (id) repoLabels.set(id, LABEL_BY_ROLE[text(repo["role"]) ?? ""] ?? "App");
  }
  const environments = asArray(definition["environments"]).map((env) => {
    if (!isObject(env) || !("deployments" in env)) return env;
    const used = new Map<string, number>();
    const urls = asArray(env["deployments"]).flatMap((deployment) => {
      if (!isObject(deployment)) return [];
      const url = text(deployment["url"]);
      if (!url) return [];
      const repoId = text(deployment["repoId"]);
      const base = (repoId ? repoLabels.get(repoId) : undefined) ?? "App";
      const count = (used.get(base.toLowerCase()) ?? 0) + 1;
      used.set(base.toLowerCase(), count);
      return [{ label: count === 1 ? base : `${base} ${count}`, url }];
    });
    const rest: Json = { ...env };
    delete rest["deployments"];
    return { ...rest, urls };
  });
  return { ...definition, environments };
};

export const migrateProjectUrls = (db: DatabaseSync): void => {
  const rows = db.prepare("SELECT id, definition_json FROM projects").all();
  const update = db.prepare("UPDATE projects SET definition_json = ? WHERE id = ?");
  for (const row of rows) {
    const id = row["id"];
    const json = row["definition_json"];
    if (typeof id !== "string" || typeof json !== "string") continue;
    update.run(JSON.stringify(projectUrlsFromDeployments(JSON.parse(json))), id);
  }
};
