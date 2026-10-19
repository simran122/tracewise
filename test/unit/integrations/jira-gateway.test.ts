import type { z } from "zod";
import { describe, expect, it } from "vitest";
import { ClaudeJiraGateway } from "../../../src/server/integrations/jira-gateway.js";
import type { IntegrationSession } from "../../../src/server/integrations/integration-session.js";
import { ValidationError } from "../../../src/server/core/errors.js";

/** Captures the prompts the gateway sends and returns a canned, schema-valid answer. */
const fakeSession = (reply: unknown): { session: IntegrationSession; prompts: string[] } => {
  const prompts: string[] = [];
  const session = {
    ask: <TValue>(prompt: string, schema: z.ZodType<TValue>): Promise<TValue> => {
      prompts.push(prompt);
      return Promise.resolve(schema.parse(reply));
    },
  } as unknown as IntegrationSession;
  return { session, prompts };
};

const signedIn = { require: (): Promise<void> => Promise.resolve() };

describe("ClaudeJiraGateway", () => {
  it("fetches my open bugs with no project filter", async () => {
    const { session, prompts } = fakeSession({
      tickets: [{ key: "SIL-1", summary: "Boom", status: "To Do", project: "SIL" }],
    });
    const tickets = await new ClaudeJiraGateway(session, signedIn).myTickets();

    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.key).toBe("SIL-1");
    expect(prompts[0]).toContain("assignee = currentUser()");
    expect(prompts[0]).toContain("issuetype = Bug");
    expect(prompts[0]).not.toContain("project =");
  });

  it("scopes the search to one project key when given", async () => {
    const { session, prompts } = fakeSession({ tickets: [] });
    await new ClaudeJiraGateway(session, signedIn).myTickets("SIL");
    expect(prompts[0]).toContain("project = SIL AND assignee = currentUser()");
  });

  it("returns the ticket and the current user's account id for an ownership check", async () => {
    const { session } = fakeSession({
      ticket: { key: "SIL-2", summary: "X", status: "Open", project: "SIL", assigneeAccountId: "acc-1" },
      currentUserAccountId: "acc-1",
    });
    const lookup = await new ClaudeJiraGateway(session, signedIn).ticket("SIL-2");
    expect(lookup.ticket?.assigneeAccountId).toBe("acc-1");
    expect(lookup.currentUserAccountId).toBe("acc-1");
  });

  it("treats a missing ticket as not found", async () => {
    const { session } = fakeSession({ ticket: null, currentUserAccountId: "acc-1" });
    const lookup = await new ClaudeJiraGateway(session, signedIn).ticket("SIL-9");
    expect(lookup.ticket).toBeNull();
  });

  it("rejects a project key that would change the JQL", async () => {
    const { session, prompts } = fakeSession({ tickets: [] });
    await expect(
      new ClaudeJiraGateway(session, signedIn).myTickets("SIL OR assignee != currentUser()"),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(prompts).toHaveLength(0);
  });

  it("rejects a malformed key before it reaches a JQL prompt", async () => {
    const { session, prompts } = fakeSession({ ticket: null, currentUserAccountId: null });
    await expect(new ClaudeJiraGateway(session, signedIn).ticket("not a key")).rejects.toBeInstanceOf(ValidationError);
    expect(prompts).toHaveLength(0);
  });
});
