import { type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { z } from "zod";
import type { RunEventDto } from "../../../shared/schemas/events.js";
import { claudeStatusSchema } from "../../../shared/schemas/claude.js";
import { jiraConnectionSchema } from "../../../shared/schemas/jira.js";
import { InvalidationBatch } from "./invalidation-batch.js";
import { queryKeys } from "./keys.js";

const changeSchema = z.object({ runId: z.string(), type: z.string() });

type ChangeType = RunEventDto["type"];

/** What each kind of change makes stale (lookup map). */
const STALE: Readonly<Partial<Record<ChangeType, (runId: string) => readonly QueryKey[]>>> = {
  approvalRequested: () => [queryKeys.approvals()],
  approvalResolved: (runId) => [queryKeys.approvals(), queryKeys.run(runId)],
  jiraActionFinished: () => [queryKeys.approvals()],
  status: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
  rcaReady: (runId) => [queryKeys.runs(), queryKeys.run(runId), queryKeys.memory()],
  runFailed: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
  investigationStarted: (runId) => [queryKeys.run(runId)],
  investigationCompleted: (runId) => [queryKeys.run(runId)],
  investigationFailed: (runId) => [queryKeys.run(runId)],
  fixStarted: (runId) => [queryKeys.run(runId)],
  fixFinished: (runId) => [queryKeys.run(runId)],
  titled: (runId) => [queryKeys.runs(), queryKeys.run(runId)],
};

/**
 * Observer of the server's app-wide stream: lists refresh the moment something changes, with no polling.
 * After a reconnect ("ready" again: laptop woke, server restarted) it refreshes once, so nothing missed stays stale.
 * The first "ready" is skipped: the page fetched those lists a moment ago.
 */
export class AppStreamObserver {
  private readonly source: EventSource;
  private readonly stale: InvalidationBatch;
  private connectedBefore = false;

  constructor(private readonly client: QueryClient) {
    this.stale = new InvalidationBatch(client);
    this.source = new EventSource("/api/events");
    this.source.addEventListener("ready", this.onReady);
    this.source.addEventListener("change", this.onChange);
    this.source.addEventListener("claude", this.onClaude);
    this.source.addEventListener("jira", this.onJira);
  }

  close(): void {
    this.source.removeEventListener("ready", this.onReady);
    this.source.removeEventListener("change", this.onChange);
    this.source.removeEventListener("claude", this.onClaude);
    this.source.removeEventListener("jira", this.onJira);
    this.source.close();
    this.stale.dispose();
  }

  private readonly onReady = (): void => {
    if (this.connectedBefore)
      this.refresh([queryKeys.runs(), queryKeys.approvals(), queryKeys.claude, queryKeys.jiraConnection]);
    this.connectedBefore = true;
  };

  private readonly onChange = (message: MessageEvent<string>): void => {
    const parsed = changeSchema.safeParse(JSON.parse(message.data));
    if (!parsed.success) return;
    this.refresh(STALE[parsed.data.type as ChangeType]?.(parsed.data.runId) ?? []);
  };

  /** Claude Code signed in or out: the new status arrives whole, no refetch needed. */
  private readonly onClaude = (message: MessageEvent<string>): void => {
    const parsed = claudeStatusSchema.safeParse(JSON.parse(message.data));
    if (parsed.success) this.client.setQueryData(queryKeys.claude, parsed.data);
  };

  /** Jira connected (consent finished in another tab), failed, or disconnected: the status arrives whole. */
  private readonly onJira = (message: MessageEvent<string>): void => {
    const parsed = jiraConnectionSchema.safeParse(JSON.parse(message.data));
    if (parsed.success) this.client.setQueryData(queryKeys.jiraConnection, parsed.data);
  };

  private refresh(keys: readonly QueryKey[]): void {
    this.stale.add(keys);
  }
}

/** Mounted once in the signed-in shell. */
export const useAppStream = (): void => {
  const client = useQueryClient();
  useEffect(() => {
    const observer = new AppStreamObserver(client);
    return () => {
      observer.close();
    };
  }, [client]);
};
