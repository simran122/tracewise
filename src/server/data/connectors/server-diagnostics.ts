import { z } from "zod";
import { LOG_TARGET_REFS } from "../../../shared/schemas/data-source.js";
import { type RemoteCommand, quote, remoteCommand } from "./remote-command.js";

/**
 * Read-only machine checks (PLAN §10d) for servers reached over SSH. Agents pick a check by name; the app builds the
 * command. Nothing here changes a machine, so every check runs without approval, production included. Process
 * arguments and environment values are never collected: they're where secrets live.
 */

export const MAX_OUTPUT_LINES = 300;

/** What a check needs besides the server: a container, a systemd unit, or a time window start. */
type Needs = "container" | "unit" | "since" | null;

export interface DiagnosticCheck {
  readonly area: "system" | "os" | "network" | "docker" | "runtime";
  /** One line, shown to agents in the tool description. */
  readonly summary: string;
  readonly needs: Needs;
  build(value: string): RemoteCommand;
  /** Raw output → what the agent gets (parsed and trimmed of anything sensitive). */
  read(output: string): unknown;
}

const lines = (output: string): string[] =>
  output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-MAX_OUTPUT_LINES);

const jsonLines = (output: string): unknown[] =>
  lines(output).flatMap((line) => {
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });

/** `docker ps` rows: what runs, its state and restarts. */
const dockerPsRow = z
  .object({
    Names: z.string(),
    Image: z.string(),
    State: z.string().optional(),
    Status: z.string(),
    RunningFor: z.string().optional(),
    Ports: z.string().optional(),
  })
  .transform((r) => ({
    name: r.Names,
    image: r.Image,
    state: r.State ?? null,
    status: r.Status,
    runningFor: r.RunningFor ?? null,
    ports: r.Ports ?? "",
  }));

const dockerDiskRow = z
  .object({ Type: z.string(), TotalCount: z.unknown(), Size: z.string(), Reclaimable: z.string() })
  .transform((r) => ({ type: r.Type, count: String(r.TotalCount), size: r.Size, reclaimable: r.Reclaimable }));

const dockerStatsRow = z
  .object({
    Name: z.string(),
    CPUPerc: z.string(),
    MemUsage: z.string(),
    MemPerc: z.string(),
    NetIO: z.string(),
    BlockIO: z.string(),
    PIDs: z.string(),
  })
  .transform((r) => ({
    name: r.Name,
    cpu: r.CPUPerc,
    memory: r.MemUsage,
    memoryPercent: r.MemPerc,
    network: r.NetIO,
    blockIo: r.BlockIO,
    pids: r.PIDs,
  }));

