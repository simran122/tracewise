/**
 * Shapes recorded from a real headless run (docs/spikes.md #1), shortened and with local paths replaced.
 * The final result carries a structured_output as produced by --json-schema (spike #4).
 */
export const RECORDED_SESSION: readonly string[] = [
  JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "98f300b5",
    model: "claude-haiku-5-5",
    cwd: "/repo",
    permissionMode: "default",
    apiKeySource: "none",
    claude_code_version: "2.1.301",
    mcp_servers: [],
    tools: ["Read", "Grep"],
  }),
  JSON.stringify({
    type: "assistant",
    session_id: "98f300b5",
    parent_tool_use_id: null,
    message: {
      id: "msg_1",
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/repo/math.js" } }],
    },
  }),
  JSON.stringify({
    type: "rate_limit_event",
    session_id: "98f300b5",
    rate_limit_info: {
      status: "allowed",
      resetsAt: 1792147800,
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.46, resetsAt: 1792147800 },
        seven_day: { utilization: 0.14, resetsAt: 1792666800 },
      },
    },
  }),
  JSON.stringify({
    type: "user",
    session_id: "98f300b5",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          is_error: null,
          content: "1\texport const add = (a, b) => a - b;",
        },
      ],
    },
  }),
  JSON.stringify({
    type: "assistant",
    session_id: "98f300b5",
    message: { id: "msg_2", role: "assistant", content: [{ type: "thinking" }] },
  }),
  JSON.stringify({
    type: "assistant",
    session_id: "98f300b5",
    message: {
      id: "msg_2",
      role: "assistant",
      content: [{ type: "text", text: "`add` subtracts instead of adding." }],
    },
  }),
  JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: "98f300b5",
    is_error: false,
    num_turns: 2,
    duration_ms: 2068,
    result: "`add` subtracts instead of adding.",
    structured_output: { answer: "subtracts" },
    permission_denials: [],
    terminal_reason: "completed",
    total_cost_usd: 0.0022,
  }),
];
