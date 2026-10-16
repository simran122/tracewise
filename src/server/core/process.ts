import { spawn } from "node:child_process";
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

const STDERR_TAIL_BYTES = 8192;

export class NodeProcessLauncher implements ProcessLauncher {
  launch(spec: ProcessSpec): RunningProcess {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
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
        if (child.exitCode === null) child.kill("SIGTERM");
      },
    };
  }
}
