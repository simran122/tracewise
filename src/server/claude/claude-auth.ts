import { z } from "zod";
import type { ClaudeAuthState, ClaudeStatus } from "../../shared/schemas/claude.js";
import type { AppConfig } from "../core/config.js";
import { ClaudeUnavailableError, errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { ProcessLauncher } from "../core/process.js";
import type { Clock } from "../core/system.js";
import { subscriptionEnv } from "./session-spec.js";

/** `claude auth status` output (spike: JSON on stdout, exit 1 when signed out). Loose: new fields are ignored. */
const authStatusSchema = z.looseObject({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  email: z.string().optional(),
  subscriptionType: z.string().optional(),
});

const RE_LOGIN = "Run claude in a terminal, then /login.";

const MESSAGES: Readonly<Record<Exclude<ClaudeAuthState, "unavailable">, string>> = {
  connected: "Signed in with your Claude subscription.",
  signedOut: `Claude Code is signed out. ${RE_LOGIN}`,
  notSubscription: `Claude Code isn't signed in with claude.ai. ${RE_LOGIN}`,
};

const CHECK_TIMEOUT_MS = 15_000;

export type ClaudeStatusListener = (status: ClaudeStatus) => void;

/**
 * Whether Claude Code can run on your subscription (PLAN §10b). Asks `claude auth status`, which makes no model
 * call and so uses none of your plan: at startup, every few minutes, before every run, and whenever a run hits a
 * sign-in error. Listeners (the dashboard stream) hear about every change of state.
 */
export class ClaudeAuthMonitor {
  private latest: ClaudeStatus | null = null;
  private inFlight: Promise<ClaudeStatus> | null = null;
  private readonly listeners = new Set<ClaudeStatusListener>();

  constructor(
    private readonly config: Pick<AppConfig, "claudeBin" | "homeDir">,
    private readonly launcher: ProcessLauncher,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly baseEnv: Readonly<Record<string, string | undefined>>,
  ) {}

  /** The last result, or a fresh check when there's none yet. */
  current(): Promise<ClaudeStatus> {
    return this.latest ? Promise.resolve(this.latest) : this.check();
  }

  /** Checks now; calls made while a check is running share it. */
  check(): Promise<ClaudeStatus> {
    this.inFlight ??= this.probe()
      .then((status) => {
        this.record(status);
        return status;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** Before anything that starts a Claude session: throws the reason when Claude Code can't be used. */
  async require(): Promise<void> {
    const status = await this.check();
    if (status.state !== "connected") throw new ClaudeUnavailableError(status.message);
  }

  subscribe(listener: ClaudeStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Checks now and then every `intervalMs`. Returns a stop function. */
  start(intervalMs: number): () => void {
    const tick = (): void => {
      void this.check();
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }

  private record(status: ClaudeStatus): void {
    const previous = this.latest?.state;
    this.latest = status;
    if (previous === status.state) return;
    this.logger[status.state === "connected" ? "info" : "warn"]("Claude Code sign-in", {
      state: status.state,
      reason: status.message,
    });
    for (const listener of this.listeners) listener(status);
  }

  private async probe(): Promise<ClaudeStatus> {
    const child = this.launcher.launch({
      command: this.config.claudeBin,
      args: ["auth", "status"],
      cwd: this.config.homeDir,
      env: subscriptionEnv(this.baseEnv),
      stdin: "",
    });
    const timer = setTimeout(() => {
      child.kill();
    }, CHECK_TIMEOUT_MS);
    try {
      const lines: string[] = [];
      for await (const line of child.lines) lines.push(line);
      await child.exited;
      return this.fromOutput(lines.join("\n"), child.stderrTail());
    } catch (error: unknown) {
      return this.status("unavailable", `Claude Code couldn't run: ${errorMessage(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private fromOutput(stdout: string, stderr: string): ClaudeStatus {
    let raw: unknown;
    try {
      raw = JSON.parse(stdout) as unknown;
    } catch {
      raw = undefined;
    }
    const parsed = authStatusSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = stderr.trim().split("\n")[0] ?? "";
      return this.status(
        "unavailable",
        `Claude Code's sign-in couldn't be read${detail ? `: ${detail}` : "."}`,
      );
    }
    const { loggedIn, authMethod, email, subscriptionType } = parsed.data;
    const state: ClaudeAuthState = !loggedIn
      ? "signedOut"
      : authMethod === "claude.ai"
        ? "connected"
        : "notSubscription";
    return this.status(state, MESSAGES[state], email ?? null, subscriptionType ?? null);
  }

  private status(
    state: ClaudeAuthState,
    message: string,
    email: string | null = null,
    plan: string | null = null,
  ): ClaudeStatus {
    return { state, message, email, plan, checkedAt: this.clock.now().toISOString() };
  }
}
