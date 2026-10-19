import { describe, expect, it, vi } from "vitest";
import { ProjectRemover } from "../../../src/server/application/project-remover.js";
import { Database } from "../../../src/server/persistence/database.js";
import { ProjectStore, RunEventLog, RunStore } from "../../../src/server/persistence/stores.js";
import { Run } from "../../../src/server/domain/run/run.js";
import { FixedClock, silentLogger } from "../../support/fakes.js";
import { sampleProject, sampleRequest } from "../../support/samples.js";

const setup = (activeIds: string[] = [], sources: { environment: string; id: string }[] = []) => {
  const db = new Database(":memory:");
  const clock = new FixedClock();
  const projects = new ProjectStore(db, clock);
  const runStore = new RunStore(db, clock);
  const events = new RunEventLog(db, clock);
  const dataSources = { remove: vi.fn().mockResolvedValue(undefined) };
  const kms = { removeProject: vi.fn().mockResolvedValue(undefined) };
  const credentials = { removeAllFor: vi.fn().mockResolvedValue(undefined) };
  const leadSessions = { close: vi.fn() };
  const remover = new ProjectRemover({
    projects,
    runStore,
    runs: { isActive: (id: string) => activeIds.includes(id) },
    dataSources,
    dataSourceStore: { list: () => sources as never },
    kms,
    credentials,
    leadSessions,
    events,
    logger: silentLogger(),
  });
  return { remover, projects, runStore, dataSources, kms, clock };
};

describe("ProjectRemover", () => {
  it("deletes the project, its runs, data sources and KMS state", async () => {
    const { remover, projects, runStore, dataSources, kms, clock } = setup([], [{ environment: "staging", id: "db" }]);
    projects.save(sampleProject().toDto());
    runStore.save(new Run("run-a", sampleRequest(), clock.now()));

    expect(await remover.remove(sampleProject().id)).toBe(true);
    expect(projects.get(sampleProject().id)).toBeNull();
    expect(runStore.get("run-a")).toBeNull();
    expect(dataSources.remove).toHaveBeenCalledWith(sampleProject().id, "staging", "db");
    expect(kms.removeProject).toHaveBeenCalledTimes(1);
  });

  it("returns false for an unknown project", async () => {
    const { remover } = setup();
    expect(await remover.remove("ghost")).toBe(false);
  });

  it("refuses while a run of the project is active", async () => {
    const { remover, projects, runStore, clock } = setup(["run-live"]);
    projects.save(sampleProject().toDto());
    runStore.save(new Run("run-live", sampleRequest(), clock.now()));
    await expect(remover.remove(sampleProject().id)).rejects.toThrow(/Stop the project's running run/);
    expect(projects.get(sampleProject().id)).not.toBeNull();
  });
});
