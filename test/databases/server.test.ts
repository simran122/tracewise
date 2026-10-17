import ssh2 from "ssh2";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionTester } from "../../src/server/data/connection-tester.js";
import { testerFor } from "../../src/server/data/connectors/connector.js";
import { serverConnector } from "../../src/server/data/connectors/server.js";
import { dataToolName } from "../../src/server/data/data-tools.js";
import type { EnvironmentKind } from "../../src/shared/constants.js";
import { harness } from "./harness.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { Database } from "../../src/server/persistence/database.js";
import { SshKeyService } from "../../src/server/ssh/ssh-keys.js";
import { FixedClock } from "../support/fakes.js";

const { utils } = ssh2;

const USER = "tracewise";
const PASSWORD = "Ssh-Secret-PW-2468";
const KEYS = utils.generateKeyPairSync("ed25519");
let container: StartedTestContainer;
let port: number;
let fingerprint: string;

const sh = async (script: string): Promise<string> =>
  (await container.exec(["sh", "-c", script])).output.trim();

beforeAll(async () => {
  container = await new GenericContainer("linuxserver/openssh-server:10.3_p1-r1-ls239")
    .withEnvironment({
      PUID: "1000",
      PGID: "1000",
      TZ: "Asia/Kolkata",
      USER_NAME: USER,
      PASSWORD_ACCESS: "true",
      USER_PASSWORD: PASSWORD,
      PUBLIC_KEY: KEYS.public,
    })
    .withExposedPorts(2222)
    .withWaitStrategy(Wait.forLogMessage(/\[ls\.io-init\] done\./))
    .start();
  port = container.getMappedPort(2222);
  await sh(`
    mkdir -p /var/log/nginx /config/.pm2/logs
    printf '%s\\n' '2026/10/16 14:00:01 [error] upstream timed out' '2026/10/16 14:00:02 [error] order buyer@example.com failed' 'leaked ${PASSWORD} in a log' > /var/log/nginx/error.log
    printf '%s\\n' 'worker started' 'job 7 done' > /config/.pm2/logs/worker-out.log
    printf '%s\\n' 'job 8 crashed: ECONNREFUSED' > /config/.pm2/logs/worker-error.log
    chown -R ${USER} /config/.pm2
  `);
  fingerprint =
    (await sh("ssh-keygen -lf /config/ssh_host_keys/ssh_host_ed25519_key.pub")).split(" ")[1] ?? "";
}, 180_000);

afterAll(async () => {
  await container.stop();
});

const server = (environment: EnvironmentKind, secrets: Record<string, string>) => ({
  environment,
  body: {
    name: "Box",
    kind: "server" as const,
    settings: {
      host: container.getHost(),
      port,
      username: USER,
      sshKeyId: null,
      maskPii: false,
      piiFields: [],
    },
  },
  secrets,
});

