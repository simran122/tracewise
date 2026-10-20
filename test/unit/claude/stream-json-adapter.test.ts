import { NONE_REPORTED } from "../../../src/server/permissions/denial-reports.js";
import { describe, expect, it } from "vitest";
import { StreamJsonAdapter } from "../../../src/server/claude/stream-json-adapter.js";
import {
  AgentText,
  PermissionDenied,
  SessionCompleted,
  SessionStarted,
  ToolCallCompleted,
  ToolCallRequested,
  UsageLimitObserved,
} from "../../../src/server/domain/run/run-events.js";
import { FixedClock } from "../../support/fakes.js";
import { RECORDED_SESSION } from "../../support/recorded-session.js";

const adapter = (): StreamJsonAdapter =>
  new StreamJsonAdapter({ runId: "run-1", source: { phase: "triage" } }, new FixedClock(), NONE_REPORTED);

describe("StreamJsonAdapter", () => {
  it("adapts a recorded session into domain events, init and result", () => {
    const subject = adapter();
    const adapted = RECORDED_SESSION.map((line) => subject.adapt(JSON.parse(line)));
    const events = adapted.flatMap((message) => message.events);

    expect(events.map((event) => event.constructor)).toEqual([
      SessionStarted,
      ToolCallRequested,
      UsageLimitObserved,
      ToolCallCompleted,
      AgentText,
      SessionCompleted,
    ]);
    expect(adapted.find((message) => message.init)?.init).toMatchObject({
      sessionId: "98f300b5",
      model: "claude-haiku-5-5",
      mcpServers: [],
    });
    expect(adapted.find((message) => message.result)?.result).toMatchObject({
      sessionId: "98f300b5",
      isError: false,
      numTurns: 2,
      structuredOutput: { answer: "subtracts" },
    });
  });

  it("maps tool calls, tool results (string or blocks) and usage windows", () => {
    const subject = adapter();
    const [toolCall] = subject.adapt(JSON.parse(RECORDED_SESSION[1] ?? "{}")).events;
    expect(toolCall).toBeInstanceOf(ToolCallRequested);
    expect(toolCall).toMatchObject({
      toolName: "Read",
      toolUseId: "toolu_1",
      input: { file_path: "/repo/math.js" },
    });

    const blocks = subject.adapt({
      type: "user",
      session_id: "s",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t",
            is_error: true,
            content: [{ type: "text", text: "boom" }],
          },
        ],
      },
    }).events[0];
    expect(blocks).toMatchObject({ isError: true, summary: "boom" });

    const usage = subject.adapt(JSON.parse(RECORDED_SESSION[2] ?? "{}")).events[0];
    expect(usage).toBeInstanceOf(UsageLimitObserved);
    expect(usage).toMatchObject({
      status: "allowed",
      fiveHour: { utilization: 0.46 },
      sevenDay: { utilization: 0.14 },
    });
  });

  it("emits permission denials from the result", () => {
    const events = adapter().adapt({
      type: "result",
      subtype: "success",
      session_id: "s",
      is_error: false,
      num_turns: 1,
      duration_ms: 5,
      permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "rm x" } }],
    }).events;
    expect(events[0]).toBeInstanceOf(PermissionDenied);
    expect(events[0]).toMatchObject({ toolName: "Bash", toolUseId: "t1" });
  });

  it("leaves out denials the permission gate already showed, and keeps the CLI's own", () => {
    const reported = new Set(["t1"]);
    const subject = new StreamJsonAdapter({ runId: "run-1", source: { phase: "triage" } }, new FixedClock(), {
      take: (id) => reported.delete(id),
    });
    const events = subject.adapt({
      type: "result",
      subtype: "success",
      session_id: "s",
      is_error: false,
      num_turns: 1,
      duration_ms: 5,
      permission_denials: [
        { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "ssh host" } },
        { tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "/x/.env" } },
      ],
    }).events;
    expect(events.filter((e) => e instanceof PermissionDenied)).toEqual([
      expect.objectContaining({ toolName: "Read", toolUseId: "t2" }),
    ]);
  });

  it.each([
    ["unknown message types", { type: "prompt_suggestion", text: "next?" }],
    ["malformed known types", { type: "assistant", message: "not an object" }],
    ["non-objects", 42],
    [
      "thinking-only and blank text blocks",
      {
        type: "assistant",
        session_id: "s",
        message: { content: [{ type: "thinking" }, { type: "text", text: "  " }] },
      },
    ],
  ])("ignores %s", (_label, raw) => {
    expect(adapter().adapt(raw).events).toEqual([]);
  });

  it("truncates long tool results", () => {
    const [event] = adapter().adapt({
      type: "user",
      session_id: "s",
      message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(5000) }] },
    }).events;
    expect((event as ToolCallCompleted).summary.length).toBeLessThan(500);
  });
});

describe("StreamJsonAdapter partial messages", () => {
  // Shapes recorded from claude 2.1.302 with --include-partial-messages (P4d).
  const streamEvent = (event: Record<string, unknown>): unknown => ({
    type: "stream_event",
    session_id: "s",
    event,
  });
  const delta = (text: string): unknown =>
    streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });

  it("builds the text being written, then clears it when the finished message arrives", () => {
    const subject = adapter();
    expect(subject.adapt(streamEvent({ type: "message_start", message: {} })).draft).toBeUndefined();
    subject.adapt(
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    );
    expect(subject.adapt(delta("price ")).draft).toBe("price ");
    expect(subject.adapt(delta("is null")).draft).toBe("price is null");
    // Tool input streams as JSON, not text: no draft.
    expect(
      subject.adapt(
        streamEvent({
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "{" },
        }),
      ).draft,
    ).toBeUndefined();
    const finished = subject.adapt({
      type: "assistant",
      session_id: "s",
      message: { content: [{ type: "text", text: "price is null" }] },
    });
    expect(finished.draft).toBe("");
    expect(finished.events[0]).toBeInstanceOf(AgentText);
    subject.adapt(
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    );
    expect(subject.adapt(delta("next")).draft).toBe("next");
  });
});
