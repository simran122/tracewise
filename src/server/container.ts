import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { AgentCatalog } from "./agents/agent-catalog.js";
import { PhasePromptFactory } from "./agents/phase-prompts.js";
import { APP_NAME } from "../shared/constants.js";
import { CommandBus } from "./application/command-bus.js";
import { type SecretStore, MacKeychain } from "./core/keychain.js";
import { ChunkedSecretStore } from "./core/chunked-secret-store.js";
import { MacUrlOpener, type UrlOpener } from "./core/url-opener.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DataSourceService } from "./data/data-source-service.js";
import { KmsService, kmsAllowHostTool, kmsFetchTool, kmsVerifyTool } from "./data/kms.js";
import { appCredentialsListTool, appLoginRecipeProposeTool, appRequestTool } from "./data/app-credentials.js";
import { AppLoginSessions } from "./data/app-logins.js";
import {
  DataToolService,
  dataSourcesListTool,
  memorySearchTool,
  skillSuggestTool,
} from "./data/data-tools.js";
import { GitHubSkillSource, type SkillSourceAdapter } from "./skills/github-skill-source.js";
import { SkillCatalog, SqliteSourceCache } from "./skills/skill-catalog.js";
import { FixApprovals } from "./data/fix-actions.js";
import { SshKeyService } from "./ssh/ssh-keys.js";
import { AgentControl } from "./application/agent-control.js";
import { RcaRevisions } from "./application/rca-revisions.js";
import { RunActivityTracker, RunStatusDigest } from "./application/run-status.js";
import {
  LaneControls,
  type LaneSignals,
  NO_LANES,
  NO_NOTES,
  type UnreadLeadNotes,
} from "./orchestrator/lane-controls.js";
import { FixMemory, FixMemoryIndexer, NO_FIX_MEMORY, type PastFixLookup } from "./memory/fix-memory.js";
import { type BrowserPolicy, ClaudeInChromePolicy, NO_BROWSER } from "./browser/browser-policy.js";
import { type SourceTester, connectorTools, testerFor } from "./data/connectors/connector.js";
import { ApiDocsStore } from "./data/api-docs.js";
import { apiConnector } from "./data/connectors/api.js";
import { corootConnector } from "./data/connectors/coroot.js";
import { mongodbConnector } from "./data/connectors/mongodb.js";
import { postgresConnector } from "./data/connectors/postgres.js";
import { redisConnector } from "./data/connectors/redis.js";
import { serverConnector } from "./data/connectors/server.js";
import { kubernetesConnector } from "./data/connectors/kubernetes.js";
import { RunConnections } from "./data/run-connections.js";
import { ConnectionTester } from "./data/connection-tester.js";
import { DataSourceStore } from "./persistence/data-source-store.js";
import { AuthService } from "./auth/auth-service.js";
import { type PasskeyCeremonies, SimpleWebAuthnCeremonies } from "./auth/passkey-ceremonies.js";
import { type PasswordHasher, ScryptPasswordHasher } from "./auth/password-hasher.js";
import { SignInThrottle } from "./auth/sign-in-throttle.js";
import { AccountStore } from "./persistence/account-store.js";
import { DebugAgentFacade } from "./application/debug-agent-facade.js";
import { SelfHealPlanner } from "./application/self-heal.js";
import { ProjectRemover } from "./application/project-remover.js";
import { LaunchdServiceController } from "./ops/service-control.js";
import { LeadChannel, LeadInbox } from "./application/lead-channel.js";
import { RunManager } from "./application/run-manager.js";
import { SandboxChoiceBroker } from "./application/sandbox-choice.js";
import { ClaudeAuthMonitor } from "./claude/claude-auth.js";
import { QuickClaudeTasks } from "./claude/quick-tasks.js";
import { IntegrationSession } from "./integrations/integration-session.js";
import {
  ClaudeJiraGateway,
  ConnectionAwareJiraGateway,
  JIRA_READ_TOOLS,
  jiraIntegrationResult,
} from "./integrations/jira-gateway.js";
import { JIRA_OAUTH_CALLBACK_PATH, KeychainOAuthProvider } from "./integrations/atlassian-oauth.js";
import { AtlassianMcpClient, type AtlassianTools } from "./integrations/atlassian-mcp-client.js";
import { AtlassianConnection } from "./integrations/atlassian-connection.js";
import { McpJiraGateway } from "./integrations/mcp-jira-gateway.js";
import { AtlassianMcpSession } from "./integrations/atlassian-mcp-session.js";
import { AtlassianJiraWriter, type JiraWriteTools } from "./integrations/jira-writer.js";
import { JiraDrafts } from "./jira-actions/jira-drafts.js";
import { JiraDraftObserver } from "./jira-actions/jira-draft-observer.js";
import { JiraActionExecutor } from "./jira-actions/jira-action-executor.js";
import { SqliteJiraActionStore } from "./persistence/jira-action-store.js";
import { JiraCommentRenderer } from "./reporting/jira-comment-renderer.js";
import type { RcaReport } from "../shared/schemas/rca.js";
import { ProjectCredentialService } from "./application/project-credentials.js";
import { BitbucketCredentialService } from "./integrations/bitbucket-credential.js";
import { toCliJsonSchema } from "./claude/json-schema.js";
import { RunTitleWriter } from "./application/run-titles.js";
import { LiveDrafts } from "./application/live-drafts.js";
import {
  ClaudeAuthWatchSessionRunner,
  LoggingSessionRunner,
  TimeoutSessionRunner,
  ToolCallLimitSessionRunner,
} from "./claude/session-runner-decorators.js";
import { ClaudeSessionRunner, type SessionRunner } from "./claude/session-runner.js";
import { type AppConfig, loadAppConfig } from "./core/config.js";
import { EventBus } from "./core/event-bus.js";
import { JsonLogger, type LogSink, type Logger } from "./core/logger.js";
import {
  type InteractiveProcessLauncher,
  NodeProcessLauncher,
  type ProcessLauncher,
} from "./core/process.js";
import { ClaudeLiveSession, type LiveSessionContext } from "./claude/live-session.js";
import type { SessionSpec } from "./claude/session-spec.js";
import { chatLease, LeadSessions } from "./application/lead-sessions.js";
import { type Clock, type IdGenerator, SystemClock, UuidGenerator } from "./core/system.js";
import { LeadTurnEnded, type RunEvent } from "./domain/run/run-events.js";
import { buildHttpApp } from "./http/app.js";
import { LiveStreams } from "./http/live-streams.js";
import { ProjectFileLoader } from "./infrastructure/project-file-loader.js";
import {
  type BridgeLaunch,
  GuardedSessionPolicy,
  RunWorkspaces,
} from "./orchestrator/guarded-session-policy.js";
import {
  type EvidenceCurator,
  NO_EVIDENCE,
  NO_SKILLS,
  type PinnedSkills,
  RunOrchestrator,
} from "./orchestrator/run-orchestrator.js";
import { FixOrchestrator } from "./orchestrator/fix-orchestrator.js";
import { GitRepoChanges } from "./fix/repo-changes.js";
import { type SandboxGate, noSandboxQuestion } from "./orchestrator/sandbox-gate.js";
import { type SourceGate, noSourceCheck } from "./orchestrator/source-gate.js";
import { SourceCheckBroker } from "./application/source-check.js";
import { SourceHealthLog } from "./data/source-health.js";
import { EvidenceLedger } from "./data/evidence-ledger.js";
import { ReadOnlyInvestigationPolicy, type SessionPolicy } from "./orchestrator/session-policy.js";
import { StructuredSessionExecutor } from "./orchestrator/structured-session.js";
import { ApprovalBroker, ApprovalDecisions } from "./permissions/approval-broker.js";
import { PermissionGate } from "./permissions/permission-gate.js";
import { DenialReports } from "./permissions/denial-reports.js";
import { PermissionSessionRegistry } from "./permissions/permission-sessions.js";
import { Database } from "./persistence/database.js";
import {
  AuditLog,
  HealthNoticeStore,
  ProjectStore,
  RunEventLog,
  RunStore,
  SettingsStore,
  SqliteApprovalStore,
} from "./persistence/stores.js";
import { type CrashSentinel, fileCrashSentinel } from "./core/crash-sentinel.js";
import { DEFAULT_SKILL_SOURCES } from "../shared/schemas/skills.js";
import { MarkdownRcaRenderer } from "./reporting/markdown-rca-renderer.js";

