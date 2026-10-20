import { errorWithCause } from "../core/errors.js";
import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import {
  DATA_SOURCE_LABELS,
  type DataSourceConfig,
  knownProvider,
  providerLabel,
} from "../../shared/schemas/data-source.js";
import type { PastFixLookup } from "../memory/fix-memory.js";
import type { DataSourceService } from "./data-source-service.js";
import { Redactor } from "./redactor.js";
import type { StoredDataSource } from "../persistence/data-source-store.js";
import type { AuditEntry } from "../persistence/stores.js";
import { IGNORE_SOURCE_HEALTH, type SourceHealthRecorder, SourceUnreachableError } from "./source-health.js";
import {
  type ActionVerdict,
  type ApprovedActionKind,
  type FixActionCatalog,
  type FixApprovals,
  type FixPreview,
  actionVerdict,
  approvedActionPolicy,
  approvalText,
} from "./fix-actions.js";

/** The run a data tool call belongs to (from the session token). */
export interface DataToolScope {
  readonly runId: string;
  readonly projectId: string;
  readonly environment: EnvironmentKind;
}

export interface DataToolContext extends DataToolScope {
  /** This run's sources only (its project, its environment). */
  readonly sources: readonly StoredDataSource[];
  /** Server-side secrets lookup for connectors. */
  readonly secretsFor: (source: StoredDataSource) => Promise<Readonly<Record<string, string>>>;
}

/**
 * One tool agents can call through `dbg-data` (Strategy; connectors add their own). Read-only unless it has a
 * preview (a fix action) or a confirm (a confirmation).
 */
export interface DataTool {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodType;
  /**
   * Only approved actions (fix actions, app calls) have one: what the user approves (gets parsed arguments; throws
   * when they make no action).
   */
  readonly preview?: (args: unknown) => FixPreview;
  /** Approved actions only: which policy applies (where it's refused, what's audited). A fix action when absent. */
  readonly action?: ApprovedActionKind;
  /**
   * Only confirmations have one: they change Tracewise's own settings (e.g. where an API key may be sent), so they
   * ask you every time, in every environment and mode. The question you answer (gets parsed arguments).
   */
  readonly confirm?: (args: unknown) => string;
  /**
   * Only confirmations may have one: true when the change this call asks for is already in place for the project, so
   * it runs without asking again (gets parsed arguments). Keeps two agents from both prompting for the same thing.
   */
  readonly settled?: (args: unknown, scope: { readonly projectId: string }) => boolean;
  run(args: unknown, context: DataToolContext): Promise<string>;
}

const DATA_SERVER = "dbg-data";
/** The name a data tool has in Claude Code: `mcp__dbg-data__<tool>`. */
export const dataToolName = (tool: string): string => `mcp__${DATA_SERVER}__${tool}`;
const DATA_TOOL_PREFIX = dataToolName("");

export interface AuditTrail {
  record(entry: AuditEntry): void;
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

/** What an agent needs to use an API source: which API it is and where its docs are (never its address or key). */
const apiFacts = (config: DataSourceConfig): Record<string, string> => {
  if (config.kind !== "api") return {};
  const provider = providerLabel(config.settings);
  const known = knownProvider(provider);
  return {
    provider,
    start: `Call api_docs first: its confirmed address and notes from earlier runs. No notes? Read ${known?.docsUrl ?? `${provider}'s API docs (search the web)`}, then api_docs_save.`,
    ...(known
      ? { key: "Added for you." }
      : {
          address:
            "If api_docs has none, find the base URL in the docs and call api_set_address: the user confirms it.",
          key: "Pass key_as on api_get (how the docs say to send it) until it's saved with api_docs_save.",
        }),
  };
};

/** Lists this run's sources by name: agents address data by name, never by host or credentials. */
export const dataSourcesListTool: DataTool = {
  name: "data_sources_list",
  description:
    "Lists the data sources you may read in this run's environment (databases, Coroot, servers, HTTP APIs), by name " +
    "and kind; APIs also give their provider and docs link. Use the name with the other data tools. You never get " +
    "hosts or credentials.",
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
              ...apiFacts(s.config),
            })),
            null,
            2,
          ),
    ),
};

