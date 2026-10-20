import { TEXT_LIMITS } from "../../shared/constants.js";
import type { Clock } from "../core/system.js";
import type { ReportedDenials } from "../permissions/denial-reports.js";
import {
  AgentText,
  PermissionDenied,
  type EventSource,
  type RunEvent,
  SessionCompleted,
  SessionStarted,
  ToolCallCompleted,
  ToolCallRequested,
  UsageLimitObserved,
  type UsageWindow,
} from "../domain/run/run-events.js";
import {
  assistantMessageSchema,
  messageEnvelopeSchema,
  rateLimitEventSchema,
  resultMessageSchema,
  streamEventSchema,
  systemInitMessageSchema,
  textBlockSchema,
  type ToolResultContent,
  toolResultBlockSchema,
  toolUseBlockSchema,
  userMessageSchema,
} from "./stream-json-messages.js";

export interface McpServerStatus {
  readonly name: string;
  readonly status: string;
}

export interface SessionInit {
  readonly sessionId: string;
  readonly model: string;
  readonly cwd: string;
  readonly mcpServers: readonly McpServerStatus[];
}

export interface SessionResult {
  readonly sessionId: string;
  readonly isError: boolean;
  readonly subtype: string;
  readonly numTurns: number;
  readonly durationMs: number;
  readonly text: string;
  readonly structuredOutput: unknown;
  readonly permissionDenials: number;
  readonly terminalReason: string | null;
}

export interface AdaptedMessage {
  readonly events: readonly RunEvent[];
  readonly init?: SessionInit;
  readonly result?: SessionResult;
  /** The CLI's text when the account can't be used (signed out, usage limit…): the session can't succeed. */
  readonly accountError?: string;
  /** The text of the message being written, so far ("" once it's finished): shown live, never stored. */
  readonly draft?: string;
}

/** API errors about your Claude account, not this session (Agent SDK `SDKAssistantMessageError`). */
const ACCOUNT_ERRORS: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "rate_limit",
]);

export interface AdapterContext {
  readonly runId: string;
  readonly source: EventSource;
}

type MessageHandler = (raw: unknown, at: Date) => AdaptedMessage;

const NOTHING: AdaptedMessage = { events: [] };

