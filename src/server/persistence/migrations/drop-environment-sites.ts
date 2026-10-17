import type { DatabaseSync } from "node:sqlite";

/**
 * Projects saved while environments had "other sites (look only)" (2026-10-17) carry a `sites` list the schema no
 * longer has (and strict parsing would refuse): agents may now open any site, asking you first in Manual mode.
 */
export const dropEnvironmentSites = (db: DatabaseSync): void => {
  const rows = db.prepare("SELECT id, definition_json FROM projects").all();
  const update = db.prepare("UPDATE projects SET definition_json = ? WHERE id = ?");
  for (const row of rows) {
    const id = row["id"];
    const json = row["definition_json"];
    if (typeof id !== "string" || typeof json !== "string") continue;
    const project = JSON.parse(json) as { environments?: Record<string, unknown>[] };
    if (!project.environments?.some((env) => "sites" in env)) continue;
    for (const env of project.environments) delete env["sites"];
    update.run(JSON.stringify(project), id);
  }
};
