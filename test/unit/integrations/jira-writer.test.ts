import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../src/server/core/errors.js";
import type {
  AtlassianToolSession,
  CallOptions,
} from "../../../src/server/integrations/atlassian-mcp-session.js";
import { AtlassianJiraWriter, assertWritePathCall } from "../../../src/server/integrations/jira-writer.js";

/** Records what reaches the session; answers transitions like the real v2 server (2026-10-20). */
class RecordingSession implements AtlassianToolSession {
  readonly calls: { name: string; args: Readonly<Record<string, unknown>>; options: CallOptions }[] = [];

  callTool(name: string, args: Readonly<Record<string, unknown>>, options: CallOptions): Promise<unknown> {
    this.calls.push({ name, args, options });
    return Promise.resolve(
      name === "executeRead"
        ? {
            data: {
              transitions: [
                {
                  id: "4",
                  name: "To Do",
                  to: { name: "To Do", statusCategory: { key: "new" } },
                  isAvailable: true,
                },
                { id: "9", name: "Blocked", to: { name: "Blocked" }, isAvailable: false },
              ],
            },
          }
        : { data: { commentId: "10001" } },
    );
  }

  reset(): Promise<void> {
    return Promise.resolve();
  }
}

describe("AtlassianJiraWriter", () => {
  it("sends exactly the comment and transition it's given, and never retries a write", async () => {
    const session = new RecordingSession();
    const writer = new AtlassianJiraWriter(session);
    await writer.addComment("cloud-1", "ABC-1", "**RCA**");
    await writer.transition("cloud-1", "ABC-1", "31");
    expect(await writer.transitions("cloud-1", "ABC-1")).toEqual([{ id: "4", toStatus: "To Do" }]);
    expect(session.calls).toEqual([
      {
        name: "addOrEditJiraIssueComment",
        args: {
          cloudId: "cloud-1",
          issueIdOrKey: "ABC-1",
          commentBody: "**RCA**",
          contentFormat: "markdown",
        },
        options: { reconnect: false },
      },
      {
        name: "transitionJiraIssue",
        args: { cloudId: "cloud-1", issueIdOrKey: "ABC-1", transitionId: "31" },
        options: { reconnect: false },
      },
      {
        name: "executeRead",
        args: { name: "listJiraIssueTransitions", cloudId: "cloud-1", inputs: { issueIdOrKey: "ABC-1" } },
        options: { reconnect: true },
      },
    ]);
  });

  it("refuses anything outside its allowlist, or with arguments it doesn't allow", () => {
    const refused: [string, Record<string, unknown>][] = [
      ["executeWrite", { name: "addOrEditJiraIssueComment", cloudId: "c", inputs: {} }],
      ["executeDestructive", { name: "deleteJiraIssue", cloudId: "c", inputs: {} }],
      ["editJiraIssue", { cloudId: "c", issueIdOrKey: "ABC-1", fields: {} }],
      ["createJiraIssue", { cloudId: "c" }],
      ["getJiraIssue", { cloudId: "c", issueIdOrKey: "ABC-1" }],
      // Editing someone's comment, HTML bodies, field updates and sprint moves are never sent.
      [
        "addOrEditJiraIssueComment",
        { cloudId: "c", issueIdOrKey: "ABC-1", commentBody: "x", contentFormat: "markdown", commentId: "1" },
      ],
      [
        "addOrEditJiraIssueComment",
        { cloudId: "c", issueIdOrKey: "ABC-1", commentBody: "x", contentFormat: "html" },
      ],
      ["transitionJiraIssue", { cloudId: "c", issueIdOrKey: "ABC-1", transitionId: "3", fields: { a: 1 } }],
      ["transitionJiraIssue", { cloudId: "c", issueIdOrKey: "ABC-1", sprintId: 4 }],
      ["executeRead", { name: "getJiraIssue", cloudId: "c", inputs: { issueIdOrKey: "ABC-1" } }],
    ];
    for (const [name, args] of refused) {
      expect(() => {
        assertWritePathCall(name, args);
      }).toThrow(ValidationError);
    }
  });
});
