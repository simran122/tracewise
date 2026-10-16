import { describe, expect, it } from "vitest";
import { projectUrlsFromDeployments } from "../../../src/server/persistence/migrations/project-urls.js";

describe("projectUrlsFromDeployments", () => {
  it("drops repo links, labels generically by role, and numbers repeats", () => {
    const before = {
      id: "shop",
      repos: [
        { id: "web", name: "Shop Web", role: "frontend" },
        { id: "api", name: "Shop API", role: "backend" },
        { id: "admin-api", name: "Admin API", role: "backend" },
      ],
      environments: [
        {
          kind: "local",
          deployments: [
            { repoId: "web", url: "http://localhost:5173" },
            { repoId: "api", url: "http://localhost:3000" },
            { repoId: "admin-api", url: "http://localhost:3001" },
            { repoId: "ghost", url: "http://localhost:9999" },
            { repoId: "web", url: "" },
          ],
        },
        { kind: "staging", urls: [{ label: "Web app", url: "https://staging.example.com" }] },
      ],
    };
    expect(projectUrlsFromDeployments(before)).toEqual({
      ...before,
      environments: [
        {
          kind: "local",
          urls: [
            { label: "Web app", url: "http://localhost:5173" },
            { label: "API", url: "http://localhost:3000" },
            { label: "API 2", url: "http://localhost:3001" },
            { label: "App", url: "http://localhost:9999" },
          ],
        },
        { kind: "staging", urls: [{ label: "Web app", url: "https://staging.example.com" }] },
      ],
    });
  });
});
