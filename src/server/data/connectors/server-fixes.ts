import { LOG_TARGET_REFS } from "../../../shared/schemas/data-source.js";
import { type RemoteCommand, quote, remoteCommand } from "./remote-command.js";
import { type CheckName, NEEDS } from "./server-diagnostics.js";

/**
 * Fix actions for servers reached over SSH (PLAN §10d remediation catalog). Agents pick an action by name; the app
 * builds the command, the user approves exactly that command, and the action's check runs before and after so the
 * result shows what changed. Local, dev and staging only: the permission chain and the data tool service refuse
 * them in production.
 */

/** What an action needs besides the server. */
type FixNeeds = "container" | "unit" | "pm2" | "pid" | "days" | null;

export interface FixAction {
  /** One line, shown to agents in the tool description. */
  readonly summary: string;
  readonly needs: FixNeeds;
  /** E.g. "Restart container shop-api". */
  label(value: string): string;
  build(value: string): RemoteCommand;
  readonly undo: string;
  /** The diagnostic run before and after (it gets the same value when it needs one). */
  readonly check: CheckName;
}

const cmd = remoteCommand;
/** systemd and journald changes need root: run directly as root, otherwise through passwordless sudo only. */
const asRoot = (command: string): RemoteCommand =>
  cmd(`if [ "$(id -u)" -eq 0 ]; then ${command}; else sudo -n ${command}; fi 2>&1`);

/** The catalog (lookup map): action name → command, label, undo and check. */
export const FIX_ACTIONS = {
  restart_container: {
    summary: "restart a Docker container",
    needs: "container",
    label: (v) => `Restart container ${v}`,
    build: (v) => cmd(`docker restart -- ${quote(v)} 2>&1`),
    undo: "not needed; the container keeps its configuration",
    check: "docker_inspect",
  },
  start_container: {
    summary: "start a stopped Docker container",
    needs: "container",
    label: (v) => `Start container ${v}`,
    build: (v) => cmd(`docker start -- ${quote(v)} 2>&1`),
    undo: `docker stop the container`,
    check: "docker_inspect",
  },
  truncate_container_log: {
    summary: "empty an oversized container log file (the lines are lost)",
    needs: "container",
    label: (v) => `Empty the log file of container ${v}`,
    build: (v) => asRoot(`truncate -s 0 -- "$(docker inspect --format '{{.LogPath}}' -- ${quote(v)})"`),
    undo: "none; the emptied log lines can't be restored",
    check: "disk",
  },
  prune_docker: {
    summary: "remove stopped containers, dangling images and build cache",
    needs: null,
    label: () => "Remove stopped containers, dangling images and build cache",
    build: () =>
      cmd("docker container prune -f 2>&1; docker image prune -f 2>&1; docker builder prune -f 2>&1"),
    undo: "none; removed images are pulled or built again when needed",
    check: "docker_disk",
  },
  restart_unit: {
    summary: "restart a systemd service",
    needs: "unit",
    label: (v) => `Restart service ${v}`,
    build: (v) => asRoot(`systemctl restart -- ${quote(v)}`),
    undo: "not needed; the service keeps its configuration",
    check: "unit_status",
  },
  reload_unit: {
    summary: "reload a systemd service's configuration without stopping it",
    needs: "unit",
    label: (v) => `Reload service ${v}`,
    build: (v) => asRoot(`systemctl reload -- ${quote(v)}`),
    undo: "not needed; a reload keeps the service running",
    check: "unit_status",
  },
  restart_pm2: {
    summary: "restart a PM2 app",
    needs: "pm2",
    label: (v) => `Restart PM2 app ${v}`,
    build: (v) => cmd(`pm2 restart ${quote(v)} 2>&1`),
    undo: "not needed; the app keeps its configuration",
    check: "pm2_list",
  },
  reload_pm2: {
    summary: "zero-downtime reload of a PM2 app (cluster mode)",
    needs: "pm2",
    label: (v) => `Reload PM2 app ${v}`,
    build: (v) => cmd(`pm2 reload ${quote(v)} 2>&1`),
    undo: "not needed; the app keeps its configuration",
    check: "pm2_list",
  },
  stop_process: {
    summary: "ask a runaway process to stop (SIGTERM)",
    needs: "pid",
    label: (v) => `Stop process ${v} (SIGTERM)`,
    build: (v) => cmd(`kill -TERM ${v} 2>&1`),
    undo: "start it again the way it normally starts",
    check: "top_processes",
  },
  kill_process: {
    summary: "force-kill a process that ignored stop_process (SIGKILL)",
    needs: "pid",
    label: (v) => `Kill process ${v} (SIGKILL)`,
    build: (v) => cmd(`kill -KILL ${v} 2>&1`),
    undo: "start it again the way it normally starts",
    check: "top_processes",
  },
  vacuum_journal: {
    summary: "free disk by deleting systemd journal entries older than `days`",
    needs: "days",
    label: (v) => `Delete journal entries older than ${v} days`,
    build: (v) => asRoot(`journalctl --vacuum-time=${v}d`),
    undo: "none; deleted journal entries can't be restored",
    check: "disk",
  },
} as const satisfies Readonly<Record<string, FixAction>>;

export type FixName = keyof typeof FIX_ACTIONS;
export const FIX_NAMES = Object.keys(FIX_ACTIONS) as [FixName, ...FixName[]];

/** Where each need comes from in the tool's input, and what it accepts (validated before use, as a second wall). */
export const FIX_NEEDS: Readonly<
  Record<
    Exclude<FixNeeds, null>,
    { readonly from: "target" | "pid" | "days"; readonly pattern: RegExp; readonly hint: string }
  >
> = {
  container: { from: "target", ...NEEDS.container },
  unit: { from: "target", ...NEEDS.unit },
  pm2: { from: "target", pattern: LOG_TARGET_REFS.pm2.pattern, hint: "a PM2 app name, e.g. worker" },
  // Never PID 1 (init) or 0 (the whole process group).
  pid: { from: "pid", pattern: /^(?:[2-9]|[1-9]\d{1,6})$/, hint: "a process id from top_processes" },
  days: { from: "days", pattern: /^[1-9]\d?$/, hint: "how many days of journal to keep (1–90)" },
};

/** The action and its validated value from the tool's arguments; throws a plain message when they don't fit. */
export const resolveFix = (args: Record<string, unknown>): { readonly fix: FixAction; readonly value: string } => {
  const name = args["action"] as FixName;
  const fix: FixAction = FIX_ACTIONS[name];
  if (fix.needs === null) return { fix, value: "" };
  const need = FIX_NEEDS[fix.needs];
  const given = args[need.from];
  const value = typeof given === "string" || typeof given === "number" ? String(given) : "";
  if (!need.pattern.test(value)) throw new Error(`${name} needs ${need.hint}.`);
  return { fix, value };
};
