import type { Client as SshClient, ConnectConfig } from "ssh2";
import { z } from "zod";
import {
  LOG_TARGET_LABELS,
  type LogTarget,
  logTargetId,
  parseLogTargetId,
} from "../../../shared/schemas/data-source.js";
import { sshFingerprint } from "../../ssh/fingerprint.js";
import type { OpenConnection } from "../run-connections.js";
import { UntrustedHostKeyError, sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec } from "./connector.js";
import {
  DISCOVER_ALL,
  MAX_LINES,
  PROBE,
  type RemoteCommand,
  buildLogCommand,
  parseDiscoveryAll,
} from "./remote-log-commands.js";
import {
  CHECK_NAMES,
  type CheckName,
  DIAGNOSTIC_CHECKS,
  type DiagnosticCheck,
  NEEDS,
  dockerSince,
} from "./server-diagnostics.js";
import { FIX_ACTIONS, FIX_NAMES, resolveFix } from "./server-fixes.js";

const READY_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 512 * 1024;

interface CommandOutput {
  readonly output: string;
  /** Cut at the byte cap or the timeout. */
  readonly truncated: boolean;
  /** Null when the server didn't report one (cut off, or killed by a signal). */
  readonly exitCode: number | null;
}

/** One SSH connection that can only run commands built by remote-log-commands (no shell, no agent text). */
interface ServerShell {
  readonly login: string;
  /** The server's UTC offset, e.g. "+05:30" (for log lines without a zone). */
  readonly utcOffset: string;
  readonly system: string;
  run(command: RemoteCommand): Promise<CommandOutput>;
}

/** `ssh-keygen -l` style: SHA256 of the raw host key, base64 without padding. */

const exec = (client: SshClient, command: RemoteCommand): Promise<CommandOutput> =>
  new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let exitCode: number | null = null;
      const stop = (): void => {
        truncated = true;
        stream.close();
      };
      const timer = setTimeout(stop, COMMAND_TIMEOUT_MS);
      const take = (data: Buffer): void => {
        if (size >= MAX_OUTPUT_BYTES) return;
        chunks.push(data);
        size += data.length;
        if (size >= MAX_OUTPUT_BYTES) stop();
      };
      stream.on("data", take);
      stream.stderr.on("data", take);
      stream.on("exit", (code: number | null) => {
        exitCode = code;
      });
      stream.on("close", () => {
        clearTimeout(timer);
        resolve({
          output: Buffer.concat(chunks).subarray(0, MAX_OUTPUT_BYTES).toString("utf8"),
          truncated,
          exitCode,
        });
      });
    });
  });

const formatOffset = (raw: string): string => {
  const match = /^([+-])(\d{2})(\d{2})$/.exec(raw.trim());
  return match ? `${match[1] ?? "+"}${match[2] ?? "00"}:${match[3] ?? "00"}` : "unknown";
};

const lines = (output: string): string[] => {
  const all = output.split("\n");
  if (all.at(-1) === "") all.pop();
  return all;
};

/** "now", "now-15m", "now-2h", "now-1d", or an ISO time with a zone (local times without one are refused). */
const RELATIVE = /^now(?:-(\d{1,4})([smhd]))?$/;
const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const time = z
  .union([z.string().regex(RELATIVE), z.iso.datetime({ offset: true })])
  .optional()
  .describe("'now-1h' style, or ISO 8601 with a zone (e.g. 2026-10-16T14:00:00+05:30)");

const toDate = (value: unknown, now: number): Date | undefined => {
  if (typeof value !== "string") return undefined;
  const relative = RELATIVE.exec(value);
  if (!relative) return new Date(value);
  return new Date(now - Number(relative[1] ?? 0) * (UNIT_MS[relative[2] ?? "s"] ?? 0));
};

/** Every log on the server right now: Docker containers, PM2 apps, running systemd units, log files. */
const discover = async (shell: ServerShell): Promise<LogTarget[]> =>
  parseDiscoveryAll((await shell.run(DISCOVER_ALL)).output);

const findTarget = (id: string): LogTarget => {
  const target = parseLogTargetId(id);
  if (!target) {
    throw new Error(
      `"${id}" isn't a log on this server: use a target from server_log_targets (a file must be a log file).`,
    );
  }
  return target;
};