export interface ContainerOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly logSink: LogSink;
  /** Test seams. */
  readonly launcher?: ProcessLauncher & InteractiveProcessLauncher;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  readonly databasePath?: string;
  /** Cheap hashing and fake passkeys for tests; real scrypt and SimpleWebAuthn otherwise. */
  readonly passwordHasher?: PasswordHasher;
  readonly passkeys?: PasskeyCeremonies;
  /** Where credentials live: the macOS Keychain by default; a memory store in tests. */
  readonly secrets?: SecretStore;
  /** Built dashboard folder; defaults to dist/web. */
  readonly webRoot?: string;
  /** "Test connection" and the run pre-flight per kind: these replace the real connectors' testers of their kind. */
  readonly sourceTesters?: readonly SourceTester[];
  /** Where skills are found (PLAN §10c); GitHub by default. */
  readonly skillSource?: SkillSourceAdapter;
  /** Tracewise's own Atlassian login: OAuth HTTP (discovery, registration, tokens), the browser, the MCP reads. */
  readonly atlassian?: {
    readonly fetch?: FetchLike;
    readonly opener?: UrlOpener;
    readonly tools?: AtlassianTools;
    /** The approve-only Jira write path (PLAN §9.3). */
    readonly writer?: JiraWriteTools;
  };
}

