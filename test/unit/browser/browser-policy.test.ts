import { describe, expect, it } from "vitest";
import {
  CHROME_DENIED_TOOLS,
  CHROME_TOOLS,
  ClaudeInChromePolicy,
} from "../../../src/server/browser/browser-policy.js";
import { Project } from "../../../src/server/domain/project/project.js";
import { ALWAYS_DENIED_TOOLS } from "../../../src/server/orchestrator/session-policy.js";
import { sampleProject, sampleRequest } from "../../support/samples.js";

const withUrls = new Project({
  ...sampleProject().toDto(),
  environments: [
    {
      kind: "local",
      access: "readWrite",
      urls: [{ label: "Web app", url: "http://localhost:5180" }],
      sites: [{ label: "Grafana", url: "https://grafana.example.com/d/shop" }],
    },
  ],
});

describe("ClaudeInChromePolicy", () => {
  const on = new ClaudeInChromePolicy(() => true);

  it("opens the browser for triage and frontend repos, not for backend repos or the RCA phase", () => {
    const request = sampleRequest(withUrls);
    expect(on.access(request, { phase: "triage" })).toEqual({
      tools: CHROME_TOOLS,
      urls: [{ label: "Web app", url: "http://localhost:5180" }],
      sites: [{ label: "Grafana", url: "https://grafana.example.com/d/shop" }],
    });
    expect(on.access(request, { phase: "repoInvestigation", repoId: "shop-web" })).not.toBeNull();
    expect(on.access(request, { phase: "repoInvestigation", repoId: "shop-api" })).toBeNull();
    expect(on.access(request, { phase: "rcaSynthesis" })).toBeNull();
  });

  it("stays closed when the setting is off or the environment has no app URLs", () => {
    expect(
      new ClaudeInChromePolicy(() => false).access(sampleRequest(withUrls), { phase: "triage" }),
    ).toBeNull();
    expect(on.access(sampleRequest(), { phase: "triage" })).toBeNull();
  });

  it("never grants tools that could carry files out or leave the browser, and always denies them", () => {
    expect(CHROME_TOOLS.filter((tool) => CHROME_DENIED_TOOLS.includes(tool))).toEqual([]);
    expect(ALWAYS_DENIED_TOOLS).toEqual(expect.arrayContaining([...CHROME_DENIED_TOOLS]));
  });
});