/** One diagnostic, read into what the agent gets. `value` was validated by the caller. */
const runCheck = async (
  shell: ServerShell,
  name: CheckName,
  value: string,
): Promise<{ readonly result: unknown; readonly truncated?: true }> => {
  const check: DiagnosticCheck = DIAGNOSTIC_CHECKS[name];
  const output = await shell.run(check.build(value));
  return { result: check.read(output.output), ...(output.truncated ? { truncated: true } : {}) };
};

/** Fix action output kept for the agent: the end, where errors are. */
const FIX_OUTPUT_LINES = 60;

/** The checks agents can run, one line each, from the catalog (so the description can't drift from it). */
const CHECK_LIST = CHECK_NAMES.map((name) => `- ${name}: ${DIAGNOSTIC_CHECKS[name].summary}`).join("\n");

const FIX_LIST = FIX_NAMES.map((name) => `- ${name}: ${FIX_ACTIONS[name].summary}`).join("\n");

const TOOLS: readonly SourceToolSpec<ServerShell>[] = [
  sourceTool<ServerShell>({
    name: "server_log_targets",
    description:
      "Every log on a server right now (Docker containers, PM2 apps, running systemd units, log files), plus the " +
      "server's UTC offset. Any of them can be read with server_logs.",
    input: z.object({}),
    run: async (shell) => ({
      server: shell.login,
      utcOffset: shell.utcOffset,
      targets: (await discover(shell)).map((t) => ({
        target: logTargetId(t),
        type: LOG_TARGET_LABELS[t.type],
      })),
    }),
  }),
  sourceTool<ServerShell>({
    name: "server_diagnose",
    description:
      "Runs one read-only machine check on a server and returns what it found. No shell: pick a check by name.\n" +
      CHECK_LIST,
    input: z.object({
      check: z.enum(CHECK_NAMES),
      target: z
        .string()
        .min(1)
        .max(260)
        .optional()
        .describe("For docker_inspect: a container; for unit_status: a systemd unit"),
      since: z
        .string()
        .min(1)
        .max(40)
        .optional()
        .describe("For docker_events: 'now-1h' or an ISO time with a zone"),
    }),
    run: async (shell, args) => {
      const name = args["check"] as CheckName;
      const check: DiagnosticCheck = DIAGNOSTIC_CHECKS[name];
      let value = "";
      if (check.needs !== null) {
        const given = check.needs === "since" ? args["since"] : args["target"];
        const need = NEEDS[check.needs];
        value = typeof given === "string" ? (check.needs === "since" ? dockerSince(given) : given) : "";
        if (!need.pattern.test(value)) throw new Error(`${name} needs ${need.hint}.`);
      }
      return { check: name, server: shell.login, ...(await runCheck(shell, name, value)) };
    },
  }),
  sourceTool<ServerShell>({
    name: "server_fix",
    description:
      "Runs one fix action on a server: local, dev and staging only, never production. The user approves each " +
      "call after seeing the exact command; the action's check runs before and after. Diagnose first.\n" +
      FIX_LIST,
    input: z.object({
      action: z.enum(FIX_NAMES),
      target: z
        .string()
        .min(1)
        .max(260)
        .optional()
        .describe("A container, systemd unit or PM2 app, for the actions that need one"),
      pid: z.number().int().optional().describe("For stop_process and kill_process: from top_processes"),
      days: z
        .number()
        .int()
        .min(1)
        .max(90)
        .optional()
        .describe("For vacuum_journal: days of journal to keep"),
    }),
    preview: (args) => {
      const { fix, value } = resolveFix(args);
      return { action: fix.label(value), command: fix.build(value), undo: fix.undo };
    },
    run: async (shell, args) => {
      const { fix, value } = resolveFix(args);
      const before = await runCheck(shell, fix.check, value);
      const done = await shell.run(fix.build(value));
      const after = await runCheck(shell, fix.check, value);
      return {
        action: args["action"],
        server: shell.login,
        ok: done.exitCode === 0,
        exitCode: done.exitCode,
        output: lines(done.output).slice(-FIX_OUTPUT_LINES),
        check: fix.check,
        before: before.result,
        after: after.result,
      };
    },
  }),
  sourceTool<ServerShell>({
    name: "server_logs",
    description:
      "Newest lines of one log target, optionally within a time window (Docker, systemd) and filtered by fixed text " +
      `(case-insensitive). Up to ${MAX_LINES} lines.`,
    input: z.object({
      target: z.string().min(1).max(1100).describe("A target from server_log_targets, e.g. 'docker:api'"),
      since: time,
      until: time,
      contains: z.string().min(1).max(200).optional().describe("Only lines containing this text"),
      lines: z.number().int().min(1).max(MAX_LINES).default(100),
    }),
    run: async (shell, args) => {
      const target = findTarget(String(args["target"]));
      const now = Date.now();
      const since = toDate(args["since"], now);
      const until = toDate(args["until"], now);
      const contains = typeof args["contains"] === "string" ? args["contains"] : undefined;
      const built = buildLogCommand(target, {
        lines: Number(args["lines"]),
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        ...(contains ? { contains } : {}),
      });
      const result = await shell.run(built.command);
      return {
        target: logTargetId(target),
        server: shell.login,
        utcOffset: shell.utcOffset,
        window: built.timeWindowApplied
          ? { since: since?.toISOString() ?? null, until: until?.toISOString() ?? null }
          : "Newest lines only: plain log files have no time index. Line times are in the app's format, " +
            "usually the server's zone.",
        lines: lines(result.output),
        ...(result.truncated ? { truncated: true } : {}),
      };
    },
  }),
];