interface Core {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly events: EventBus<RunEvent>;
  readonly sessions: SessionRunner;
  readonly claude: ClaudeAuthMonitor;
  readonly drafts: LiveDrafts;
  /** Denials the permission gate showed when it decided them: sessions leave them out at their end. */
  readonly denials: DenialReports;
  /** For live sessions (the Lead kept open between your messages). */
  readonly launcher: InteractiveProcessLauncher;
}

const buildCore = (options: ContainerOptions): Core => {
  const config = loadAppConfig(options.env);
  const logger = new JsonLogger(options.logSink, config.logLevel);
  const clock = options.clock ?? new SystemClock();
  const launcher = options.launcher ?? new NodeProcessLauncher();
  const claude = new ClaudeAuthMonitor(config, launcher, clock, logger, options.env);
  const drafts = new LiveDrafts();
  const events = new EventBus<RunEvent>(logger);
  const denials = new DenialReports(events, clock);
  const sessions: SessionRunner = new ClaudeAuthWatchSessionRunner(
    new LoggingSessionRunner(
      new TimeoutSessionRunner(
        new ToolCallLimitSessionRunner(
          new ClaudeSessionRunner(config, launcher, clock, logger, options.env, drafts, denials),
        ),
      ),
      logger,
    ),
    claude,
  );
  return {
    config,
    logger,
    clock,
    ids: options.ids ?? new UuidGenerator(),
    events,
    sessions,
    claude,
    drafts,
    denials,
    launcher,
  };
};

interface AgentParts {
  readonly prompts: PhasePromptFactory;
  readonly catalog: AgentCatalog;
  readonly structured: StructuredSessionExecutor;
}

const buildAgentParts = (core: Core): AgentParts => {
  const prompts = new PhasePromptFactory();
  return {
    prompts,
    catalog: new AgentCatalog(),
    structured: new StructuredSessionExecutor(core.sessions, prompts, core.config.structuredOutputRetries),
  };
};

