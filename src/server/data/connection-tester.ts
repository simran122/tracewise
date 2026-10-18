import { errorWithCause } from "../core/errors.js";
import type { EnvironmentKind } from "../../shared/constants.js";
import {
  DATA_SOURCE_LABELS,
  type DataSourceKind,
  type DataSourceScope,
  PROJECT_SCOPE,
} from "../../shared/schemas/data-source.js";
import {
  type ConnectionTestResult,
  type SourceTester,
  UntrustedHostKeyError,
  missingSecrets,
} from "./connectors/connector.js";
import type { DataSourceService } from "./data-source-service.js";
import { Redactor } from "./redactor.js";

/**
 * "Test connection": connects with the saved credentials on a fresh connection (not a run's), reports what it
 * reached, warns when the user can write, and always closes. Errors are redacted like any tool result.
 */
export class ConnectionTester {
  private readonly testers: ReadonlyMap<DataSourceKind, SourceTester>;

  constructor(
    testers: readonly SourceTester[],
    private readonly sources: DataSourceService,
  ) {
    this.testers = new Map(testers.map((t) => [t.kind, t]));
  }

  async test(projectId: string, environment: DataSourceScope, id: string): Promise<ConnectionTestResult> {
    const source = this.sources.find(projectId, environment, id);
    const tester = this.testers.get(source.config.kind);
    if (!tester) {
      return {
        ok: false,
        summary: `Testing ${DATA_SOURCE_LABELS[source.config.kind]} sources isn't supported yet.`,
        warnings: [],
      };
    }
    const secrets = await this.sources.secretsFor(source);
    if (missingSecrets(source, secrets))
      return { ok: false, summary: "Save the credentials first.", warnings: [] };
    const redactor = new Redactor(Object.values(secrets));
    // A project-wide source serves production runs too: test it under production's rules.
    const scope: { readonly environment: EnvironmentKind } = {
      environment: environment === PROJECT_SCOPE ? "production" : environment,
    };
    try {
      return await tester.test(source, secrets, scope);
    } catch (error: unknown) {
      if (error instanceof UntrustedHostKeyError) {
        return {
          ok: false,
          summary: error.message,
          warnings: [],
          hostKey: { fingerprint: error.fingerprint, changed: error.changed },
        };
      }
      return {
        ok: false,
        summary: redactor.redact(errorWithCause(error)),
        warnings: [],
      };
    }
  }
}
