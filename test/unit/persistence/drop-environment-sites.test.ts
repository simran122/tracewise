import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { dropEnvironmentSites } from "../../../src/server/persistence/migrations/drop-environment-sites.js";

describe("migration 14: drop environment sites", () => {
  it("removes the old look-only site lists and leaves everything else as it was", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, definition_json TEXT, updated_at TEXT)");
    const withSites = {
      id: "shop",
      environments: [
        {
          kind: "local",
          access: "readWrite",
          urls: [{ label: "Web", url: "http://localhost:5173" }],
          sites: [],
        },
        {
          kind: "staging",
          access: "readOnly",
          urls: [],
          sites: [{ label: "Grafana", url: "https://g.example" }],
        },
      ],
    };
    const without = { id: "api", environments: [{ kind: "local", access: "readWrite", urls: [] }] };
    const insert = db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)");
    insert.run("shop", "Shop", JSON.stringify(withSites), "t");
    insert.run("api", "API", JSON.stringify(without), "t");

    dropEnvironmentSites(db);

    const read = (id: string): unknown =>
      JSON.parse(
        String(db.prepare("SELECT definition_json FROM projects WHERE id = ?").get(id)?.["definition_json"]),
      );
    expect(read("shop")).toEqual({
      id: "shop",
      environments: [
        { kind: "local", access: "readWrite", urls: [{ label: "Web", url: "http://localhost:5173" }] },
        { kind: "staging", access: "readOnly", urls: [] },
      ],
    });
    expect(read("api")).toEqual(without);
  });
});
