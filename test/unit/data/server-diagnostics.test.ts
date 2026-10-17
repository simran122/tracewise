import { describe, expect, it } from "vitest";
import {
  DIAGNOSTIC_CHECKS,
  NEEDS,
  dockerSince,
} from "../../../src/server/data/connectors/server-diagnostics.js";

describe("server diagnostics catalog", () => {
  it("quotes the one variable part and refuses anything that isn't a plain name or time", () => {
    expect(DIAGNOSTIC_CHECKS.unit_status.build("nginx.service")).toContain("systemctl show 'nginx.service'");
    expect(DIAGNOSTIC_CHECKS.docker_inspect.build("shop-api")).toBe(
      "docker inspect --type container -- 'shop-api' 2>&1",
    );
    for (const attack of ["api; id", "$(id)", "`id`", "-v", "a b", "../x"]) {
      expect(NEEDS.container.pattern.test(attack), attack).toBe(false);
    }
    for (const attack of ["nginx", "x.service; id", "$(id).service"]) {
      expect(NEEDS.unit.pattern.test(attack), attack).toBe(false);
    }
    expect(NEEDS.since.pattern.test(dockerSince("now-1h"))).toBe(true);
    expect(NEEDS.since.pattern.test("2026-10-17T09:00:00+05:30")).toBe(true);
    expect(NEEDS.since.pattern.test("1h; reboot")).toBe(false);
  });

  it("drops container env values and keeps only names", () => {
    const inspect = JSON.stringify([
      {
        Name: "/shop-api",
        RestartCount: 14,
        State: { Status: "restarting", Running: false, OOMKilled: true, ExitCode: 137, Error: "" },
        Config: {
          Image: "shop-api:1.4",
          Env: ["DATABASE_URL=postgres://app:SECRET@db/shop", "NODE_ENV=production"],
        },
        HostConfig: { RestartPolicy: { Name: "always" }, Memory: 268435456, NanoCpus: 500000000 },
      },
    ]);
    const [container] = DIAGNOSTIC_CHECKS.docker_inspect.read(inspect) as Record<string, unknown>[];
    expect(container).toMatchObject({
      name: "shop-api",
      oomKilled: true,
      exitCode: 137,
      error: null,
      restartCount: 14,
      memoryLimitBytes: 268435456,
      cpuLimit: 0.5,
      envNames: ["DATABASE_URL", "NODE_ENV"],
    });
    expect(JSON.stringify(container)).not.toContain("SECRET");
  });

  it("keeps PM2 status but never an app's env, and only identifying Docker event attributes", () => {
    const pm2 = JSON.stringify([
      {
        name: "worker",
        pm_id: 0,
        monit: { memory: 104857600, cpu: 3 },
        pm2_env: { status: "errored", restart_time: 22, env: { API_TOKEN: "SECRET" }, JWT_SECRET: "SECRET" },
      },
    ]);
    expect(DIAGNOSTIC_CHECKS.pm2_list.read(pm2)).toEqual([
      expect.objectContaining({ name: "worker", status: "errored", restarts: 22, memoryBytes: 104857600 }),
    ]);
    expect(JSON.stringify(DIAGNOSTIC_CHECKS.pm2_list.read(pm2))).not.toContain("SECRET");

    const event = JSON.stringify({
      Type: "container",
      Action: "oom",
      time: 1760700000,
      Actor: { Attributes: { name: "shop-api", image: "shop-api:1.4", "com.example.token": "SECRET" } },
    });
    expect(DIAGNOSTIC_CHECKS.docker_events.read(event)).toEqual([
      {
        at: "2025-10-17T11:20:00.000Z",
        type: "container",
        action: "oom",
        name: "shop-api",
        image: "shop-api:1.4",
        exitCode: null,
      },
    ]);
  });

  it("sorts processes by CPU without their arguments, and says plainly when Docker isn't there", () => {
    const ps = [
      "  101 app   2.0  1.0  2048 01:00 node",
      "  202 root 75.5 30.2 90000 10:00 java",
      "  303 app   0.1  0.2   512 00:05 sh",
    ].join("\n");
    expect((DIAGNOSTIC_CHECKS.top_processes.read(ps) as { command: string }[]).map((p) => p.command)).toEqual(
      ["java", "node", "sh"],
    );
    expect(DIAGNOSTIC_CHECKS.docker_ps.read("sh: docker: not found")).toEqual({
      problem: "sh: docker: not found",
    });
    expect(DIAGNOSTIC_CHECKS.docker_ps.read("")).toEqual([]);
  });
});
