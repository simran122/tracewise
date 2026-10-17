import { afterEach, describe, expect, it } from "vitest";
import { ALL_PROJECTS, followProject, projectFilter, setProjectFilter } from "./ui-state.js";

describe("followProject: the project picker follows the run you open", () => {
  afterEach(() => {
    setProjectFilter(ALL_PROJECTS);
  });

  it("switches from another project to the run's, so the run list holds it", () => {
    setProjectFilter("sample-shop");
    followProject("parallel");
    expect(projectFilter.get()).toBe("parallel");
  });

  it("leaves All projects alone: every run is listed already", () => {
    setProjectFilter(ALL_PROJECTS);
    followProject("parallel");
    expect(projectFilter.get()).toBe(ALL_PROJECTS);
  });
});
