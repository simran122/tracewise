import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { connectorTools } from "../../src/server/data/connectors/connector.js";
import type { Connector } from "../../src/server/data/connectors/connector.js";
import {
  type ApiAddressLookup,
  DataSourceService,
  type SshKeyLookup,
} from "../../src/server/data/data-source-service.js";
import { type DataToolResult, DataToolService } from "../../src/server/data/data-tools.js";
import { FixApprovals } from "../../src/server/data/fix-actions.js";
import type { AuditEntry } from "../../src/server/persistence/stores.js";
import { RunConnections } from "../../src/server/data/run-connections.js";
import { DataSourceStore } from "../../src/server/persistence/data-source-store.js";
import { Database } from "../../src/server/persistence/database.js";
import type { EnvironmentKind } from "../../src/shared/constants.js";
import type {
  DataSourceKind,
  DataSourceScope,
  SaveDataSourceRequest,
} from "../../src/shared/schemas/data-source.js";
import { FixedClock, NO_API_ADDRESSES, NO_SSH_KEYS } from "../support/fakes.js";

export interface Harness {
  readonly service: DataSourceService;
  readonly connections: RunConnections;
  readonly tools: DataToolService;
  /** Fix actions run only against an approval granted here (the permission gate does it in the app). */
  readonly fixApprovals: FixApprovals;
  readonly audit: AuditEntry[];
  readonly call: (
    environment: EnvironmentKind,
    name: string,
    args: Record<string, unknown>,
    runId?: string,
  ) => Promise<DataToolResult>;
}

/** The real data path (service → tools → connector → database) without HTTP or agents. */
export const harness = async <K extends DataSourceKind, H>(
  connector: Connector<K, H>,
  sources: readonly {
    readonly environment: DataSourceScope;
    readonly body: SaveDataSourceRequest;
    readonly secrets: Record<string, string>;
  }[],
  /** Saved SSH keys (Settings → SSH keys) server sources may pick. */
  sshKeys: SshKeyLookup = NO_SSH_KEYS,
  /** API addresses confirmed in chat (the API docs store in the app). */
  apiAddresses: ApiAddressLookup = NO_API_ADDRESSES,
): Promise<Harness> => {
  const clock = new FixedClock();
  const service = new DataSourceService(
    new DataSourceStore(new Database(":memory:")),
    new MemorySecretStore(),
    { get: () => ({ environment: () => ({}) }) },
    clock,
    sshKeys,
    apiAddresses,
  );
  for (const source of sources) {
    const created = service.create("shop", source.environment, source.body);
    for (const [field, value] of Object.entries(source.secrets)) {
      await service.saveCredential("shop", source.environment, created.id, field, value);
    }
  }
  const connections = new RunConnections(clock);
  const fixApprovals = new FixApprovals(clock);
  const audit: AuditEntry[] = [];
  const tools = new DataToolService(connectorTools(connector, connections), service, fixApprovals, {
    record: (entry) => audit.push(entry),
  });
  const call = (environment: EnvironmentKind, name: string, args: Record<string, unknown>, runId = "run-1") =>
    tools.call(name, args, { runId, projectId: "shop", environment });
  return { service, connections, tools, fixApprovals, audit, call };
};
