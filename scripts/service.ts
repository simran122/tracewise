import { execFile } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadAppConfig } from "../src/server/core/config.js";
import { LAUNCH_AGENT_LABEL, launchAgentPlist } from "../src/server/ops/launch-agent.js";

/**
 * `npm run service:install | service:uninstall | service:restart | service:status`
 * Keeps the server running in the background: starts at login, restarts if it stops. No terminal needed.
 */
const run = promisify(execFile);
const config = loadAppConfig(process.env);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
const logFile = join(config.homeDir, "logs", "server.log");
const uid = process.getuid?.() ?? 0;
const target = `gui/${uid}/${LAUNCH_AGENT_LABEL}`;
const url = `http://localhost:${config.port}`;

const whichDir = async (bin: string): Promise<string | null> =>
  run("/bin/sh", ["-lc", `command -v ${bin}`])
    .then(({ stdout }) => dirname(stdout.trim()))
    .catch(() => null);

const install = async (): Promise<void> => {
  const claudeDir = await whichDir("claude");
  if (!claudeDir)
    throw new Error("The `claude` CLI isn't on your PATH. Install and log in to Claude Code first.");
  const path = [
    dirname(process.execPath),
    claudeDir,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(plistPath), { recursive: true });
  writeFileSync(
    plistPath,
    launchAgentPlist({
      program: [
        process.execPath,
        "--import",
        import.meta.resolve("tsx/esm"),
        join(repo, "src", "server", "main.ts"),
      ],
      workingDirectory: repo,
      logFile,
      environment: { PATH: [...new Set(path)].join(":"), HOME: homedir() },
    }),
    { mode: 0o644 },
  );
  await run("launchctl", ["bootout", target]).catch(() => undefined);
  await run("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
  process.stdout.write(
    `Installed. The server starts at login and restarts if it stops.\nOpen ${url}\nLogs: ${logFile}\n`,
  );
};

const uninstall = async (): Promise<void> => {
  await run("launchctl", ["bootout", target]).catch(() => undefined);
  if (existsSync(plistPath)) unlinkSync(plistPath);
  process.stdout.write("Removed. Start the server yourself with `npm run server` from now on.\n");
};

const restart = async (): Promise<void> => {
  await run("launchctl", ["kickstart", "-k", target]);
  process.stdout.write(`Restarted. ${url}\n`);
};

const status = async (): Promise<void> => {
  const info = await run("launchctl", ["print", target]).catch(() => null);
  if (!info) {
    process.stdout.write("Not installed. Run `npm run service:install`.\n");
    return;
  }
  const state = /state = (\w+)/.exec(info.stdout)?.[1] ?? "unknown";
  const pid = /pid = (\d+)/.exec(info.stdout)?.[1];
  const reachable = await fetch(`${url}/api/auth/state`)
    .then((r) => r.ok)
    .catch(() => false);
  process.stdout.write(
    `Service: ${state}${pid ? ` (pid ${pid})` : ""}\nDashboard: ${reachable ? `up at ${url}` : "not answering yet"}\nLogs: ${logFile}\n`,
  );
};

const COMMANDS: Readonly<Record<string, () => Promise<void>>> = { install, uninstall, restart, status };

const command = COMMANDS[process.argv[2] ?? ""];
if (!command) {
  process.stderr.write("Usage: tsx scripts/service.ts install|uninstall|restart|status\n");
  process.exit(2);
}
await command().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