const truncate = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max)}…` : value;

const toolResultText = (content: ToolResultContent | undefined): string => {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((block) => block.text ?? `[${block.type}]`).join("\n");
};

const epochSeconds = (seconds: number): Date => new Date(seconds * 1000);

const toWindow = (window: { utilization: number; resetsAt: number } | undefined): UsageWindow | null =>
  window ? { utilization: window.utilization, resetsAt: epochSeconds(window.resetsAt) } : null;

/**
 * Adapter: Claude Code stream-json (external format) → domain {@link RunEvent}s.
 * One handler per message type in a lookup map; unknown types are ignored.
 */
export class StreamJsonAdapter {
  private readonly handlers: ReadonlyMap<string, MessageHandler>;
  /** Text of the block being streamed; partial messages only. */
  private draft = "";

  constructor(
    private readonly context: AdapterContext,
    private readonly clock: Clock,
    /** Denials the permission gate already showed: the session's end leaves them out. */
    private readonly reported: ReportedDenials,
  ) {
    this.handlers = new Map<string, MessageHandler>([
      ["system", (raw, at) => this.adaptSystem(raw, at)],
      ["assistant", (raw, at) => this.adaptAssistant(raw, at)],
      ["user", (raw, at) => this.adaptUser(raw, at)],
      ["rate_limit_event", (raw, at) => this.adaptRateLimit(raw, at)],
      ["result", (raw, at) => this.adaptResult(raw, at)],
      ["stream_event", (raw) => this.adaptStreamEvent(raw)],
    ]);
  }

  /** Adapts one parsed JSON line. Throws nothing: malformed input yields no events. */
  adapt(raw: unknown): AdaptedMessage {
    const envelope = messageEnvelopeSchema.safeParse(raw);
    if (!envelope.success) return NOTHING;
    const handler = this.handlers.get(envelope.data.type);
    return handler ? handler(raw, this.clock.now()) : NOTHING;
  }

  private adaptSystem(raw: unknown, at: Date): AdaptedMessage {
    const parsed = systemInitMessageSchema.safeParse(raw);
    if (!parsed.success) return NOTHING;
    const { session_id: sessionId, model, cwd, mcp_servers: mcpServers } = parsed.data;
    return {
      events: [new SessionStarted(this.context.runId, at, this.context.source, sessionId, model, cwd)],
      init: { sessionId, model, cwd, mcpServers },
    };
  }

  private adaptAssistant(raw: unknown, at: Date): AdaptedMessage {
    const parsed = assistantMessageSchema.safeParse(raw);
    if (!parsed.success) return NOTHING;
    const events: RunEvent[] = [];
    for (const block of parsed.data.message.content) {
      const toolUse = toolUseBlockSchema.safeParse(block);
      if (toolUse.success) {
        const { id, name, input } = toolUse.data;
        events.push(new ToolCallRequested(this.context.runId, at, this.context.source, id, name, input));
        continue;
      }
      const text = textBlockSchema.safeParse(block);
      if (text.success && text.data.text.trim()) {
        events.push(new AgentText(this.context.runId, at, this.context.source, text.data.text));
      }
    }
    const said = events.find((event): event is AgentText => event instanceof AgentText)?.text;
    // The finished text is now a stored message: its live draft goes away.
    const cleared = said === undefined ? {} : { draft: "" };
    if (said !== undefined) this.draft = "";
    const { error } = parsed.data;
    if (error === undefined || !ACCOUNT_ERRORS.has(error)) return { events, ...cleared };
    return { events, ...cleared, accountError: said ?? error };
  }

  private adaptUser(raw: unknown, at: Date): AdaptedMessage {
    const parsed = userMessageSchema.safeParse(raw);
    if (!parsed.success || typeof parsed.data.message.content === "string") return NOTHING;
    const events: RunEvent[] = [];
    for (const block of parsed.data.message.content) {
      const result = toolResultBlockSchema.safeParse(block);
      if (!result.success) continue;
      const summary = truncate(toolResultText(result.data.content), TEXT_LIMITS.toolResultSummary);
      events.push(
        new ToolCallCompleted(
          this.context.runId,
          at,
          this.context.source,
          result.data.tool_use_id,
          result.data.is_error === true,
          summary,
        ),
      );
    }
    return { events };
  }

  private adaptRateLimit(raw: unknown, at: Date): AdaptedMessage {
    const parsed = rateLimitEventSchema.safeParse(raw);
    if (!parsed.success) return NOTHING;
    const info = parsed.data.rate_limit_info;
    const windows = info.unifiedWindows;
    return {
      events: [
        new UsageLimitObserved(
          this.context.runId,
          at,
          this.context.source,
          info.status,
          info.resetsAt === undefined ? null : epochSeconds(info.resetsAt),
          toWindow(windows?.five_hour),
          toWindow(windows?.seven_day),
        ),
      ],
    };
  }

  /** A text block starts (draft resets) or grows by a delta (draft so far). Other stream events change nothing. */
  private adaptStreamEvent(raw: unknown): AdaptedMessage {
    const parsed = streamEventSchema.safeParse(raw);
    if (!parsed.success) return NOTHING;
    const { type, content_block: block, delta } = parsed.data.event;
    if (type === "content_block_start" && block?.type === "text") this.draft = "";
    if (type !== "content_block_delta" || delta?.type !== "text_delta" || !delta.text) return NOTHING;
    this.draft += delta.text;
    return { events: [], draft: this.draft };
  }

  private adaptResult(raw: unknown, at: Date): AdaptedMessage {
    const parsed = resultMessageSchema.safeParse(raw);
    if (!parsed.success) return NOTHING;
    const data = parsed.data;
    // The permission gate already showed the denials it decided, when it decided them.
    const denials = data.permission_denials
      .filter((denial) => !this.reported.take(denial.tool_use_id))
      .map(
        (denial) =>
          new PermissionDenied(
            this.context.runId,
            at,
            this.context.source,
            denial.tool_name,
            denial.tool_use_id,
          ),
      );
    return {
      events: [
        ...denials,
        new SessionCompleted(
          this.context.runId,
          at,
          this.context.source,
          data.session_id,
          data.num_turns,
          data.is_error,
          data.duration_ms,
        ),
      ],
      result: {
        sessionId: data.session_id,
        isError: data.is_error,
        subtype: data.subtype,
        numTurns: data.num_turns,
        durationMs: data.duration_ms,
        text: data.result ?? "",
        structuredOutput: data.structured_output,
        permissionDenials: data.permission_denials.length,
        terminalReason: data.terminal_reason ?? null,
      },
    };
  }
}
