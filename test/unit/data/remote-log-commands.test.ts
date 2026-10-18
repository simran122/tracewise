import { describe, expect, it } from "vitest";
import {
  buildLogCommand,
  DISCOVER_ALL,
  parseDiscovery,
  parseDiscoveryAll,
  quote,
} from "../../../src/server/data/connectors/remote-log-commands.js";
import { logTargetSchema, parseLogTargetId } from "../../../src/shared/schemas/data-source.js";

const since = new Date("2026-10-16T08:30:00Z");
const until = new Date("2026-10-16T09:00:00Z");

describe("RemoteLogCommandBuilder", () => {
  it("builds one fixed command per target type, with the window in UTC", () => {
    expect(buildLogCommand({ type: "docker", ref: "shop-api" }, { since, until, lines: 50 }).command).toBe(
      "docker logs --timestamps --since '2026-10-16T08:30:00.000Z' --until '2026-10-16T09:00:00.000Z' --tail 50 -- 'shop-api' 2>&1",
    );
    expect(buildLogCommand({ type: "journal", ref: "nginx.service" }, { since, lines: 20 }).command).toBe(
      "journalctl --no-pager --utc -o short-iso -u 'nginx.service' --since '2026-10-16 08:30:00 UTC' -n 20 2>&1",
    );
    expect(buildLogCommand({ type: "pm2", ref: "worker" }, { since, lines: 10 })).toEqual({
      command: `tail -n 10 -- "$HOME"/.pm2/logs/'worker-out.log' "$HOME"/.pm2/logs/'worker-error.log' 2>&1`,
      timeWindowApplied: false,
    });
    expect(buildLogCommand({ type: "file", ref: "/var/log/nginx/error.log" }, { lines: 999 }).command).toBe(
      "tail -n 500 -- '/var/log/nginx/error.log' 2>&1",
    );
  });

  it("passes `contains` only as quoted fixed text, so shell syntax is inert", () => {
    for (const attack of ["'; touch /tmp/pwned; '", "$(id)", "`id`", "a' | sh #", "x\\' y"]) {
      const { command } = buildLogCommand(
        { type: "file", ref: "/var/log/app.log" },
        { contains: attack, lines: 5 },
      );
      expect(command).toBe(
        `tail -n 5000 -- '/var/log/app.log' 2>&1 | grep -F -i -e ${quote(attack)} | tail -n 5`,
      );
      // Unquoting the argument gives back exactly the attack text.
      const quoted = command.slice(command.indexOf("-e ") + 3, command.lastIndexOf(" | tail"));
      expect(quoted.replaceAll(`'\\''`, "'").slice(1, -1)).toBe(attack);
    }
  });

  it("refuses newlines and control characters anywhere", () => {
    expect(() =>
      buildLogCommand({ type: "file", ref: "/var/log/a.log" }, { contains: "a\nid", lines: 5 }),
    ).toThrow(/Control characters/);
    expect(() => quote("a\u0000b")).toThrow();
  });

  it("refuses target refs that aren't plain names or paths", () => {
    const bad = [
      { type: "docker", ref: "api; id" },
      { type: "docker", ref: "-v" },
      { type: "pm2", ref: "../../etc/passwd" },
      { type: "journal", ref: "nginx" },
      { type: "journal", ref: "$(id).service" },
      { type: "file", ref: "var/log/a.log" },
      { type: "file", ref: "/var/log/../../etc/shadow" },
      { type: "file", ref: "/var/log/a log" },
      { type: "file", ref: "/etc/shadow" },
      { type: "file", ref: "/root/.ssh/id_ed25519" },
      { type: "file", ref: "/srv/app/.env" },
      { type: "file", ref: "/etc/ssl/private/site.key" },
    ];
    for (const target of bad) expect(logTargetSchema.safeParse(target).success, target.ref).toBe(false);
    expect(() => buildLogCommand({ type: "docker", ref: "api; id" }, { lines: 5 })).toThrow();
  });

  it("reads any log, but a file only when it is one: under /var/log or named *.log", () => {
    for (const ref of ["/var/log/syslog", "/var/log/nginx/error.log", "/srv/shop/logs/api.log"])
      expect(logTargetSchema.safeParse({ type: "file", ref }).success, ref).toBe(true);
    for (const ref of ["/etc/passwd", "/srv/shop/config.yml", "/home/deploy/app/settings.json"])
      expect(logTargetSchema.safeParse({ type: "file", ref }).success, ref).toBe(false);
  });

  it("reads an agent's target name ('type:ref') into a checked target, or nothing", () => {
    expect(parseLogTargetId("docker:shop-api")).toEqual({ type: "docker", ref: "shop-api" });
    expect(parseLogTargetId("file:/var/log/app.log")).toEqual({ type: "file", ref: "/var/log/app.log" });
    for (const id of ["shop-api", "docker:api; id", "file:/etc/shadow", "ftp:x", "journal:nginx"])
      expect(parseLogTargetId(id), id).toBeNull();
  });

  it("finds every kind of log in one command (one SSH session, not four), each section parsed by its kind", () => {
    expect(DISCOVER_ALL).toContain("docker ps");
    expect(DISCOVER_ALL).toContain("systemctl list-units");
    const output = [
      "@@ docker",
      "shop-api",
      "@@ pm2",
      "worker-out.log",
      "worker-error.log",
      "@@ journal",
      "nginx.service loaded active running A high performance web server",
      "@@ file",
      "/var/log/syslog",
      "/var/log/nginx/error.log",
    ].join("\n");
    expect(parseDiscoveryAll(output)).toEqual([
      { type: "docker", ref: "shop-api" },
      { type: "pm2", ref: "worker" },
      { type: "journal", ref: "nginx.service" },
      { type: "file", ref: "/var/log/syslog" },
      { type: "file", ref: "/var/log/nginx/error.log" },
    ]);
  });

  it("parses discovery output into valid targets only", () => {
    expect(parseDiscovery("docker", "shop-api\nshop-web\nbad name\n")).toEqual([
      { type: "docker", ref: "shop-api" },
      { type: "docker", ref: "shop-web" },
    ]);
    expect(
      parseDiscovery(
        "pm2",
        "worker-out.log\nworker-error.log\napi-out.log\napi-out__2026-10-15_00-00-00.log\n",
      ),
    ).toEqual([
      { type: "pm2", ref: "worker" },
      { type: "pm2", ref: "api" },
    ]);
    expect(
      parseDiscovery(
        "journal",
        "nginx.service loaded active running A web server\ncron.service loaded active running x",
      ),
    ).toEqual([
      { type: "journal", ref: "nginx.service" },
      { type: "journal", ref: "cron.service" },
    ]);
    expect(parseDiscovery("file", "/var/log/nginx/error.log\n")).toEqual([
      { type: "file", ref: "/var/log/nginx/error.log" },
    ]);
  });
});
