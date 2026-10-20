import { openSync, readSync, statSync, closeSync } from "node:fs";
import { SELF_HEAL_PROJECT_ID } from "../../shared/constants.js";
import type { ProjectDto } from "../../shared/schemas/project.js";
import type { ProjectStore } from "../persistence/stores.js";

/** The built-in project self-heal runs against: Tracewise's own repository. */
export const SELF_PROJECT_ID = SELF_HEAL_PROJECT_ID;
export const SELF_ENVIRONMENT = "local" as const;

const LOG_TAIL_BYTES = 64 * 1024;
const LOG_TAIL_LINES = 200;

/** Reads roughly the last `maxLines` lines of a file without loading the whole thing. Empty string if unreadable. */
export const readLogTail = (path: string, maxLines = LOG_TAIL_LINES): string => {
  let fd: number | null = null;
  try {
    const { size } = statSync(path);
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const length = size - start;
    if (length <= 0) return "";
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    // Strip trailing newlines first, so a final "\n" doesn't count as an empty last line.
    const text = buffer.toString("utf8").replace(/\n+$/, "");
    return text.split("\n").slice(-maxLines).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

/**
 * Prepares a self-heal run: ensures the built-in project pointing at Tracewise's own repo, and builds the problem
 * text from the tail of its server log. The run itself goes through the normal machinery (Lead + specialists), and
 * the fix is applied with your approval (Fix it) like any other run.
 */
export class SelfHealPlanner {
  constructor(
    private readonly projects: ProjectStore,
    private readonly repoPath: string,
    private readonly logPath: string,
    private readonly dashboardUrl: string,
    private readonly tail: (path: string, maxLines?: number) => string = readLogTail,
  ) {}

  ensureProject(): void {
    if (this.projects.get(SELF_PROJECT_ID)) return;
    const project: ProjectDto = {
      id: SELF_PROJECT_ID,
      name: "Tracewise (self-heal)",
      repos: [
        {
          id: "tracewise",
          name: "tracewise",
          role: "backend",
          stack: "node",
          localPath: this.repoPath,
          primary: true,
        },
      ],
      environments: [
        {
          kind: SELF_ENVIRONMENT,
          access: "readWrite",
          urls: [{ label: "Dashboard", url: this.dashboardUrl }],
        },
      ],
    };
    this.projects.save(project);
  }

  problem(): string {
    const log = this.tail(this.logPath);
    const tail = log
      ? `Below is the tail of its server log:\n\n<server_log>\n${log}\n</server_log>`
      : "Its server log couldn't be read; look for the most recent failure in the code and recent changes.";
    return [
      "Tracewise (this very app) crashed or misbehaved and restarted. You are debugging Tracewise's own",
      "repository. Find the root cause in this repo (an unhandled error, a bad state, a regression) and propose a",
      "fix. Check recent commits with git log if it helps.",
      "",
      tail,
    ].join("\n");
  }
}