export const serverConnector: Connector<"server", ServerShell> = {
  kind: "server",
  open: async (source, secrets): Promise<OpenConnection<ServerShell>> => {
    // Loaded on first use.
    const { Client } = await import("ssh2");
    const client = new Client();
    // A permanent listener for the client's whole life: a lost connection can emit 'error' more than once (the
    // socket tears down after "connection lost before handshake"), and a second emit with no listener crashes the
    // whole process (Node throws on an unhandled 'error'). The connect promise's own once("error") still rejects.
    client.on("error", () => undefined);
    const pinned = source.hostKey;
    let presented: string | null = null;
    const { host, port, username } = source.config.settings;
    const config: ConnectConfig = {
      host,
      port,
      username,
      readyTimeout: READY_TIMEOUT_MS,
      // Only the methods we have, key first: the default starts with "none", a slow refusal on a far server.
      authHandler: [
        ...(secrets["privateKey"] ? (["publickey"] as const) : []),
        ...(secrets["password"] ? (["password"] as const) : []),
      ],
      keepaliveInterval: 30_000,
      hostVerifier: (key: Buffer): boolean => {
        presented = sshFingerprint(key);
        return presented === pinned;
      },
      ...(secrets["privateKey"] ? { privateKey: secrets["privateKey"] } : {}),
      ...(secrets["passphrase"] ? { passphrase: secrets["passphrase"] } : {}),
      ...(secrets["password"] ? { password: secrets["password"] } : {}),
    };
    await new Promise<void>((resolve, reject) => {
      client
        .once("ready", () => {
          resolve();
        })
        .once("error", (error: Error) => {
          reject(
            presented !== null && presented !== pinned
              ? new UntrustedHostKeyError(presented, pinned !== null)
              : error,
          );
        })
        .connect(config);
    }).catch((error: unknown) => {
      // ssh2's key-parsing errors can quote decoded key bytes: never pass those on.
      throw error instanceof Error && /privateKey|passphrase|OpenSSH key/i.test(error.message)
        ? new Error("The saved private key can't be used: it isn't a valid key, or the passphrase is wrong.")
        : error;
    });
    const close = (): Promise<void> => {
      client.end();
      return Promise.resolve();
    };
    try {
      const [login = username, hostname = host, offset = "", system = "Linux"] = lines(
        (await exec(client, PROBE)).output,
      );
      const shell: ServerShell = {
        login: `${login}@${hostname}`,
        utcOffset: formatOffset(offset),
        system,
        run: (command) => exec(client, command),
      };
      return { handle: shell, close };
    } catch (error: unknown) {
      await close();
      throw error;
    }
  },
  test: async (shell): Promise<ConnectionTestResult> => {
    const logs = await discover(shell);
    return {
      ok: true,
      summary: `${shell.system} · ${shell.login} · UTC${shell.utcOffset} · ${String(logs.length)} logs agents can read`,
      warnings: shell.login.startsWith("root@")
        ? ["Connected as root: a dedicated user (adm, systemd-journal groups) would be safer."]
        : [],
    };
  },
  tools: TOOLS,
};
