import { NO_DENIAL_REPORTS } from "../../support/fakes.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { connectorTools } from "../../../src/server/data/connectors/connector.js";
import { kubernetesConnector } from "../../../src/server/data/connectors/kubernetes.js";
import { serverConnector } from "../../../src/server/data/connectors/server.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { type DataTool, DataToolService, dataToolName } from "../../../src/server/data/data-tools.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { RunConnections } from "../../../src/server/data/run-connections.js";
import type { RunEvent } from "../../../src/server/domain/run/run-events.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import type { AuditEntry } from "../../../src/server/persistence/stores.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { PermissionGate } from "../../../src/server/permissions/permission-gate.js";
import {
  FixedClock,
  NO_API_ADDRESSES,
  NO_SSH_KEYS,
  SequentialIds,
  silentLogger,
} from "../../support/fakes.js";
import { MemoryApprovalStore } from "../../support/memory-approval-store.js";
import { permissionRequest } from "../../support/permissions.js";

/** A fix action that only records that it ran (no machine needed). */
const ran: unknown[] = [];
const restartTool: DataTool = {
  name: "restart",
  description: "test",
  input: z.strictObject({ target: z.string().regex(/^[a-z-]+$/) }),
  preview: (args) => ({
    action: `Restart ${(args as { target: string }).target}`,
    command: `docker restart -- '${(args as { target: string }).target}'`,
    undo: "not needed",
  }),
  run: (args) => {
    ran.push(args);
    return Promise.resolve("restarted");
  },
};
const RESTART = dataToolName("restart");

const setup = () => {
  const clock = new FixedClock();
  const sources = new DataSourceService(
    new DataSourceStore(new Database(":memory:")),
    new MemorySecretStore(),
    { get: () => ({ environment: () => ({}) }) },
    clock,
    NO_SSH_KEYS,
    NO_API_ADDRESSES,
  );
  const connections = new RunConnections(clock);
  const approvals = new FixApprovals(clock);
  const audit: AuditEntry[] = [];
  const tools = new DataToolService(
    [
      restartTool,
      ...connectorTools(serverConnector, connections),
      ...connectorTools(kubernetesConnector, connections),
    ],
    sources,
    approvals,
    { record: (entry) => audit.push(entry) },
  );
  const store = new MemoryApprovalStore();
  const broker = new ApprovalBroker(
    store,
    new EventBus<RunEvent>(silentLogger()),
    new SequentialIds(),
    clock,
    60_000,
  );
  const gate = new PermissionGate(broker, { catalog: tools, approvals }, NO_DENIAL_REPORTS);
  /** Asks the gate, then decides the approval it opened like the user would. */
  const decide = async (request: ReturnType<typeof permissionRequest>, approve: boolean) => {
    const decision = gate.decide(request);
    // The chain settles in microtasks; one macrotask later the approval is open.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pending = store.list({ status: "pending" })[0];
    if (pending) broker.decide(pending.id, approve, "dashboard", approve ? null : "not now");
    return { decision: await decision, asked: pending ?? null };
  };
  return { clock, tools, approvals, audit, gate, decide };
};

const scope = { runId: "run-1", projectId: "shop", environment: "staging" } as const;

describe("fix action catalog", () => {
  const { tools } = setup();
  const server = dataToolName("server_fix");
  const k8s = dataToolName("k8s_fix");

  it("previews the exact command with every agent value quoted, and how to undo it", () => {
    expect(
      tools.preview(server, { source: "web-1", action: "restart_container", target: "shop-api" }),
    ).toEqual({
      action: "Restart container shop-api on web-1",
      command: "docker restart -- 'shop-api' 2>&1",
      undo: "not needed; the container keeps its configuration",
    });
    expect(
      tools.preview(server, { source: "web-1", action: "restart_unit", target: "nginx.service" }).command,
    ).toBe(
      `if [ "$(id -u)" -eq 0 ]; then systemctl restart -- 'nginx.service'; else sudo -n systemctl restart -- 'nginx.service'; fi 2>&1`,
    );
    expect(tools.preview(server, { source: "web-1", action: "vacuum_journal", days: 7 }).command).toContain(
      "journalctl --vacuum-time=7d",
    );
    expect(tools.preview(k8s, { source: "cluster", action: "scale", name: "shop-api", replicas: 3 })).toEqual(
      {
        action: "Scale deployment shop-api on cluster",
        command: "kubectl scale deployment/shop-api --replicas=3 -n <source namespace>",
        undo: "scale back to the replica count shown in the result",
      },
    );
  });

  it("refuses values that aren't a plain name, PID 1, and missing values", () => {
    const attempt = (args: Record<string, unknown>) => () =>
      tools.preview(server, { source: "web-1", ...args });
    for (const target of ["api; reboot", "$(id)", "-rf", "a b", "nginx"]) {
      expect(attempt({ action: "restart_unit", target }), target).toThrow(/needs a systemd unit/);
    }
    expect(attempt({ action: "restart_container", target: "api;id" })).toThrow(/needs a container/);
    expect(attempt({ action: "kill_process", pid: 1 })).toThrow(/needs a process id/);
    expect(attempt({ action: "restart_container" })).toThrow(/needs a container/);
    expect(() => tools.preview(k8s, { source: "c", action: "scale", name: "api" })).toThrow(/needs replicas/);
    expect(() => tools.preview(k8s, { source: "c", action: "delete_pod", name: "Bad_Name" })).toThrow(
      /Invalid arguments/,
    );
  });

  it("is never pre-approved: fix tools are left out of the read-only names", () => {
    expect(tools.readOnlyNames()).toEqual(expect.arrayContaining(["server_diagnose", "k8s_pods"]));
    expect(tools.readOnlyNames()).not.toEqual(expect.arrayContaining(["server_fix"]));
    expect(tools.readOnlyNames()).not.toEqual(expect.arrayContaining(["k8s_fix"]));
    expect(tools.isFixAction(server)).toBe(true);
    expect(tools.isFixAction(dataToolName("server_diagnose"))).toBe(false);
  });
});