const buildOrchestrator = (
  core: Core,
  policy: SessionPolicy,
  parts: AgentParts,
  gates: {
    readonly sandbox: SandboxGate;
    readonly sources: SourceGate;
    readonly ledger: EvidenceCurator;
    readonly lanes: LaneSignals;
    readonly notes: UnreadLeadNotes;
  },
  memory: PastFixLookup,
  browser: BrowserPolicy,
  skills: PinnedSkills,
): RunOrchestrator =>
  new RunOrchestrator({
    sandboxGate: gates.sandbox,
    sourceGate: gates.sources,
    ledger: gates.ledger,
    lanes: gates.lanes,
    notes: gates.notes,
    memory,
    browser,
    structured: parts.structured,
    catalog: parts.catalog,
    prompts: parts.prompts,
    policy,
    events: core.events,
    clock: core.clock,
    ids: core.ids,
    logger: core.logger,
    config: core.config,
    skills,
  });

// ------------------------------------------------------------------ CLI (no server, read-only)

export interface CliContainer {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly events: EventBus<RunEvent>;
  readonly orchestrator: RunOrchestrator;
  readonly projects: ProjectFileLoader;
  readonly markdown: MarkdownRcaRenderer;
}

/** Composition root for the CLI: investigation-only runs, no approvals. */
export const createContainer = (options: ContainerOptions): CliContainer => {
  const core = buildCore(options);
  return {
    config: core.config,
    logger: core.logger,
    events: core.events,
    orchestrator: buildOrchestrator(
      core,
      new ReadOnlyInvestigationPolicy(),
      buildAgentParts(core),
      {
        sandbox: noSandboxQuestion,
        sources: noSourceCheck,
        ledger: NO_EVIDENCE,
        lanes: NO_LANES,
        notes: NO_NOTES,
      },
      NO_FIX_MEMORY,
      NO_BROWSER,
      NO_SKILLS,
    ),
    projects: new ProjectFileLoader(),
    markdown: new MarkdownRcaRenderer(),
  };
};

// ------------------------------------------------------------------ server (approvals, SQLite, HTTP)

export interface ServerContainer {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly http: FastifyInstance;
  readonly facade: DebugAgentFacade;
  readonly runs: RunManager;
  readonly database: Database;
  readonly skills: SkillCatalog;
  /** Claude Code's sign-in (PLAN §10b). */
  readonly claude: ClaudeAuthMonitor;
  /** Finished runs' Leads kept open between your messages; closed on shutdown. */
  readonly leadSessions: LeadSessions;
  /** The warm Jira read session; closed on shutdown. */
  readonly jiraSession: IntegrationSession;
  /** The crash marker: disarm it on a clean shutdown so the next start doesn't report a crash. */
  readonly crashSentinel: CrashSentinel;
}

/** The approval bridge runs as `node --import tsx <bridge>`; both paths are absolute so any cwd works. */
const bridgeLaunch = (file: "approve-bridge.ts" | "data-bridge.ts"): BridgeLaunch => ({
  command: process.execPath,
  args: [
    "--import",
    import.meta.resolve("tsx/esm"),
    fileURLToPath(new URL(`../mcp/${file}`, import.meta.url)),
  ],
});

/** Keychain service name for every credential (kept from the plan; the product name changed later). */
const KEYCHAIN_SERVICE = "debug-agent";

