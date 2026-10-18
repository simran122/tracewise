import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileCrashSentinel } from "../../../src/server/core/crash-sentinel.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "tw-sentinel-"));

describe("fileCrashSentinel", () => {
  it("reports a clean first start, then a crash when the marker is left behind", () => {
    const home = dir();
    // First ever start: no marker yet, so clean.
    expect(fileCrashSentinel(home).checkAndArm().unclean).toBe(false);
    // Started again without a clean shutdown (marker still there): a crash.
    expect(fileCrashSentinel(home).checkAndArm().unclean).toBe(true);
  });

  it("a clean shutdown (disarm) means the next start is clean", () => {
    const home = dir();
    const sentinel = fileCrashSentinel(home);
    sentinel.checkAndArm();
    sentinel.disarm();
    expect(fileCrashSentinel(home).checkAndArm().unclean).toBe(false);
  });
});
