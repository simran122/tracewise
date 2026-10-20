import { errorWithCause } from "../core/errors.js";
import type { EnvironmentKind } from "../../shared/constants.js";
import type { SourceHealth } from "../../shared/schemas/source-health.js";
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
import type { StoredDataSource } from "../persistence/data-source-store.js";
import { Redactor } from "./redactor.js";
import { unreachableCode, withDeadline } from "./source-health.js";

/** A "failed" source's detail stays one short line. */
const MAX_DETAIL = 200;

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

  /**
   * The run's pre-flight: every source of the environment tested in parallel, each within `timeoutMs`, so a dead VPN
   * shows before triage instead of as a "finding" (run 97dbc07c). Sources without saved credentials or a tester
   * are left out: they can't be reached by agents either, and that isn't a network question.
   */
  async health(projectId: string, environment: EnvironmentKind, timeoutMs: number): Promise<SourceHealth[]> {
    const checked = await Promise.all(
      this.sources
        .forEnvironment(projectId, environment)
        .map((source) => this.probe(source, environment, timeoutMs)),
    );
    return checked.filter((entry) => entry !== null);
  }

  private async probe(
    source: StoredDataSource,
    environment: EnvironmentKind,
    timeoutMs: number,
  ): Promise<SourceHealth | null> {
    const tester = this.testers.get(source.config.kind);
    const secrets = await this.sources.secretsFor(source);
    if (!tester || missingSecrets(source, secrets)) return null;
    const entry = {
      sourceId: source.id,
      name: source.name,
      kind: source.config.kind,
      networkHint: source.networkHint,
      seen: "preflight",
      skipped: false,
    } as const;
    try {
      await withDeadline(tester.test(source, secrets, { environment }), timeoutMs);
      return { ...entry, state: "reachable", code: null, detail: null };
    } catch (error: unknown) {
      const code = unreachableCode(error);
      return code
        ? { ...entry, state: "unreachable", code, detail: null }
        : {
            ...entry,
            state: "failed",
            code: null,
            detail: new Redactor(Object.values(secrets)).redact(errorWithCause(error)).slice(0, MAX_DETAIL),
          };
    }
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