describe("server logs over SSH (real OpenSSH)", () => {
  it("asks you to trust an unknown host key, blocks a changed one, then discovers log targets", async () => {
    const h = await harness(serverConnector, [server("staging", { password: PASSWORD })]);
    const tester = new ConnectionTester([testerFor(serverConnector)], h.service);

    const first = await tester.test("shop", "staging", "box");
    expect(first).toMatchObject({ ok: false, hostKey: { fingerprint, changed: false } });
    expect(fingerprint).toMatch(/^SHA256:/); // the same string `ssh-keygen -l` shows on the server

    h.service.pinHostKey("shop", "staging", "box", "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const changed = await tester.test("shop", "staging", "box");
    expect(changed).toMatchObject({ ok: false, hostKey: { fingerprint, changed: true } });
    expect(changed.summary).toMatch(/host key changed/);

    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    const ok = await tester.test("shop", "staging", "box");
    expect(ok.ok).toBe(true);
    expect(ok.summary).toMatch(new RegExp(`^Linux .* · ${USER}@.* · UTC\\+05:30 · \\d+ log targets found$`));
    expect(ok.warnings).toEqual([]);
    expect(ok.discovered).toEqual(
      expect.arrayContaining([
        { type: "file", ref: "/var/log/nginx/error.log" },
        { type: "pm2", ref: "worker" },
      ]),
    );
  });

  it("reads only chosen targets, with fixed text search that can't run commands, redacted and masked", async () => {
    const h = await harness(serverConnector, [
      server("production", { privateKey: KEYS.private, password: PASSWORD }),
    ]);
    h.service.pinHostKey("shop", "production", "box", fingerprint);

    const before = await h.call("production", "server_logs", {
      source: "box",
      target: "file:/var/log/nginx/error.log",
    });
    expect(before).toMatchObject({ isError: true });
    expect(before.text).toMatch(/only targets the user chose/);
    await h.connections.closeAll();

    h.service.setLogTargets("shop", "production", "box", [
      { type: "file", ref: "/var/log/nginx/error.log" },
      { type: "pm2", ref: "worker" },
    ]);
    const targets = JSON.parse(
      (await h.call("production", "server_log_targets", { source: "box" }, "run-2")).text,
    ) as { utcOffset: string; targets: { target: string }[] };
    expect(targets.utcOffset).toBe("+05:30");
    expect(targets.targets.map((t) => t.target)).toEqual(["file:/var/log/nginx/error.log", "pm2:worker"]);

    const all = await h.call(
      "production",
      "server_logs",
      { source: "box", target: "file:/var/log/nginx/error.log" },
      "run-2",
    );
    const lines = (JSON.parse(all.text) as { lines: string[] }).lines;
    // Production masks PII even though the source turns it off; a secret in a log line is redacted.
    expect(lines).toEqual([
      "2026/10/16 14:00:01 [error] upstream timed out",
      "2026/10/16 14:00:02 [error] order [pii] failed",
      "leaked [redacted] in a log",
    ]);
    expect(all.text).not.toContain(PASSWORD);

    const found = await h.call(
      "production",
      "server_logs",
      { source: "box", target: "file:/var/log/nginx/error.log", contains: "TIMED OUT" },
      "run-2",
    );
    expect((JSON.parse(found.text) as { lines: string[] }).lines).toEqual([
      "2026/10/16 14:00:01 [error] upstream timed out",
    ]);

    for (const contains of ["'; touch /tmp/pwned; '", "$(touch /tmp/pwned)", "`touch /tmp/pwned`"]) {
      const attempt = await h.call(
        "production",
        "server_logs",
        { source: "box", target: "file:/var/log/nginx/error.log", contains },
        "run-2",
      );
      expect((JSON.parse(attempt.text) as { lines: string[] }).lines).toEqual([]);
    }
    expect(await sh("test -e /tmp/pwned && echo pwned || echo clean")).toBe("clean");

    const pm2 = await h.call("production", "server_logs", { source: "box", target: "pm2:worker" }, "run-2");
    expect(pm2.text).toContain("job 7 done");
    expect(pm2.text).toContain("job 8 crashed: ECONNREFUSED");
    await h.connections.closeAll();
  });

  it("runs read-only machine checks by name, with no shell and no way to inject one", async () => {
    const h = await harness(serverConnector, [server("staging", { password: PASSWORD })]);
    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    const run = async (args: Record<string, unknown>) =>
      h.call("staging", "server_diagnose", { source: "box", ...args });
    const parsed = async (args: Record<string, unknown>) =>
      (JSON.parse((await run(args)).text) as { result: unknown }).result;

    expect(String(await parsed({ check: "overview" }))).toMatch(/Linux/);
    expect(String(await parsed({ check: "disk" }))).toMatch(/Filesystem/);
    const clock = (await parsed({ check: "clock" })) as { driftSeconds: number | null };
    expect(typeof clock.driftSeconds).toBe("number");
    const processes = (await parsed({ check: "top_processes" })) as { pid: number; command: string }[];
    expect(processes.length).toBeGreaterThan(0);
    expect(processes.every((p) => Number.isInteger(p.pid))).toBe(true);
    expect(processes.map((p) => p.command)).toContain("s6-svscan"); // names only, never arguments
    // This test server has no Docker: the check says so instead of returning nothing.
    const docker = (await parsed({ check: "docker_ps" })) as { problem?: string };
    expect(docker.problem).toMatch(/docker: command not found/);

    expect(await run({ check: "unit_status" })).toMatchObject({ isError: true });
    expect((await run({ check: "docker_inspect", target: "x; touch /tmp/pwned" })).text).toMatch(
      /needs a container name/,
    );
    expect(await sh("test -e /tmp/pwned && echo pwned || echo clean")).toBe("clean");
    await h.connections.closeAll();
  });

  it("runs an approved fix action once, with the check before and after and the real exit code", async () => {
    const h = await harness(serverConnector, [server("staging", { password: PASSWORD })]);
    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    await sh(`su ${USER} -s /bin/sh -c 'nohup sleep 4321 >/dev/null 2>&1 &'`);
    const pid = Number(await sh("pgrep -f 'sleep 4321'"));
    const stop = { source: "box", action: "stop_process", pid };
    const approve = (args: Record<string, unknown>) => {
      h.fixApprovals.grant("run-1", dataToolName("server_fix"), args, { approvalId: "a1", via: "dashboard" });
    };

    expect((await h.call("staging", "server_fix", stop)).text).toMatch(/wasn't approved/);
    expect(await sh(`kill -0 ${String(pid)} && echo alive`)).toBe("alive");

    approve(stop);
    const result = await h.call("staging", "server_fix", stop);
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ action: "stop_process", ok: true, exitCode: 0, check: "top_processes" });
    expect(await sh(`kill -0 ${String(pid)} 2>/dev/null && echo alive || echo gone`)).toBe("gone");
    expect(h.audit).toEqual([expect.objectContaining({ command: "fix:server_fix", outcome: "ok" })]);

    // A failing action says so with its exit code (this server has no Docker).
    const restart = { source: "box", action: "restart_container", target: "shop-api" };
    approve(restart);
    const failed = JSON.parse((await h.call("staging", "server_fix", restart)).text) as Record<string, unknown>;
    expect(failed).toMatchObject({ ok: false, exitCode: 127 });
    expect(String(failed["output"])).toMatch(/docker: command not found/);

    // Production never runs one, approved or not.
    const prod = await harness(serverConnector, [server("production", { password: PASSWORD })]);
    prod.fixApprovals.grant("run-1", dataToolName("server_fix"), stop, { approvalId: "a2", via: "dashboard" });
    expect((await prod.call("production", "server_fix", stop)).text).toMatch(/^Production is read-only/);
    await h.connections.closeAll();
  });

  it("signs in with a private key alone", async () => {
    const h = await harness(serverConnector, [server("staging", { privateKey: KEYS.private })]);
    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    const result = await new ConnectionTester([testerFor(serverConnector)], h.service).test(
      "shop",
      "staging",
      "box",
    );
    expect(result.ok).toBe(true);
  });

  it("signs in with a saved SSH key (Settings → SSH keys), with nothing stored for the server itself", async () => {
    const keys = new SshKeyService(
      new Database(":memory:"),
      new MemorySecretStore(),
      new FixedClock(),
      "/nonexistent",
    );
    const saved = await keys.save({ name: "Work key", privateKey: KEYS.private });
    const box = server("staging", {});
    const h = await harness(
      serverConnector,
      [{ ...box, body: { ...box.body, settings: { ...box.body.settings, sshKeyId: saved.id } } }],
      keys,
    );
    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    const result = await new ConnectionTester([testerFor(serverConnector)], h.service).test(
      "shop",
      "staging",
      "box",
    );
    expect(result).toMatchObject({ ok: true });
  });

  it("reports a wrong password without echoing it", async () => {
    const h = await harness(serverConnector, [server("staging", { password: "Wrong-Ssh-PW-1357" })]);
    h.service.pinHostKey("shop", "staging", "box", fingerprint);
    const result = await new ConnectionTester([testerFor(serverConnector)], h.service).test(
      "shop",
      "staging",
      "box",
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/authentication/i);
    expect(result.summary).not.toContain("Wrong-Ssh-PW-1357");
  });
});
