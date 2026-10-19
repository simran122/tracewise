import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../src/server/core/errors.js";
import { AtlassianToolError } from "../../../src/server/integrations/atlassian-mcp-client.js";
import { McpJiraGateway } from "../../../src/server/integrations/mcp-jira-gateway.js";
import { FakeAtlassianTools, ME, issuePayload, searchPayload } from "../../support/fake-atlassian.js";

describe("McpJiraGateway", () => {
  it("lists my open bugs with the same JQL as the Claude proxy, asking only for the fields it shows", async () => {
    const tools = new FakeAtlassianTools();
    const tickets = await new McpJiraGateway(tools).myTickets("SIL");

    expect(tools.calls).toEqual([
      {
        name: "searchJiraIssuesUsingJql",
        args: {
          cloudId: "cloud-1",
          jql: "project = SIL AND assignee = currentUser() AND issuetype = Bug AND statusCategory != Done ORDER BY updated DESC",
          maxResults: 25,
          fields: ["summary", "status", "updated", "project"],
        },
      },
    ]);
    expect(tickets).toEqual([
      {
        key: "SIL-2",
        summary: "Login loops",
        status: "To Do",
        project: "SIL",
        url: "https://acme.atlassian.net/browse/SIL-2",
        updated: "2026-10-18T09:00:00.000Z",
      },
    ]);
  });

  it("refuses a project key that would rewrite the JQL, before any call", async () => {
    const tools = new FakeAtlassianTools();
    await expect(new McpJiraGateway(tools).myTickets("SIL OR project = HR")).rejects.toBeInstanceOf(ValidationError);
    expect(tools.calls).toHaveLength(0);
  });

  it("fetches a ticket and my account in parallel, parsed into plain text", async () => {
    const tools = new FakeAtlassianTools();
    const lookup = await new McpJiraGateway(tools).ticket("SIL-11047");

    expect(tools.calls.map((call) => call.name).sort()).toEqual(["atlassianUserInfo", "getJiraIssue"]);
    expect(tools.calls.find((call) => call.name === "getJiraIssue")?.args).toMatchObject({
      issueIdOrKey: "SIL-11047",
      view: "full",
    });
    expect(lookup).toEqual({
      ticket: {
        key: "SIL-11047",
        summary: "Cart total crashes",
        status: "In Progress",
        project: "SIL",
        url: "https://acme.atlassian.net/browse/SIL-11047",
        updated: "2026-10-16T11:21:05.524Z",
        description: "Clicking **Checkout** throws `null.toFixed`.",
        // From Jira's own JSON; jiraPrepareRun compares it with currentUserAccountId (G6).
        assigneeAccountId: ME.accountId,
        comments: [{ author: "QA Bot", body: "Seen on @Me\nsince 2.3", createdAt: "2026-10-16T11:30:00.000Z" }],
        attachmentNames: ["trace.har"],
      },
      currentUserAccountId: ME.accountId,
    });
  });

  it("turns ADF and HTML descriptions into plain text, and keeps an unassigned ticket unowned", async () => {
    const adf = {
      type: "doc",
      content: [
        { type: "heading", content: [{ type: "text", text: "Steps" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Open cart" }] }] },
          ],
        },
      ],
    };
    const tools = new FakeAtlassianTools({
      getJiraIssue: () => issuePayload({ description: adf, assignee: null }),
      atlassianUserInfo: () => ({ data: { accountId: "acc-2" } }),
    });
    const { ticket, currentUserAccountId } = await new McpJiraGateway(tools).ticket("SIL-1");
    expect(ticket?.description).toBe("Steps\nOpen cart");
    expect(ticket?.assigneeAccountId).toBeNull();
    expect(currentUserAccountId).toBe("acc-2");

    const html = new FakeAtlassianTools({
      getJiraIssue: () => {
        const payload = issuePayload({ description: "<p>Line &amp; one</p><p>two</p>" }) as {
          data: Record<string, unknown>;
        };
        return { data: { ...payload.data, appliedContentFormat: "html" } };
      },
      atlassianUserInfo: () => ({ data: ME }),
    });
    expect((await new McpJiraGateway(html).ticket("SIL-1")).ticket?.description).toBe("Line & one\ntwo");
  });

  it("reports a ticket Jira won't show as not found", async () => {
    const tools = new FakeAtlassianTools({
      getJiraIssue: () => {
        throw new AtlassianToolError("getJiraIssue", "Issue does not exist or you do not have permission to see it.");
      },
      atlassianUserInfo: () => ({ data: ME }),
      searchJiraIssuesUsingJql: searchPayload,
    });
    expect((await new McpJiraGateway(tools).ticket("SIL-404")).ticket).toBeNull();
  });

  it("rejects a malformed key before any call", async () => {
    const tools = new FakeAtlassianTools();
    await expect(new McpJiraGateway(tools).ticket("not a key")).rejects.toBeInstanceOf(ValidationError);
    expect(tools.calls).toHaveLength(0);
  });
});
