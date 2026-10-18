import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SELF_PROJECT_ID, SelfHealPlanner, readLogTail } from "../../../src/server/application/self-heal.js";
import { ProjectStore } from "../../../src/server/persistence/stores.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixedClock } from "../../support/fakes.js";

const planner = (logPath = "/does/not/exist.log") =>
  new SelfHealPlanner(
    new ProjectStore(new Database(":memory:"), new FixedClock()),
    "/repos/tracewise",
    logPath,
    "http://localhost:4317",
  );

describe("SelfHealPlanner", () => {
  it("ensures the self project once, pointing at Tracewise's own repo", () => {
    const store = new ProjectStore(new Database(":memory:"), new FixedClock());
    const p = new SelfHealPlanner(store, "/repos/tracewise", "/no.log", "http://localhost:4317");
    p.ensureProject();
    p.ensureProject();
    const saved = store.get(SELF_PROJECT_ID);
    expect(saved).not.toBeNull();
    expect(store.list()).toHaveLength(1);
    expect(saved?.repos[0]?.localPath).toBe("/repos/tracewise");
    expect(saved?.environment("local").access).toBe("readWrite");
  });

  it("puts the log tail into the problem text", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-heal-"));
    const log = join(dir, "server.log");
    writeFileSync(log, "old line\nError: boom at server.ts:42\n");
    const problem = planner(log).problem();
    expect(problem).toContain("Error: boom at server.ts:42");
    expect(problem).toContain("own");
  });

  it("still builds a problem when the log can't be read", () => {
    const problem = planner().problem();
    expect(problem).toContain("couldn't be read");
  });
});

describe("readLogTail", () => {
  it("returns the last lines and empty string for a missing file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-tail-"));
    const log = join(dir, "a.log");
    writeFileSync(log, "1\n2\n3\n4\n5\n");
    expect(readLogTail(log, 2)).toBe("4\n5");
    expect(readLogTail(join(dir, "missing.log"))).toBe("");
  });
});
