import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { LAUNCH_AGENT_LABEL } from "./launch-agent.js";

const run = promisify(execFile);

export interface ServiceController {
  /**
   * Rebuild the web assets, then restart the service a moment later (so the HTTP response flushes first). Rejects
   * if the build fails, leaving the running server untouched — a bad fix can't take the app down on restart.
   */
  rebuildAndRestart(): Promise<void>;
}

/** Restarts the launchd-managed server (the production deployment). Dev (`npm run server`) isn't under launchd. */
export class LaunchdServiceController implements ServiceController {
  constructor(
    private readonly repoPath: string,
    private readonly uid: number,
  ) {}

  async rebuildAndRestart(): Promise<void> {
    // A broken web build throws here, before anything restarts: the live server keeps running.
    await run("/bin/sh", ["-lc", "npm run build"], { cwd: this.repoPath, maxBuffer: 16 * 1024 * 1024 });
    const target = `gui/${String(this.uid)}/${LAUNCH_AGENT_LABEL}`;
    // Detached and delayed so this HTTP response flushes before kickstart kills us; the fresh server then boots.
    const child = spawn("/bin/sh", ["-lc", `sleep 1 && launchctl kickstart -k ${target}`], {
      cwd: this.repoPath,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
}
