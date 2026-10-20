import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface ProcessSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Written to stdin, then stdin is closed. Keeps prompts out of argv (and `ps`). */
  readonly stdin: string;
}

export interface RunningProcess {
  /** Complete stdout lines, in order. */
  readonly lines: AsyncIterable<string>;
  /** Resolves with the exit code (null when killed by a signal). */
  readonly exited: Promise<number | null>;
  /** The last few KB of stderr, for diagnostics. */
  stderrTail(): string;
  kill(): void;
}

/** Abstracts process creation so tests can substitute a fake `claude`. */
export interface ProcessLauncher {
  launch(spec: ProcessSpec): RunningProcess;
}

/** A process whose input stays open: lines are written to it over time (`claude --input-format stream-json`). */
export type InteractiveProcessSpec = Omit<ProcessSpec, "stdin">;

export interface InteractiveProcess {
  /** Complete stdout lines, in order, until the process exits. */
  readonly lines: AsyncIterable<string>;
  readonly exited: Promise<number | null>;
  /** One line (a trailing newline is added if missing). */
  write(line: string): void;
  /** Closes stdin: the process finishes and exits on its own. */
  end(): void;
  kill(): void;
  stderrTail(): string;
}

export interface InteractiveProcessLauncher {
  launchInteractive(spec: InteractiveProcessSpec): InteractiveProcess;
}

const STDERR_TAIL_BYTES = 8192;

/**
 * Each process starts its own process group (`detached`), and stopping it signals the whole group: anything its
 * commands left running in the background (`cmd &`, a test runner's workers) stops with it instead of being orphaned.
 * A group already gone is fine.
 */
const killGroup = (child: ChildProcess): void => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // ESRCH: nothing left in the group.
  }
};

const spawnInGroup = (spec: InteractiveProcessSpec): ChildProcessWithoutNullStreams => {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  // When the process exits on its own, whatever it left behind in its group goes too.
  child.once("exit", () => {
    killGroup(child);
  });
  return child;
};

export class NodeProcessLauncher implements ProcessLauncher, InteractiveProcessLauncher {
  launchInteractive(spec: InteractiveProcessSpec): InteractiveProcess {
    const child = spawnInGroup(spec);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    // A write after the process died must not crash the server: the exit is reported through `exited`.
    child.stdin.on("error", () => undefined);
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        resolve(code);
      });
    });
    return {
      lines: createInterface({ input: child.stdout, crlfDelay: Infinity }),
      exited,
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
      },
      end: () => {
        child.stdin.end();
      },
      kill: () => {
        if (child.exitCode === null) killGroup(child);
      },
      stderrTail: () => stderr,
    };
  }

  launch(spec: ProcessSpec): RunningProcess {
    const child = spawnInGroup(spec);
    child.stdin.end(spec.stdin);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        resolve(code);
      });
    });
    return {
      lines: createInterface({ input: child.stdout, crlfDelay: Infinity }),
      exited,
      stderrTail: () => stderr,
      kill: () => {
        if (child.exitCode === null) killGroup(child);
      },
    };
  }
}
