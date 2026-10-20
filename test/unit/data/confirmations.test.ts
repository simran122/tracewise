import { NO_DENIAL_REPORTS } from "../../support/fakes.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { type DataTool, DataToolService, dataToolName } from "../../../src/server/data/data-tools.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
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

/** A confirmation: changes only Tracewise's own settings, after you confirm (here it only records the call). */
const saved: unknown[] = [];
const setAddress: DataTool = {
  name: "set_address",
  description: "test",
  input: z.strictObject({ address: z.url() }),
  confirm: (args) => `Send the key to ${(args as { address: string }).address}?`,
  run: (args) => {
    saved.push(args);
    return Promise.resolve("saved");
  },
};
const SET = dataToolName("set_address");
const ARGS = { address: "https://api.acme.example/v2" };

const setup = () => {
  const clock = new FixedClock();
  const approvals = new FixApprovals(clock);
  const audit: AuditEntry[] = [];
  const tools = new DataToolService(
    [setAddress],
    new DataSourceService(
      new DataSourceStore(new Database(":memory:")),
      new MemorySecretStore(),
      { get: () => ({ environment: () => ({}) }) },
      clock,
      NO_SSH_KEYS,
      NO_API_ADDRESSES,
    ),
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
  const decide = async (request: ReturnType<typeof permissionRequest>, approve: boolean) => {
    const decision = gate.decide(request);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pending = store.list({ status: "pending" })[0];
    if (pending) broker.decide(pending.id, approve, "dashboard", approve ? null : "wrong host");
    return { decision: await decision, asked: pending ?? null };
  };
  return { tools, audit, decide };
};

const production = { runId: "run-1", projectId: "shop", environment: "production" } as const;

describe("confirmations: settings an agent proposes and you confirm", () => {
  it("asks you even in Auto mode and in production, then runs that call once and audits it", async () => {
    const { decide, tools, audit } = setup();
    saved.length = 0;
    const request = permissionRequest(SET, ARGS, { mode: "auto", environment: { kind: "production" } });

    const { decision, asked } = await decide(request, true);
    expect(asked?.reason).toBe("Send the key to https://api.acme.example/v2?");
    expect(decision.behavior).toBe("allow");

    expect(await tools.call("set_address", ARGS, production)).toEqual({ text: "saved", isError: false });
    expect(audit[0]).toMatchObject({ actor: "dashboard", command: "confirm:set_address", outcome: "ok" });
    expect((await tools.call("set_address", ARGS, production)).isError).toBe(true);
    expect(saved).toHaveLength(1);
  });

  it("does nothing when you say no, or without asking you", async () => {
    const { decide, tools } = setup();
    saved.length = 0;
    const { decision } = await decide(
      permissionRequest(SET, ARGS, { environment: { kind: "production" } }),
      false,
    );
    expect(decision.behavior).toBe("deny");
    const result = await tools.call("set_address", ARGS, production);
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/confirm/) as unknown });
    expect(saved).toEqual([]);
  });

  it("is never pre-approved", () => {
    expect(setup().tools.readOnlyNames()).not.toContain("set_address");
  });
});
