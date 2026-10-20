import { describe, expect, it } from "vitest";
import { PermissionSessionRegistry } from "../../../src/server/permissions/permission-sessions.js";
import { profile } from "../../support/permissions.js";

const context = (runId: string) => ({
  runId,
  projectId: "shop",
  source: { phase: "triage" } as const,
  mode: "manual" as const,
  environment: profile(),
  repoPaths: [],
  cwd: "/repos/shop-web",
  trustedDocDomains: [],
  sandbox: false,
});

describe("PermissionSessionRegistry", () => {
  it("switches every session of one run to the new mode, and only that run", () => {
    const registry = new PermissionSessionRegistry();
    const lead = registry.register(context("run-1"));
    const specialist = registry.register(context("run-1"));
    const other = registry.register(context("run-2"));

    registry.setMode("run-1", "auto");
    expect(registry.resolve(lead)?.mode).toBe("auto");
    expect(registry.resolve(specialist)?.mode).toBe("auto");
    expect(registry.resolve(other)?.mode).toBe("manual");
  });
});