const MAX_RESULT_CHARS = 20_000;

/** Fix action results kept in the audit log (the redacted text the agent got). */
const MAX_AUDIT_CHARS = 4000;

/**
 * Registry + executor for data tools. Every call is scoped to the session's run, validated with the tool's zod
 * schema, size-capped, and scrubbed by the Redactor before it leaves the server. Approved actions (fix actions, app
 * calls) additionally need the user's approval of exactly that call, never run where their policy refuses them
 * (a fix in production), and are written to the audit log.
 */
export class DataToolService implements FixActionCatalog {
  private readonly tools: ReadonlyMap<string, DataTool>;

  constructor(
    tools: readonly DataTool[],
    private readonly sources: DataSourceService,
    private readonly fixes: FixApprovals,
    private readonly audit: AuditTrail,
    /** The run's source-health map: a source that can't be reached mid-run is recorded there (and in the brief). */
    private readonly health: SourceHealthRecorder = IGNORE_SOURCE_HEALTH,
  ) {
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
  }

  /** Tools agents may call without asking: every data tool except fix actions and confirmations. */
  readOnlyNames(): string[] {
    return [...this.tools.values()].filter((tool) => !tool.preview && !tool.confirm).map((tool) => tool.name);
  }

  isConfirmation(toolName: string): boolean {
    return Boolean(this.byQualifiedName(toolName)?.confirm);
  }

  confirmation(toolName: string, input: Readonly<Record<string, unknown>>): string {
    const tool = this.byQualifiedName(toolName);
    if (!tool?.confirm) throw new Error(`${toolName} isn't a confirmation.`);
    const parsed = tool.input.safeParse(input);
    if (!parsed.success) throw new Error(`Invalid arguments: ${parsed.error.message}`);
    return tool.confirm(parsed.data);
  }

  confirmationSettled(
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    projectId: string,
  ): boolean {
    const tool = this.byQualifiedName(toolName);
    if (!tool?.confirm || !tool.settled) return false;
    const parsed = tool.input.safeParse(input);
    return parsed.success && tool.settled(parsed.data, { projectId });
  }

  private byQualifiedName(toolName: string): DataTool | null {
    return toolName.startsWith(DATA_TOOL_PREFIX)
      ? (this.tools.get(toolName.slice(DATA_TOOL_PREFIX.length)) ?? null)
      : null;
  }

  isFixAction(toolName: string): boolean {
    return Boolean(this.fixTool(toolName));
  }

  preview(toolName: string, input: Readonly<Record<string, unknown>>): FixPreview {
    const tool = this.fixTool(toolName);
    if (!tool?.preview) throw new Error(`${toolName} isn't a fix action.`);
    const parsed = tool.input.safeParse(input);
    if (!parsed.success) throw new Error(`Invalid arguments: ${parsed.error.message}`);
    return tool.preview(parsed.data);
  }

  verdict(toolName: string, environment: EnvironmentKind): ActionVerdict {
    const tool = this.fixTool(toolName);
    if (!tool) throw new Error(`${toolName} isn't an approved action.`);
    return actionVerdict(tool.action ?? "machineFix", environment);
  }

  private fixTool(toolName: string): DataTool | null {
    const tool = this.byQualifiedName(toolName);
    return tool?.preview ? tool : null;
  }