describe("fix actions: approval walls", () => {
  it("asks with the exact command, then runs exactly that call once and audits it", async () => {
    const { decide, tools, audit } = setup();
    ran.length = 0;
    const request = permissionRequest(RESTART, { target: "shop-api" }, { environment: { kind: "staging" } });

    const { decision, asked } = await decide(request, true);
    expect(asked?.reason).toBe("Restart shop-api: docker restart -- 'shop-api'. Undo: not needed");
    expect(decision.behavior).toBe("allow");

    expect(await tools.call("restart", { target: "shop-api" }, scope)).toEqual({
      text: "restarted",
      isError: false,
    });
    expect(ran).toEqual([{ target: "shop-api" }]);
    expect(audit).toEqual([
      expect.objectContaining({
        actor: "dashboard",
        command: "fix:restart",
        outcome: "ok",
        payload: expect.objectContaining({ approvalId: asked?.id, runId: "run-1" }) as unknown,
      }),
    ]);

    // The approval was for one call: a second one, or other arguments, need their own.
    const again = await tools.call("restart", { target: "shop-api" }, scope);
    expect(again).toMatchObject({ isError: true, text: expect.stringMatching(/wasn't approved/) as unknown });
    expect(ran).toHaveLength(1);
  });

  it("runs nothing without an approval, after a denial, or for different arguments", async () => {
    const { decide, tools } = setup();
    ran.length = 0;
    expect((await tools.call("restart", { target: "shop-api" }, scope)).isError).toBe(true);

    const denied = await decide(permissionRequest(RESTART, { target: "shop-api" }), false);
    expect(denied.decision.behavior).toBe("deny");
    expect((await tools.call("restart", { target: "shop-api" }, scope)).isError).toBe(true);

    await decide(permissionRequest(RESTART, { target: "shop-api" }), true);
    expect((await tools.call("restart", { target: "shop-web" }, scope)).isError).toBe(true);
    expect((await tools.call("restart", { target: "shop-api" }, { ...scope, runId: "run-2" })).isError).toBe(
      true,
    );
    expect(ran).toEqual([]);
  });

  it("drops an approval that wasn't used within ten minutes", async () => {
    const { decide, tools, clock } = setup();
    ran.length = 0;
    await decide(permissionRequest(RESTART, { target: "shop-api" }), true);
    clock.advance(11 * 60_000);
    expect((await tools.call("restart", { target: "shop-api" }, scope)).isError).toBe(true);
    expect(ran).toEqual([]);
  });

  it("never runs in production, in any mode, and refuses production even when granted", async () => {
    const { gate, tools, approvals } = setup();
    ran.length = 0;
    const production = await gate.verdict(
      permissionRequest(
        RESTART,
        { target: "shop-api" },
        { environment: { kind: "production" } },
      ),
    );
    expect(production).toEqual({
      kind: "deny",
      message: "Blocked: Production is read-only: put this fix in the RCA for the user to apply.",
    });
    // Auto mode doesn't unlock production either: the chain denies before any question is asked.
    const auto = await gate.verdict(
      permissionRequest(
        RESTART,
        { target: "shop-api" },
        { mode: "auto", environment: { kind: "production" } },
      ),
    );
    expect(auto.kind).toBe("deny");

    approvals.grant("run-1", RESTART, { target: "shop-api" }, { approvalId: "a1", via: "dashboard" });
    const result = await tools.call(
      "restart",
      { target: "shop-api" },
      { ...scope, environment: "production" },
    );
    expect(result).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^Production is read-only/) as unknown,
    });
    expect(ran).toEqual([]);
  });

  it("runs a fix action in Auto mode without asking, recorded as approved by auto", async () => {
    const { gate, tools, audit } = setup();
    ran.length = 0;
    const request = permissionRequest(
      RESTART,
      { target: "shop-api" },
      { mode: "auto", environment: { kind: "staging" } },
    );
    expect((await gate.decide(request)).behavior).toBe("allow");
    expect((await tools.call("restart", { target: "shop-api" }, scope)).isError).toBe(false);
    expect(ran).toEqual([{ target: "shop-api" }]);
    expect(audit[0]).toMatchObject({ actor: "auto", command: "fix:restart", outcome: "ok" });
  });

  it("denies a fix action whose arguments make no valid action, without asking", async () => {
    const { gate } = setup();
    const verdict = await gate.verdict(
      permissionRequest(dataToolName("server_fix"), {
        source: "web-1",
        action: "restart_unit",
        target: "x; reboot",
      }),
    );
    expect(verdict).toEqual({
      kind: "deny",
      message: "restart_unit needs a systemd unit, e.g. nginx.service.",
    });
  });
});
