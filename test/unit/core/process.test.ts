import { describe, expect, it } from "vitest";
import { NodeProcessLauncher } from "../../../src/server/core/process.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const gone = async (pid: number): Promise<boolean> => {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

/** The pid of the background job a script started (its first line). */
const backgroundPid = async (lines: AsyncIterable<string>): Promise<number> => {
  for await (const line of lines) return Number(line);
  throw new Error("no pid");
};

describe("NodeProcessLauncher", () => {
  it("stops what a session left running in the background when it exits", async () => {
    const child = new NodeProcessLauncher().launch({
      command: "sh",
      args: ["-c", "sleep 30 & echo $!"],
      cwd: process.cwd(),
      env: { PATH: process.env["PATH"] ?? "" },
      stdin: "",
    });
    const pid = await backgroundPid(child.lines);
    await child.exited;
    expect(await gone(pid)).toBe(true);
  });

  it("stops the whole process group when a session is stopped", async () => {
    const child = new NodeProcessLauncher().launch({
      command: "sh",
      args: ["-c", "sleep 30 & echo $!; sleep 30"],
      cwd: process.cwd(),
      env: { PATH: process.env["PATH"] ?? "" },
      stdin: "",
    });
    const pid = await backgroundPid(child.lines);
    child.kill();
    await child.exited;
    expect(await gone(pid)).toBe(true);
  });
});