/** Composition root for the server. The only place collaborators are instantiated; singletons live here. */
export const createServerContainer = (options: ContainerOptions): ServerContainer => {
  const core = buildCore(options);
  const { config, logger, clock, ids, events, claude, drafts } = core;
  const database = new Database(options.databasePath ?? join(config.homeDir, "runs.db"));

  const projects = new ProjectStore(database, clock);
  const runStore = new RunStore(database, clock);
  const healthNotices = new HealthNoticeStore(database, clock);
  const crashSentinel = fileCrashSentinel(config.homeDir);
  const approvalStore = new SqliteApprovalStore(database);
  const eventLog = new RunEventLog(database, clock);
  const memory = new FixMemory(database);
  const approvals = new ApprovalBroker(approvalStore, events, ids, clock, config.approvalTimeoutMs);
  const settings = new SettingsStore(database, {
    defaultModel: config.defaultModel === "sonnet" ? "sonnet" : "opus",
    defaultMode: "manual",
    effort: null,
    chatEffort: "low",
    chatModel: "sonnet",
    skillSources: [...DEFAULT_SKILL_SOURCES],
    sandboxByDefault: false,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    browser: "chrome",
  });
  const sandboxChoices = new SandboxChoiceBroker(
    runStore,
    () => settings.get().sandboxByDefault,
    events,
    clock,
  );
  // Source reachability (pre-flight + failures later in a run): data tools write it, the orchestrator reads it.
  const sourceHealth = new SourceHealthLog();
  // What each run already checked (data-source reads): repeats get the digest, the brief gets "Already checked".
  const ledger = new EvidenceLedger(clock, config.ledgerFreshMs);
  const sourceChecks = new SourceCheckBroker(
    { health: (projectId, environment, timeoutMs) => tester.health(projectId, environment, timeoutMs) },
    sourceHealth,
    events,
    clock,
    { probeTimeoutMs: config.sourceProbeTimeoutMs, autoContinueMs: config.sourceCheckAutoContinueMs },
  );
  const registry = new PermissionSessionRegistry();
  const workspaces = new RunWorkspaces();
  // One database connection per source per run, closed when the run ends (see RunManager cleanups below).
  const connections = new RunConnections(clock);
  const appLogins = new AppLoginSessions(clock);
  const fixApprovals = new FixApprovals(clock);
  const skills = new SkillCatalog(
    database,
    options.skillSource ?? new GitHubSkillSource(fetch, Date.now, new SqliteSourceCache(database)),
    () => settings.get().skillSources,
    join(config.homeDir, "skills"),
    clock,
  );
  const policy = new GuardedSessionPolicy(registry, workspaces, {
    bridge: bridgeLaunch("approve-bridge.ts"),
    dataBridge: bridgeLaunch("data-bridge.ts"),
    internalUrl: `http://127.0.0.1:${config.port}`,
    dataTools: () => dataTools.describe().map((tool) => tool.name),
    readOnlyDataTools: () => dataTools.readOnlyNames(),
    permissionUrl: `http://127.0.0.1:${config.port}/internal/permission`,
    trustedDocDomains: config.trustedDocDomains,
    approvalTimeoutMs: config.approvalTimeoutMs,
    skills,
  });
  const parts = buildAgentParts(core);
  const inbox = new LeadInbox();
  let lead: LeadChannel | null = null;
  // Each agent's own stop, and who is working on what (the Lead's status digest; never an agent's prompt).
  const lanes = new LaneControls();
  const tracker = new RunActivityTracker();
  const statusDigest = new RunStatusDigest(tracker, inbox, clock);
  const audit = new AuditLog(database, clock);
  const commands = new CommandBus(audit, logger);
  const openLiveSession = (spec: SessionSpec, context: LiveSessionContext): ClaudeLiveSession =>
    new ClaudeLiveSession(
      spec,
      {
        claudeBin: config.claudeBin,
        baseEnv: options.env,
        launcher: core.launcher,
        clock,
        logger,
        drafts: core.drafts,
        denials: core.denials,
      },
      context,
    );
  // Warm, read-only Jira session: reuses your Atlassian login, kept open so repeat fetches are fast (PLAN §10).
  const jiraSession = new IntegrationSession({
    open: openLiveSession,
    auth: claude,
    homeDir: config.homeDir,
    allowedTools: JIRA_READ_TOOLS,
    jsonSchema: toCliJsonSchema(jiraIntegrationResult),
  });
  const leadSessions = new LeadSessions({
    open: openLiveSession,
    release: (runId) => {
      registry.revokeLease(chatLease(runId));
      workspaces.release(chatLease(runId));
      // The chat after a run records its own checks; they go when its Lead closes (a live run keeps its ledger).
      if (!runs.isActive(runId)) ledger.forget(runId);
    },
    auth: claude,
    idleMs: config.leadIdleMs,
  });
  const browser = new ClaudeInChromePolicy(() => settings.get().browser === "chrome");
  const git = new GitRepoChanges();
  const runs = new RunManager(
    buildOrchestrator(
      core,
      policy,
      parts,
      { sandbox: sandboxChoices, sources: sourceChecks, ledger, lanes, notes: inbox },
      memory,
      browser,
      skills,
    ),
    new FixOrchestrator({
      structured: parts.structured,
      catalog: parts.catalog,
      prompts: parts.prompts,
      policy,
      browser,
      changes: git,
      events: core.events,
      clock: core.clock,
      logger: core.logger,
      config: core.config,
      lanes,
      notes: inbox,
    }),
    runStore,
    approvals,
    [
      (runId) => {
        registry.revokeLease(runId);
      },
      (runId) => {
        workspaces.release(runId);
      },
      (runId) => {
        lead?.forgetRun(runId);
      },
      (runId) => {
        void connections.releaseRun(runId);
      },
      (runId) => {
        appLogins.releaseRun(runId);
      },
      (runId) => {
        sourceHealth.forget(runId);
      },
      (runId) => {
        ledger.forget(runId);
      },
      (runId) => {
        lanes.forgetRun(runId);
        tracker.forget(runId);
      },
    ],
    events,
    clock,
    logger,
  );
  const agentControl = new AgentControl(commands, runs, lanes);
  lead = new LeadChannel(
    runs,
    inbox,
    parts.structured,
    leadSessions,
    parts.catalog,
    parts.prompts,
    policy,
    browser,
    ledger,
    statusDigest,
    agentControl,
    events,
    clock,
    logger,
    {
      questionsPerAgent: config.leadQuestionsPerAgent,
      sessionLimits: config.sessionLimits.rcaSynthesis,
      chatLimits: config.chatLimits,
      chatEffort: () => settings.get().chatEffort,
      chatModel: () => settings.get().chatModel,
    },
  );
  events.subscribe(eventLog);
  events.subscribe(runs);
  events.subscribe(tracker);
  // After RunManager: it saves the run's RCA on the same event, and the indexer reads it from there.
  events.subscribe(new FixMemoryIndexer(memory, logger));
  // Approve-only Jira writes (PLAN §9.3): drafts for Jira-triggered runs, after RunManager has saved the run.
  const jiraActions = new SqliteJiraActionStore(database, approvalStore, clock);
  const jiraDrafts = new JiraDrafts(jiraActions, events, ids, clock);
  const jiraComments = new JiraCommentRenderer();
  const renderJiraComment = (report: RcaReport): string => jiraComments.render(report);
  events.subscribe(
    new JiraDraftObserver({
      drafts: jiraDrafts,
      runs: runStore,
      renderComment: renderJiraComment,
    }),
  );
  const cutOffJira = jiraActions.failInterrupted(
    "Tracewise stopped while sending. Check the ticket, then Send again if it's missing.",
  );
  if (cutOffJira > 0) logger.warn("Marked interrupted Jira updates as failed", { count: cutOffJira });

  const interrupted = runStore.failInterrupted("The app stopped while this run was in progress.");
  if (interrupted > 0) logger.warn("Marked interrupted runs as failed", { count: interrupted });
  // A marker left behind means the previous run crashed (unhandled error, OOM, kill) rather than shutting down.
  const lastExit = crashSentinel.checkAndArm();
  if (lastExit.unclean) {
    const ranAt = lastExit.startedAt ? ` (started ${lastExit.startedAt})` : "";
    const runs =
      interrupted > 0
        ? ` ${String(interrupted)} in-progress run${interrupted === 1 ? "" : "s"} were marked failed.`
        : "";
    healthNotices.record(
      "crash",
      `Tracewise restarted after an unexpected shutdown${ranAt}.${runs} Run Self-heal to diagnose it.`,
    );
    logger.warn("Recovered from an unclean shutdown", { startedAt: lastExit.startedAt, interrupted });
  }
  // A Lead answer cut off by the app stopping would otherwise show "Thinking…" forever.
  for (const runId of eventLog.openLeadTurns())
    events.publish(new LeadTurnEnded(runId, clock.now(), { phase: "triage" }, "interrupted"));

  // `security -i` takes one ~4 KB line, so bigger values (OAuth tokens, kubeconfigs) are stored in chunks.
  const secrets = options.secrets ?? new ChunkedSecretStore(new MacKeychain(KEYCHAIN_SERVICE));
  // Tracewise's own Atlassian login: Jira reads go straight to Atlassian's MCP server, no model (PLAN §10).
  const atlassianServer = new URL(config.atlassianMcpUrl);
  const atlassianProvider = new KeychainOAuthProvider(
    secrets,
    { redirectUrl: `${config.dashboardOrigin}${JIRA_OAUTH_CALLBACK_PATH}` },
    clock,
  );
  // One session for reads and the write path (one refresh at a time); each wrapper keeps its own allowlist.
  const atlassianSession = new AtlassianMcpSession({
    serverUrl: atlassianServer,
    provider: atlassianProvider,
    fetch: options.atlassian?.fetch,
  });
  const atlassianTools = options.atlassian?.tools ?? new AtlassianMcpClient(atlassianSession);
  const jiraWriter = options.atlassian?.writer ?? new AtlassianJiraWriter(atlassianSession);
  const atlassian = new AtlassianConnection({
    provider: atlassianProvider,
    tools: atlassianTools,
    secrets,
    opener: options.atlassian?.opener ?? new MacUrlOpener(),
    serverUrl: atlassianServer,
    clock,
    logger,
    fetch: options.atlassian?.fetch,
  });
  const sshKeys = new SshKeyService(database, secrets, clock, config.sshDir);
  const apiDocs = new ApiDocsStore(database, clock);
  const dataSourceStore = new DataSourceStore(database);
  const dataSources = new DataSourceService(dataSourceStore, secrets, projects, clock, sshKeys, apiDocs);
  const kms = new KmsService(secrets, dataSourceStore, database, clock);
  const bitbucketCredentials = new BitbucketCredentialService(secrets);
  const projectCredentials = new ProjectCredentialService(database, secrets, clock);
  const api = apiConnector(apiDocs);
  const tester = new ConnectionTester(
    [
      testerFor(postgresConnector),
      testerFor(mongodbConnector),
      testerFor(redisConnector),
      testerFor(corootConnector),
      testerFor(serverConnector),
      testerFor(kubernetesConnector),
      testerFor(api),
      ...(options.sourceTesters ?? []),
    ],
    dataSources,
  );
  const dataTools = new DataToolService(
    [
      dataSourcesListTool,
      kmsVerifyTool(kms),
      kmsAllowHostTool(kms),
      kmsFetchTool(kms),
      appCredentialsListTool(projectCredentials),
      appRequestTool(projectCredentials, projects, appLogins),
      appLoginRecipeProposeTool(projectCredentials),
      memorySearchTool(memory),
      skillSuggestTool(skills),
      ...connectorTools(postgresConnector, connections),
      ...connectorTools(mongodbConnector, connections),
      ...connectorTools(redisConnector, connections),
      ...connectorTools(corootConnector, connections),
      ...connectorTools(serverConnector, connections),
      ...connectorTools(kubernetesConnector, connections),
      ...connectorTools(api, connections),
    ],
    dataSources,
    fixApprovals,
    audit,
    sourceHealth,
    ledger,
  );
  const directJira = new McpJiraGateway(atlassianTools);
  // The Lead's RCA corrections from chat: a pending "Update the RCA?" that replaces the stored RCA on your Approve.
  const rcaRevisions = new RcaRevisions(
    {
      rca: (runId) => runStore.get(runId)?.rca ?? null,
      repoIds: (runId) => {
        const stored = runStore.get(runId);
        return stored ? (projects.get(stored.projectId)?.repos.map((repo) => repo.id) ?? []) : null;
      },
      replaceRca: (runId, rca) => runStore.replaceRca(runId, rca),
      busy: (runId) => {
        const live = runs.activeRun(runId);
        if (!live) return null;
        return live.run.rca
          ? "A fix is running: approve this when it ends."
          : "The run is still working: approve this when it ends.";
      },
    },
    approvalStore,
    events,
    ids,
    clock,
  );
  const facade = new DebugAgentFacade({
    commands,
    runs,
    runStore,
    projects,
    approvals: new ApprovalDecisions(approvalStore, {
      tool: approvals,
      jiraComment: jiraDrafts,
      jiraTransition: jiraDrafts,
      rcaRevision: rcaRevisions,
    }),
    rcaRevisions,
    agents: agentControl,
    approvalStore,
    events: eventLog,
    gate: new PermissionGate(approvals, { catalog: dataTools, approvals: fixApprovals }, core.denials),
    sessions: registry,
    lead,
    settings,
    sandboxChoices,
    sourceChecks,
    repoStatus: git,
    claude,
    titles: new RunTitleWriter(
      new QuickClaudeTasks(parts.structured, config),
      runStore,
      events,
      clock,
      logger,
    ),
    markdown: new MarkdownRcaRenderer(),
    jira: new ConnectionAwareJiraGateway(directJira, new ClaudeJiraGateway(jiraSession, claude), () =>
      atlassian.isConnected(),
    ),
    atlassian,
    jiraWrites: {
      drafts: jiraDrafts,
      executor: new JiraActionExecutor({
        records: jiraActions,
        connection: atlassian,
        jira: directJira,
        site: () => atlassianTools.site(),
        writer: jiraWriter,
        events,
        clock,
      }),
      direct: directJira,
      renderComment: renderJiraComment,
    },
    bitbucketCredentials,
    projectCredentials,
    leadSessions,
    healthNotices,
    selfHeal: new SelfHealPlanner(
      projects,
      config.selfRepoPath,
      join(config.homeDir, "logs", "server.log"),
      config.dashboardOrigin,
    ),
    service: new LaunchdServiceController(config.selfRepoPath, process.getuid?.() ?? 0),
    projectRemover: new ProjectRemover({
      projects,
      runStore,
      runs,
      dataSources,
      dataSourceStore,
      kms,
      credentials: projectCredentials,
      leadSessions,
      events: eventLog,
      logger,
    }),
    logger,
  });
  const dashboard = config.dashboardOrigin;
  const devServer = "http://localhost:5173";
  const auth = new AuthService(
    new AccountStore(database),
    options.passwordHasher ?? new ScryptPasswordHasher(),
    options.passkeys ??
      new SimpleWebAuthnCeremonies({
        rpId: new URL(dashboard).hostname,
        rpName: APP_NAME,
        origins: [dashboard, devServer],
      }),
    new SignInThrottle(clock),
    clock,
  );
  const http = buildHttpApp({
    facade,
    memory,
    sshKeys,
    skills,
    claude,
    live: new LiveStreams({
      eventsSince: (runId, after) => facade.eventsSince(runId, after),
      subscribeEvents: (listener) => facade.subscribeEvents(listener),
      subscribeDrafts: (listener) => drafts.subscribe(listener),
      subscribeClaude: (listener) => claude.subscribe(listener),
      subscribeJiraConnection: (listener) => facade.subscribeJiraConnection(listener),
    }),
    data: { sources: dataSources, tools: dataTools, tester, sessions: registry, commands, kms, apiDocs },
    auth,
    canonicalOrigin: dashboard,
    allowedOrigins: [`http://127.0.0.1:${config.port}`, dashboard, devServer],
    logger,
    webRoot: options.webRoot ?? fileURLToPath(new URL("../../dist/web", import.meta.url)),
  });
  return {
    config,
    logger,
    http,
    facade,
    runs,
    database,
    skills,
    claude,
    leadSessions,
    jiraSession,
    crashSentinel,
  };
};