  describe(): DataToolDescriptor[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.input),
    }));
  }

  async call(name: string, args: unknown, scope: DataToolScope): Promise<DataToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { text: `Unknown data tool "${name}".`, isError: true };
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.message}`, isError: true };
    if (tool.confirm) {
      // Already in place for this project (host already approved): run it, don't ask again — matches the gate,
      // which allows a settled confirmation without a grant.
      if (tool.settled?.(parsed.data, { projectId: scope.projectId }))
        return this.run(tool, parsed.data, scope);
      return this.runConfirmed(tool, tool.confirm, name, args, parsed.data, scope);
    }
    if (!tool.preview) return this.run(tool, parsed.data, scope);

    const kind = tool.action ?? "machineFix";
    const policy = approvedActionPolicy(kind);
    const verdict = actionVerdict(kind, scope.environment);
    if (verdict.kind === "refuse") return { text: verdict.reason, isError: true };
    const approval = this.fixes.take(scope.runId, dataToolName(name), args ?? {});
    if (!approval) {
      return {
        text: "This action wasn't approved. Each one runs only after the user approves it.",
        isError: true,
      };
    }
    const result = await this.run(tool, parsed.data, scope);
    this.audit.record({
      actor: approval.via,
      command: `${policy.audit}:${name}`,
      payload: {
        runId: scope.runId,
        approvalId: approval.approvalId,
        environment: scope.environment,
        approved: approvalText(verdict, tool.preview(parsed.data)),
        ...(policy.auditsResult ? { result: result.text.slice(0, MAX_AUDIT_CHARS) } : {}),
      },
      outcome: result.isError ? "error" : "ok",
    });
    return result;
  }

  /** A confirmation runs only against your answer to exactly this call (any environment), and is audited. */
  private async runConfirmed(
    tool: DataTool,
    confirm: (args: unknown) => string,
    name: string,
    args: unknown,
    parsed: unknown,
    scope: DataToolScope,
  ): Promise<DataToolResult> {
    const approval = this.fixes.take(scope.runId, dataToolName(name), args ?? {});
    if (!approval) {
      return { text: "Not confirmed: this runs only after the user confirms it in the chat.", isError: true };
    }
    const result = await this.run(tool, parsed, scope);
    this.audit.record({
      actor: approval.via,
      command: `confirm:${name}`,
      payload: {
        runId: scope.runId,
        approvalId: approval.approvalId,
        confirmed: confirm(parsed),
        result: result.text.slice(0, MAX_AUDIT_CHARS),
      },
      outcome: result.isError ? "error" : "ok",
    });
    return result;
  }

  private async run(tool: DataTool, args: unknown, scope: DataToolScope): Promise<DataToolResult> {
    const sources = this.sources.forEnvironment(scope.projectId, scope.environment);
    const context: DataToolContext = { ...scope, sources, secretsFor: (s) => this.sources.secretsFor(s) };
    const redactor = new Redactor(
      (await Promise.all(sources.map((s) => this.sources.secretsFor(s)))).flatMap((secrets) =>
        Object.values(secrets),
      ),
    );
    try {
      const text = await tool.run(args, context);
      const capped =
        text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(truncated)` : text;
      return { text: redactor.redact(capped), isError: false };
    } catch (error: unknown) {
      if (error instanceof SourceUnreachableError) {
        this.health.record(scope.runId, {
          sourceId: error.source.id,
          name: error.source.name,
          kind: error.source.kind,
          state: "unreachable",
          code: error.code,
          detail: null,
          networkHint: error.source.networkHint,
          seen: "midRun",
          skipped: false,
        });
        // The fixed hint only (no host or raw message): a precondition to report, not a lead.
        return { text: redactor.redact(error.message), isError: true };
      }
      return { text: redactor.redact(errorWithCause(error)), isError: true };
    }
  }
}

/** Where an agent's skill request goes: the Skills page, for you to review (agents never install anything). */
export interface SkillSuggestionInbox {
  suggest(runId: string, query: string, reason: string): void;
}

export const skillSuggestTool = (inbox: SkillSuggestionInbox): DataTool => ({
  name: "skill_suggest",
  description:
    "Asks the user for a debugging skill when you hit a gap (e.g. an unfamiliar framework or tool). The user " +
    "reviews it on the Skills page later; you never install anything. Continue your work without it.",
  input: z.strictObject({
    query: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .describe("What skill would help, e.g. 'angular change detection'"),
    reason: z.string().trim().min(5).max(500).describe("Why, in one sentence"),
  }),
  run: (raw, context) => {
    const { query, reason } = raw as { readonly query: string; readonly reason: string };
    inbox.suggest(context.runId, query, reason);
    return Promise.resolve("Sent to the user for review on the Skills page. Continue without it.");
  },
});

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
