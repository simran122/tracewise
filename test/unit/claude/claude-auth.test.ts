import { describe, expect, it } from "vitest";
import { ClaudeAuthMonitor } from "../../../src/server/claude/claude-auth.js";
import { ClaudeAuthWatchSessionRunner } from "../../../src/server/claude/session-runner-decorators.js";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import { ClaudeUnavailableError } from "../../../src/server/core/errors.js";
import type { ProcessLauncher, ProcessSpec, RunningProcess } from "../../../src/server/core/process.js";
import type { ClaudeStatus } from "../../../src/shared/schemas/claude.js";
import { FixedClock, ReplayLauncher, silentLogger } from "../../support/fakes.js";

const output = (status: Record<string, unknown>): string[] => JSON.stringify(status, null, 2).split("\n");

const SIGNED_IN = output({
  loggedIn: true,
  authMethod: "claude.ai",
  email: "you@example.com",
  subscriptionType: "team",
});
// Recorded from claude 2.1.302 with an empty config directory (exit code 1).
const SIGNED_OUT = output({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });

const monitor = (
  launcher: ProcessLauncher,
  env: Record<string, string> = { PATH: "/bin" },
): ClaudeAuthMonitor =>
  new ClaudeAuthMonitor(
    { claudeBin: "claude", homeDir: "/data" },
    launcher,
    new FixedClock(),
    silentLogger(),
    env,
  );

/** Prints whatever `next` holds at launch time, so one monitor can see a sign-out. */
class SwitchableLauncher implements ProcessLauncher {
  launches = 0;
  constructor(public next: readonly string[]) {}
  launch(spec: ProcessSpec): RunningProcess {
    this.launches += 1;
    return new ReplayLauncher(this.next).launch(spec);
  }
}

describe("ClaudeAuthMonitor", () => {
  it("reads a claude.ai login as connected, with the account and plan", async () => {
    const launcher = new ReplayLauncher(SIGNED_IN);
    const status = await monitor(launcher, { PATH: "/bin", ANTHROPIC_API_KEY: "sk-x" }).check();
    expect(status).toEqual({
      state: "connected",
      message: "Signed in with your Claude subscription.",
      email: "you@example.com",
      plan: "team",
      checkedAt: "2026-10-16T10:00:00.000Z",
    });
    const [spec] = launcher.launched;
    expect(spec?.args).toEqual(["auth", "status"]);
    // Same rule as runs: never an API key that would move the CLI off your subscription.
    expect(spec?.env).toEqual({ PATH: "/bin" });
  });

  it.each([
    ["signedOut", SIGNED_OUT, 1, "Claude Code is signed out. Run claude in a terminal, then /login."],
    [
      "notSubscription",
      output({ loggedIn: true, authMethod: "api_key" }),
      0,
      "Claude Code isn't signed in with claude.ai. Run claude in a terminal, then /login.",
    ],
    ["unavailable", ["command not found"], 127, "Claude Code's sign-in couldn't be read."],
  ] as const)("reports %s with what to do", async (state, lines, exitCode, message) => {
    const status = await monitor(new ReplayLauncher(lines, exitCode)).check();
    expect(status).toMatchObject({ state, message });
  });

  it("reports a CLI that can't be started", async () => {
    const launcher: ProcessLauncher = {
      launch: () => ({
        lines: (async function* nothing() {
          await Promise.resolve();
          yield* [];
        })(),
        exited: Promise.reject(new Error("spawn claude ENOENT")),
        stderrTail: () => "",
        kill: () => undefined,
      }),
    };
    await expect(monitor(launcher).check()).resolves.toMatchObject({
      state: "unavailable",
      message: "Claude Code couldn't run: spawn claude ENOENT",
    });
  });

  it("require() throws the reason when Claude Code can't be used", async () => {
    await expect(monitor(new ReplayLauncher(SIGNED_IN)).require()).resolves.toBeUndefined();
    await expect(monitor(new ReplayLauncher(SIGNED_OUT, 1)).require()).rejects.toThrow(
      new ClaudeUnavailableError("Claude Code is signed out. Run claude in a terminal, then /login."),
    );
  });

  it("shares a running check and tells listeners only when the state changes", async () => {
    const launcher = new SwitchableLauncher(SIGNED_IN);
    const auth = monitor(launcher);
    const heard: ClaudeStatus["state"][] = [];
    auth.subscribe((status) => heard.push(status.state));

    await Promise.all([auth.check(), auth.check(), auth.current()]);
    expect(launcher.launches).toBe(1);
    await auth.check();
    launcher.next = SIGNED_OUT;
    await auth.check();
    expect(heard).toEqual(["connected", "signedOut"]);
    await expect(auth.current()).resolves.toMatchObject({ state: "signedOut" });
    expect(launcher.launches).toBe(3);
  });
});

describe("ClaudeAuthWatchSessionRunner", () => {
  it("re-checks the sign-in when a session hits an account error", async () => {
    let checks = 0;
    const failing = new ClaudeUnavailableError("Claude Code: Not logged in · Please run /login");
    const watched = new ClaudeAuthWatchSessionRunner(
      { run: () => Promise.reject(failing) },
      {
        check: () => {
          checks += 1;
          return Promise.resolve({} as ClaudeStatus);
        },
      },
    );
    const spec = new ClaudeCommandBuilder("/repo", "p", "opus").value;
    await expect(watched.run(spec, {} as never)).rejects.toBe(failing);
    expect(checks).toBe(1);
  });
});
