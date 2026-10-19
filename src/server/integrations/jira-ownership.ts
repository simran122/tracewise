import type { JiraTicket } from "../../shared/schemas/jira.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { JiraGateway } from "./jira-gateway.js";

/**
 * The ticket, only if it's assigned to you: the assignee's accountId compared with the login's own, in trusted code
 * (G6). Used before a run starts from a ticket, before a Jira draft, and right before an approved write.
 */
export const requireOwnTicket = async (jira: JiraGateway, key: string): Promise<JiraTicket> => {
  const { ticket, currentUserAccountId } = await jira.ticket(key);
  if (!ticket) throw new NotFoundError(`Jira issue ${key} not found or not visible to you`);
  if (!ticket.assigneeAccountId || ticket.assigneeAccountId !== currentUserAccountId) {
    throw new ValidationError(`${key} isn't assigned to you — Tracewise only works on your own tickets`, {
      field: "ticketKey",
    });
  }
  return ticket;
};
