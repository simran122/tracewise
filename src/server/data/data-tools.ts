import { errorWithCause } from "../core/errors.js";
import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import { DATA_SOURCE_LABELS } from "../../shared/schemas/data-source.js";
import type { PastFixLookup } from "../memory/fix-memory.js";
import type { DataSourceService } from "./data-source-service.js";
import { Redactor } from "./redactor.js";
import type { StoredDataSource } from "../persistence/data-source-store.js";

export interface DataToolContext {
  readonly runId: string;
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  /** This run's sources only (its project, its environment). */
  readonly sources: readonly StoredDataSource[];
  /** Server-side secrets lookup for connectors. */
  readonly secretsFor: (source: StoredDataSource) => Promise<Readonly<Record<string, string>>>;
}

/** One read-only tool agents can call through `dbg-data` (Strategy; connectors add their own). */
export interface DataTool {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodType;
  run(args: unknown, context: DataToolContext): Promise<string>;
}

export interface DataToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface DataToolResult {
  readonly text: string;
  readonly isError: boolean;
}

/** Lists this run's sources by name: agents address data by name, never by host or credentials. */
export const dataSourcesListTool: DataTool = {
  name: "data_sources_list",
  description:
    "Lists the data sources you may read in this run's environment (databases, Coroot, servers), by name and kind. " +
    "Use the name with the other data tools. You never get hosts or credentials.",
  input: z.strictObject({}),
  run: (_args, context) =>
    Promise.resolve(
      context.sources.length === 0
        ? `No data sources are set up for the ${context.environment} environment.`
        : JSON.stringify(
            context.sources.map((s) => ({
              name: s.id,
              kind: DATA_SOURCE_LABELS[s.config.kind],
              label: s.name,
            })),
            null,
            2,
          ),
    ),
};

const MAX_RESULT_CHARS = 20_000;

/**
 * Registry + executor for data tools. Every call is scoped to the session's run, validated with the tool's zod
 * schema, size-capped, and scrubbed by the Redactor before it leaves the server.
 */
export class DataToolService {
  private readonly tools: ReadonlyMap<string, DataTool>;

  constructor(
    tools: readonly DataTool[],
    private readonly sources: DataSourceService,
  ) {
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
  }

  describe(): DataToolDescriptor[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.input),
    }));
  }

  async call(
    name: string,
    args: unknown,
    scope: { readonly runId: string; readonly projectId: string; readonly environment: EnvironmentKind },
  ): Promise<DataToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { text: `Unknown data tool "${name}".`, isError: true };
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.message}`, isError: true };

    const sources = this.sources.forEnvironment(scope.projectId, scope.environment);
    const context: DataToolContext = { ...scope, sources, secretsFor: (s) => this.sources.secretsFor(s) };
    const redactor = new Redactor(
      (await Promise.all(sources.map((s) => this.sources.secretsFor(s)))).flatMap((secrets) =>
        Object.values(secrets),
      ),
    );
    try {
      const text = await tool.run(parsed.data, context);
      const capped =
        text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(truncated)` : text;
      return { text: redactor.redact(capped), isError: false };
    } catch (error: unknown) {
      return { text: redactor.redact(errorWithCause(error)), isError: true };
    }
  }
}

/** Past RCAs of this run's project (fix memory). The current run is never returned. */
export const memorySearchTool = (memory: PastFixLookup): DataTool => ({
  name: "memory_search",
  description:
    "Searches this project's past RCAs (fix memory) by words: symptoms, error messages, file names, components. " +
    "Returns what broke, the root cause location and the fix, with the run id. Past fixes are leads to verify, not proof.",
  input: z.strictObject({
    query: z
      .string()
      .trim()
      .min(2)
      .max(300)
      .describe("Words to look for, e.g. an error message or a file name"),
    limit: z.number().int().min(1).max(5).default(3),
  }),
  run: (raw, context) => {
    const { query, limit } = raw as { readonly query: string; readonly limit: number };
    const found = memory.search(context.projectId, query, { limit, excludeRunId: context.runId });
    return Promise.resolve(
      found.length === 0
        ? "No similar past RCAs in this project."
        : JSON.stringify(
            found.map((fix) => ({
              runId: fix.runId,
              when: fix.createdAt,
              environment: fix.environment,
              title: fix.title,
              rootCause: fix.rootCause,
              fixStatus: fix.fixStatus,
              fixes: fix.fixes,
            })),
            null,
            2,
          ),
    );
  },
});
