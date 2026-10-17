import { describe, expect, it } from "vitest";
import { ENVIRONMENT_KINDS } from "../../../src/shared/constants.js";
import { Project } from "../../../src/server/domain/project/project.js";
import { environmentProfile } from "../../../src/server/environment/environment-profile.js";
import { sampleProject } from "../../support/samples.js";

const everywhere = new Project({
  ...sampleProject().toDto(),
  environments: ENVIRONMENT_KINDS.map((kind) => ({
    kind,
    access: "readWrite" as const,
    urls: [{ label: "Web app", url: `https://${kind}.shop.example.com` }],
    sites: [{ label: "Grafana", url: `https://grafana.example.com/${kind}` }],
  })),
});

describe("environment profiles", () => {
  it("gives each environment its own consistent safety family, dev like staging", () => {
    const summary = (kind: (typeof ENVIRONMENT_KINDS)[number]) => {
      const p = environmentProfile(everywhere, kind);
      return [p.kind, p.access, p.browserInteraction, p.allowsMachineFixes, p.allowedOrigins];
    };
    expect(ENVIRONMENT_KINDS.map(summary)).toEqual([
      ["local", "readWrite", "allow", true, ["https://local.shop.example.com"]],
      ["dev", "readWrite", "approve", true, ["https://dev.shop.example.com"]],
      ["staging", "readWrite", "approve", true, ["https://staging.shop.example.com"]],
      // Production is read-only whatever the project says.
      ["production", "readOnly", "deny", false, ["https://production.shop.example.com"]],
    ]);
  });
});