/** `docker inspect`: state, restarts, limits and health. Env keeps only variable names; values are dropped. */
const dockerInspect = z
  .object({
    Name: z.string(),
    RestartCount: z.number().optional(),
    State: z
      .object({
        Status: z.string(),
        Running: z.boolean(),
        Restarting: z.boolean().optional(),
        OOMKilled: z.boolean().optional(),
        ExitCode: z.number().optional(),
        Error: z.string().optional(),
        StartedAt: z.string().optional(),
        FinishedAt: z.string().optional(),
        Health: z
          .object({
            Status: z.string(),
            FailingStreak: z.number().optional(),
            Log: z.array(z.object({ ExitCode: z.number(), Output: z.string(), End: z.string() })).optional(),
          })
          .optional(),
      })
      .loose(),
    Config: z.object({ Image: z.string().optional(), Env: z.array(z.string()).optional() }).loose(),
    HostConfig: z
      .object({
        RestartPolicy: z.object({ Name: z.string() }).loose().optional(),
        Memory: z.number().optional(),
        NanoCpus: z.number().optional(),
      })
      .loose()
      .optional(),
  })
  .loose()
  .transform((c) => ({
    name: c.Name.replace(/^\//, ""),
    image: c.Config.Image ?? null,
    status: c.State.Status,
    running: c.State.Running,
    restarting: c.State.Restarting ?? false,
    oomKilled: c.State.OOMKilled ?? false,
    exitCode: c.State.ExitCode ?? null,
    // Docker reports "" for no error and 0 for no memory limit.
    error: (c.State.Error ?? "") === "" ? null : (c.State.Error ?? null),
    startedAt: c.State.StartedAt ?? null,
    finishedAt: c.State.FinishedAt ?? null,
    restartCount: c.RestartCount ?? 0,
    restartPolicy: c.HostConfig?.RestartPolicy?.Name ?? null,
    memoryLimitBytes: (c.HostConfig?.Memory ?? 0) > 0 ? (c.HostConfig?.Memory ?? null) : null,
    cpuLimit: c.HostConfig?.NanoCpus ? c.HostConfig.NanoCpus / 1e9 : null,
    health: c.State.Health
      ? {
          status: c.State.Health.Status,
          failingStreak: c.State.Health.FailingStreak ?? 0,
          recent: (c.State.Health.Log ?? []).slice(-3).map((h) => ({
            at: h.End,
            exitCode: h.ExitCode,
            output: h.Output.slice(0, 300),
          })),
        }
      : null,
    // Names only: values are where passwords and tokens live.
    envNames: (c.Config.Env ?? []).map((pair) => pair.split("=")[0] ?? ""),
  }));

const dockerEvent = z
  .object({
    Type: z.string().optional(),
    Action: z.string().optional(),
    status: z.string().optional(),
    time: z.number().optional(),
    Actor: z
      .object({ Attributes: z.record(z.string(), z.string()).optional() })
      .loose()
      .optional(),
  })
  .loose()
  .transform((e) => ({
    at: e.time ? new Date(e.time * 1000).toISOString() : null,
    type: e.Type ?? null,
    action: e.Action ?? e.status ?? null,
    // Only identifying attributes: labels can hold anything.
    name: e.Actor?.Attributes?.["name"] ?? null,
    image: e.Actor?.Attributes?.["image"] ?? null,
    exitCode: e.Actor?.Attributes?.["exitCode"] ?? null,
  }));

/** `pm2 jlist`: status and restarts per app; the app's env (pm2_env.env and friends) is never passed on. */
const pm2App = z
  .object({
    name: z.string(),
    pm_id: z.number(),
    monit: z.object({ memory: z.number(), cpu: z.number() }).loose().optional(),
    pm2_env: z
      .object({
        status: z.string(),
        restart_time: z.number().optional(),
        unstable_restarts: z.number().optional(),
        pm_uptime: z.number().optional(),
        exec_mode: z.string().optional(),
        node_version: z.string().optional(),
      })
      .loose(),
  })
  .loose()
  .transform((a) => ({
    name: a.name,
    id: a.pm_id,
    status: a.pm2_env.status,
    restarts: a.pm2_env.restart_time ?? 0,
    unstableRestarts: a.pm2_env.unstable_restarts ?? 0,
    upSince: a.pm2_env.pm_uptime ? new Date(a.pm2_env.pm_uptime).toISOString() : null,
    memoryBytes: a.monit?.memory ?? null,
    cpuPercent: a.monit?.cpu ?? null,
    mode: a.pm2_env.exec_mode ?? null,
    node: a.pm2_env.node_version ?? null,
  }));

const parseEach = <T>(schema: z.ZodType<T>, rows: readonly unknown[]): T[] =>
  rows.flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });

/** Docker answers on stderr when it's missing or not allowed: say so plainly instead of returning nothing. */
const orDockerProblem = (output: string, rows: unknown[]): unknown =>
  rows.length > 0 || !/docker|permission denied|not found/i.test(output)
    ? rows
    : { problem: lines(output).join(" ") };

/** `ps` columns, parsed and sorted here so it works with GNU and BusyBox `ps` alike. Command names only. */
const topProcesses = (output: string): unknown =>
  lines(output)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 7 && /^\d+$/.test(cols[0] ?? ""))
    .map(([pid, user, cpu, mem, rss, etime, ...command]) => ({
      pid: Number(pid),
      user,
      cpuPercent: Number(cpu),
      memoryPercent: Number(mem),
      rssKb: Number(rss),
      elapsed: etime,
      command: command.join(" "),
    }))
    .sort((a, b) => b.cpuPercent - a.cpuPercent || b.memoryPercent - a.memoryPercent)
    .slice(0, 20);

