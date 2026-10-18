import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface UncleanExit {
  /** The previous instance didn't remove its marker, so it crashed or was killed rather than shut down. */
  readonly unclean: boolean;
  /** When that previous instance had started (from the marker), or null if unknown. */
  readonly startedAt: string | null;
}

/**
 * A marker file written on startup and removed on a clean shutdown. If it's still there next startup, the previous
 * run crashed (an unhandled error, OOM, SIGKILL) instead of exiting cleanly — the signal behind the crash notice.
 */
export interface CrashSentinel {
  /** Reads the marker to see if the last exit was unclean, then (re)writes it for this run. Call once at startup. */
  checkAndArm(): UncleanExit;
  /** Removes the marker. Call on a clean shutdown so the next start doesn't report a crash. */
  disarm(): void;
}

export const fileCrashSentinel = (homeDir: string): CrashSentinel => {
  const path = join(homeDir, "running.lock");
  return {
    checkAndArm(): UncleanExit {
      let unclean = false;
      let startedAt: string | null = null;
      try {
        if (existsSync(path)) {
          unclean = true;
          startedAt = readFileSync(path, "utf8").trim() || null;
        }
      } catch {
        // A marker we can't read is treated as no prior crash: never block startup on it.
      }
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, new Date().toISOString());
      } catch {
        // Can't write the marker: we just won't detect the next crash; startup still proceeds.
      }
      return { unclean, startedAt };
    },
    disarm(): void {
      try {
        rmSync(path, { force: true });
      } catch {
        // Already gone, or unwritable: nothing to do.
      }
    },
  };
};