const UNIT_PROPERTIES = [
  "ActiveState",
  "SubState",
  "Result",
  "NRestarts",
  "ExecMainStatus",
  "ExecMainCode",
  "ActiveEnterTimestamp",
  "InactiveEnterTimestamp",
  "MemoryCurrent",
  "TasksCurrent",
  "Restart",
  "RestartUSec",
].join(",");

const keyValues = (output: string): Record<string, string> =>
  Object.fromEntries(
    lines(output).flatMap((line) => {
      const at = line.indexOf("=");
      return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
    }),
  );

const raw = (output: string): string[] => lines(output);
const cmd = remoteCommand;

/** The catalog (lookup map): check name → command + reader. Variable parts are validated, then quoted. */
export const DIAGNOSTIC_CHECKS = {
  overview: {
    area: "system",
    summary: "OS, kernel, uptime, load and CPU count",
    needs: null,
    build: () =>
      cmd("uname -sr; grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release 2>/dev/null; uptime; nproc"),
    read: raw,
  },
  memory: {
    area: "system",
    summary: "memory and swap use (free -m)",
    needs: null,
    build: () => cmd("free -m"),
    read: raw,
  },
  disk: {
    area: "system",
    summary: "disk space and inodes per filesystem",
    needs: null,
    build: () => cmd("df -hP; echo; df -iP"),
    read: raw,
  },
  top_processes: {
    area: "system",
    summary: "top 20 processes by CPU and memory (command names, never arguments)",
    needs: null,
    build: () => cmd("ps -eo pid=,user=,pcpu=,pmem=,rss=,etime=,comm= 2>/dev/null"),
    read: topProcesses,
  },
  open_files: {
    area: "system",
    summary: "open file handles system-wide and this user's limits",
    needs: null,
    build: () =>
      cmd('echo "file-nr: $(cat /proc/sys/fs/file-nr)"; echo "ulimit -n: $(ulimit -Sn) / $(ulimit -Hn)"'),
    read: raw,
  },
  clock: {
    area: "system",
    summary: "server clock (UTC) and NTP sync, for clock skew",
    needs: null,
    build: () =>
      cmd("date -u +%Y-%m-%dT%H:%M:%SZ; timedatectl show -p NTPSynchronized -p Timezone 2>/dev/null"),
    read: (output) => {
      const [now, ...rest] = lines(output);
      const server = now ? Date.parse(now) : Number.NaN;
      return {
        serverUtc: now ?? null,
        driftSeconds: Number.isFinite(server) ? Math.round((server - Date.now()) / 1000) : null,
        ...keyValues(rest.join("\n")),
      };
    },
  },
  kernel_log: {
    area: "os",
    summary: "last 150 kernel messages (dmesg or journalctl -k)",
    needs: null,
    build: () => cmd("(dmesg -T 2>/dev/null || journalctl -k --no-pager -n 150 2>/dev/null) | tail -n 150"),
    read: raw,
  },
  oom_kills: {
    area: "os",
    summary: "out-of-memory kills from the kernel log",
    needs: null,
    build: () =>
      cmd(
        "(dmesg -T 2>/dev/null || journalctl -k --no-pager 2>/dev/null) | grep -i -E 'out of memory|oom-kill|killed process' | tail -n 50",
      ),
    read: raw,
  },
  failed_units: {
    area: "os",
    summary: "systemd units in a failed state",
    needs: null,
    build: () => cmd("systemctl --failed --no-legend --plain --no-pager 2>&1"),
    read: raw,
  },
  unit_status: {
    area: "os",
    summary: "one systemd unit's state, result, restarts and memory (target: unit, e.g. nginx.service)",
    needs: "unit",
    // `systemctl status` would print the process command line; these properties don't.
    build: (unit) => cmd(`systemctl show ${quote(unit)} --no-pager -p ${UNIT_PROPERTIES} 2>&1`),
    read: keyValues,
  },
  listening_ports: {
    area: "network",
    summary: "listening TCP ports and the process (name) behind each",
    needs: null,
    build: () => cmd("ss -ltnpH 2>/dev/null || netstat -ltnp 2>/dev/null"),
    read: raw,
  },
  connections: {
    area: "network",
    summary: "socket summary (established, time-wait, …)",
    needs: null,
    build: () => cmd("ss -s 2>/dev/null || netstat -s 2>/dev/null | head -n 40"),
    read: raw,
  },
  docker_ps: {
    area: "docker",
    summary: "all containers, including exited ones, with state and status",
    needs: null,
    build: () => cmd("docker ps -a --format '{{json .}}' 2>&1"),
    read: (output) => orDockerProblem(output, parseEach(dockerPsRow, jsonLines(output))),
  },
  docker_inspect: {
    area: "docker",
    summary: "one container's state, exit code, OOM kill, restarts, limits and health (target: container)",
    needs: "container",
    build: (container) => cmd(`docker inspect --type container -- ${quote(container)} 2>&1`),
    read: (output) => {
      try {
        return parseEach(dockerInspect, z.array(z.unknown()).parse(JSON.parse(output)));
      } catch {
        return { problem: lines(output).join(" ") };
      }
    },
  },
  docker_stats: {
    area: "docker",
    summary: "CPU, memory, network and IO per running container (one snapshot)",
    needs: null,
    build: () => cmd("docker stats --no-stream --format '{{json .}}' 2>&1"),
    read: (output) => orDockerProblem(output, parseEach(dockerStatsRow, jsonLines(output))),
  },
  docker_disk: {
    area: "docker",
    summary: "space used and reclaimable by images, containers, volumes and build cache",
    needs: null,
    build: () => cmd("docker system df --format '{{json .}}' 2>&1"),
    read: (output) => orDockerProblem(output, parseEach(dockerDiskRow, jsonLines(output))),
  },
  docker_events: {
    area: "docker",
    summary: "container starts, stops, kills, OOMs and health changes since a time (since: 'now-1h' or ISO)",
    needs: "since",
    build: (since) =>
      cmd(
        `docker events --since ${quote(since)} --until "$(date +%s)" --filter type=container --format '{{json .}}' 2>&1`,
      ),
    read: (output) => orDockerProblem(output, parseEach(dockerEvent, jsonLines(output))),
  },
  compose_ls: {
    area: "docker",
    summary: "Docker Compose projects and their status",
    needs: null,
    build: () => cmd("docker compose ls -a 2>&1"),
    read: raw,
  },
  pm2_list: {
    area: "runtime",
    summary: "PM2 apps: status, restarts, uptime, memory and CPU (no env)",
    needs: null,
    build: () => cmd("pm2 jlist 2>/dev/null"),
    read: (output) => {
      try {
        return parseEach(pm2App, z.array(z.unknown()).parse(JSON.parse(output)));
      } catch {
        return { problem: "PM2 isn't installed for this user, or isn't on its PATH." };
      }
    },
  },
  nginx_test: {
    area: "runtime",
    summary: "nginx configuration test (nginx -t, read-only)",
    needs: null,
    build: () => cmd("nginx -t 2>&1"),
    read: raw,
  },
} as const satisfies Readonly<Record<string, DiagnosticCheck>>;

export type CheckName = keyof typeof DIAGNOSTIC_CHECKS;
export const CHECK_NAMES = Object.keys(DIAGNOSTIC_CHECKS) as [CheckName, ...CheckName[]];

/** What each `needs` accepts (validated before quoting, as a second wall). */
export const NEEDS: Readonly<
  Record<Exclude<Needs, null>, { readonly pattern: RegExp; readonly hint: string }>
> = {
  container: { pattern: LOG_TARGET_REFS.docker.pattern, hint: "a container name, e.g. shop-api" },
  unit: { pattern: LOG_TARGET_REFS.journal.pattern, hint: "a systemd unit, e.g. nginx.service" },
  since: {
    pattern: /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})|\d+[smhd])$/,
    hint: "a start time: 'now-1h' or an ISO time with a zone",
  },
};

/** "now-1h" → "1h" (docker's relative form); ISO times pass through. */
export const dockerSince = (value: string): string => value.replace(/^now-/, "");
