import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Database } from "../../../src/server/persistence/database.js";
import { DataSourceStore, type StoredDataSource } from "../../../src/server/persistence/data-source-store.js";
import {
  HealthNoticeStore,
  RunEventLog,
  RunStore,
  SettingsStore,
  SqliteApprovalStore,
  ProjectStore,
} from "../../../src/server/persistence/stores.js";
import { RepoInvestigation } from "../../../src/server/domain/run/repo-investigation.js";
import {
  AgentText,
  LeadTurnEnded,
  LeadTurnStarted,
  RunStatusChanged,
} from "../../../src/server/domain/run/run-events.js";
import { Run } from "../../../src/server/domain/run/run.js";
import { Approval } from "../../../src/server/domain/approval/approval.js";
import { FixedClock } from "../../support/fakes.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { ProjectCredentialService } from "../../../src/server/application/project-credentials.js";
import type { AppSettings } from "../../../src/shared/schemas/settings.js";
import {
  sampleFindings,
  sampleProject,
  sampleRca,
  sampleRequest,
  sampleTriagePlan,
} from "../../support/samples.js";

const setup = () => {
  const db = new Database(":memory:");
  const clock = new FixedClock();
  return { db, clock };
};

describe("Database", () => {
  it("applies migrations once and is reusable", () => {
    const { db } = setup();
    expect(() => {
      db.run("INSERT INTO settings (key, value_json) VALUES ('a', '1')");
    }).not.toThrow();
  });
});

describe("migration 3: app URLs belong to the project", () => {
  it("moves repo URLs to labelled project URLs and keeps projects loadable", () => {
    const path = join(mkdtempSync(join(tmpdir(), "dbg-mig-")), "runs.db");
    const legacy = {
      ...sampleProject().toDto(),
      environments: [
        {
          kind: "local",
          access: "readWrite",
          deployments: [
            { repoId: "shop-web", url: "http://localhost:5173" },
            { repoId: "shop-api", url: "http://localhost:3000" },
          ],
        },
      ],
    };
    const first = new Database(path);
    first.run(
      "INSERT INTO projects (id, name, definition_json, updated_at) VALUES ('sample-shop', 'Sample Shop', :json, 'now')",
      {
        json: JSON.stringify(legacy),
      },
    );
    first.run("DELETE FROM schema_migrations WHERE version = 3");
    first.close();

    const migrated = new Database(path);
    const project = new ProjectStore(migrated, new FixedClock()).get("sample-shop");
    expect(project?.environment("local").urls).toEqual([
      { label: "Web app", url: "http://localhost:5173" },
      { label: "API", url: "http://localhost:3000" },
    ]);
    migrated.close();
  });
});

describe("migration 24: the Jira status map is no longer a setting", () => {
  it("drops it from saved settings, so they still load", () => {
    const path = join(mkdtempSync(join(tmpdir(), "dbg-mig-")), "runs.db");
    const first = new Database(path);
    first.run("INSERT INTO settings (key, value_json) VALUES ('app', :json)", {
      json: JSON.stringify({
        defaultModel: "sonnet",
        defaultMode: "manual",
        sandboxByDefault: true,
        timeZone: "UTC",
        jiraStatusMap: { runStarted: "In Progress", runSucceeded: null },
      }),
    });
    first.run("DELETE FROM schema_migrations WHERE version = 24");
    first.close();

    const migrated = new Database(path);
    const settings = new SettingsStore(migrated, {} as AppSettings).get();
    expect(settings).toMatchObject({ defaultModel: "sonnet", timeZone: "UTC" });
    expect(settings).not.toHaveProperty("jiraStatusMap");
    migrated.close();
  });
});

describe("migration 25: login recipes on app credentials", () => {
  it("adds an empty login recipe to existing credentials, which then saves and clears one", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "dbg-mig-")), "runs.db");
    const first = new Database(path);
    const credentials = new ProjectCredentialService(first, new MemorySecretStore(), new FixedClock());
    await credentials.add("shop", {
      kind: "login",
      environment: "staging",
      label: "Admin",
      username: "admin@shop.test",
      password: "pw-123456",
    });
    // Back to the shape before migration 25.
    first.run("ALTER TABLE project_credentials DROP COLUMN login_json");
    first.run("DELETE FROM schema_migrations WHERE version = 25");
    first.close();

    const migrated = new Database(path);
    const after = new ProjectCredentialService(migrated, new MemorySecretStore(), new FixedClock());
    expect(after.list("shop")).toEqual([
      expect.not.objectContaining({ login: expect.anything() as unknown }),
    ]);
    const recipe = {
      method: "POST",
      path: "/v1/auth/login",
      usernameField: "email",
      passwordField: "password",
      tokenPath: "data.accessToken",
      sendAs: { in: "header", name: "Authorization", prefix: "Bearer" },
    } as const;
    expect(after.saveLoginRecipe("shop", "staging-admin", recipe).login).toEqual(recipe);
    expect(after.list("shop")[0]?.login).toEqual(recipe);
    expect(after.saveLoginRecipe("shop", "staging-admin", null).login).toBeUndefined();
    migrated.close();
  });
});

describe("migration 26: a network note on data sources", () => {
  it("keeps existing sources (no note), which then save and load one", () => {
    const path = join(mkdtempSync(join(tmpdir(), "dbg-mig-")), "runs.db");
    const first = new Database(path);
    const source: StoredDataSource = {
      projectId: "parallel",
      environment: "dev",
      id: "parallel-dev",
      name: "Parallel Dev",
      config: {
        kind: "server",
        settings: {
          host: "10.8.0.1",
          port: 22,
          username: "deploy",
          sshKeyId: null,
          maskPii: true,
          piiFields: [],
        },
      },
      hostKey: null,
      networkHint: null,
    };
    new DataSourceStore(first).save(source, new Date());
    // Back to the shape before migration 26.
    first.run("ALTER TABLE data_sources DROP COLUMN network_hint");
    first.run("DELETE FROM schema_migrations WHERE version = 26");
    first.close();

    const migrated = new Database(path);
    const store = new DataSourceStore(migrated);
    expect(store.get("parallel", "dev", "parallel-dev")).toMatchObject({
      name: "Parallel Dev",
      networkHint: null,
    });
    store.save({ ...source, networkHint: "Needs WireGuard" }, new Date());
    expect(store.get("parallel", "dev", "parallel-dev")?.networkHint).toBe("Needs WireGuard");
    migrated.close();
  });
});

describe("ProjectStore", () => {
  it("saves, lists and loads projects", () => {
    const { db, clock } = setup();
    const store = new ProjectStore(db, clock);
    store.save(sampleProject().toDto());
    store.save(sampleProject().toDto());
    expect(store.list()).toHaveLength(1);
    expect(store.get("sample-shop")?.primaryRepo.id).toBe("shop-web");
    expect(store.get("ghost")).toBeNull();
  });
});

describe("RunStore", () => {
  it("round-trips a full run snapshot with investigations, triage and RCA", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-1", sampleRequest(), clock.now());
    store.save(run);
    expect(store.get("run-1")).toMatchObject({ status: "queued", rca: null, investigations: [] });

    run.startTriage();
    run.recordTriage(sampleTriagePlan(), "triage-session");
    const investigation = new RepoInvestigation(
      "shop-web",
      "dbg-frontend-debugger",
      "focus",
      "/repos/shop-web",
    );
    run.beginInvestigation([investigation]);
    investigation.start();
    investigation.complete(sampleFindings("shop-web", "dbg-frontend-debugger"));
    run.beginSynthesis();
    run.succeed(sampleRca());
    store.save(run);

    const detail = store.get("run-1");
    expect(detail).toMatchObject({ status: "succeeded", mode: "manual", sandbox: false });
    expect(detail?.title).toBe(sampleRca().title);
    expect(detail?.triage?.assignments).toHaveLength(2);
    expect(detail?.investigations[0]).toMatchObject({ repoId: "shop-web", status: "completed" });
    expect(store.list({ projectId: "sample-shop" })).toHaveLength(1);
  });

  it("restores a finished run with its Lead session, brief, RCA and findings", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-3", sampleRequest(), clock.now());
    run.startTriage();
    run.recordTriage(sampleTriagePlan(), "triage-session");
    const investigation = new RepoInvestigation(
      "shop-web",
      "dbg-frontend-debugger",
      "focus",
      "/repos/shop-web",
    );
    run.beginInvestigation([investigation]);
    investigation.start();
    investigation.complete(sampleFindings("shop-web", "dbg-frontend-debugger"));
    run.beginSynthesis();
    run.succeed(sampleRca());
    run.recordChatSession("chat-session");
    store.save(run);

    const restored = store.restore("run-3", sampleProject());
    expect(restored?.status).toBe("succeeded");
    expect(restored?.triageSessionId).toBe("triage-session");
    // Your chat with the Lead is its own, compact session, kept apart from the investigation.
    expect(restored?.chatSessionId).toBe("chat-session");
    expect(restored?.brief?.toDto()).toEqual(run.brief?.toDto());
    expect(restored?.rca?.title).toBe(sampleRca().title);
    expect(restored?.investigations[0]?.findings).toEqual(investigation.findings);
    expect(store.restore("ghost", sampleProject())).toBeNull();
  });

  it("refuses to restore a run that is still active", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-4", sampleRequest(), clock.now());
    run.startTriage();
    store.save(run);
    expect(() => store.restore("run-4", sampleProject())).toThrow(/Only finished runs/);
  });

  it("marks runs interrupted by a restart as failed", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-2", sampleRequest(), clock.now());
    run.startTriage();
    store.save(run);
    expect(store.failInterrupted("restarted")).toBe(1);
    expect(store.get("run-2")).toMatchObject({ status: "failed", failure: "restarted" });
  });

  it("deletes a run with its events and leaves other runs alone", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const kept = new Run("keep", sampleRequest(), clock.now());
    const gone = new Run("gone", sampleRequest(), clock.now());
    gone.startTriage();
    store.save(kept);
    store.save(gone);
    db.run(
      "INSERT INTO run_events (run_id, seq, type, payload_json, created_at) VALUES (:id, 1, 't', '{}', :at)",
      { id: "gone", at: clock.now().toISOString() },
    );

    expect(store.delete("gone")).toBe(true);
    expect(store.get("gone")).toBeNull();
    expect(
      db.get("SELECT COUNT(*) AS n FROM run_events WHERE run_id = :id", countRow, { id: "gone" })?.n,
    ).toBe(0);
    expect(store.get("keep")).not.toBeNull();
    // A run that isn't there deletes to false.
    expect(store.delete("ghost")).toBe(false);
  });
});

const countRow = z.object({ n: z.number() });

describe("SettingsStore", () => {
  it("returns defaults until saved, then the saved settings", () => {
    const { db } = setup();
    const defaults: AppSettings = {
      defaultModel: "opus",
      defaultMode: "manual",
      effort: null,
      chatEffort: "low",
      chatModel: "sonnet",
      sandboxByDefault: false,
      skillSources: ["anthropics/skills"],
      timeZone: "UTC",
      browser: "chrome",
    };
    const store = new SettingsStore(db, defaults);
    expect(store.get()).toEqual(defaults);
    store.save({ ...defaults, timeZone: "Asia/Kolkata" });
    store.save({ ...defaults, timeZone: "Europe/London" });
    expect(store.get()).toEqual({ ...defaults, timeZone: "Europe/London" });

    // Settings saved before the browser switch existed load with Claude in Chrome on.
    db.run("UPDATE settings SET value_json = :v WHERE key = 'app'", {
      v: JSON.stringify({
        defaultModel: "sonnet",
        defaultMode: "manual",
        sandboxByDefault: true,
        timeZone: "UTC",
      }),
    });
    expect(store.get()).toMatchObject({ defaultModel: "sonnet", browser: "chrome" });
  });
});

describe("RunEventLog", () => {
  it("assigns per-run sequence numbers, replays after a cursor, and notifies live listeners", () => {
    const { db, clock } = setup();
    const log = new RunEventLog(db, clock);
    const live: number[] = [];
    const unsubscribe = log.subscribe((stored) => live.push(stored.seq));

    log.notify(new RunStatusChanged("run-1", clock.now(), { phase: "run" }, "triage"));
    log.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "reading"));
    log.notify(new AgentText("run-2", clock.now(), { phase: "triage" }, "other run"));
    unsubscribe();
    log.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "after unsubscribe"));

    expect(live).toEqual([1, 2, 1]);
    expect(log.since("run-1", 0).map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(log.since("run-1", 2).map((s) => s.event.type)).toEqual(["agentText"]);
    expect(new RunEventLog(db, clock).since("run-1", 0)).toHaveLength(3);
  });

  it("continues numbering after a restart", () => {
    const { db, clock } = setup();
    new RunEventLog(db, clock).notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "a"));
    const restarted = new RunEventLog(db, clock);
    restarted.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "b"));
    expect(restarted.since("run-1", 0).map((s) => s.seq)).toEqual([1, 2]);
  });

  it("finds the Lead answers left open (the app stopped mid-answer), so they can be closed at start-up", () => {
    const { db, clock } = setup();
    const log = new RunEventLog(db, clock);
    const lead = { phase: "run" } as const;
    log.notify(new LeadTurnStarted("open", clock.now(), lead));
    log.notify(new LeadTurnStarted("closed", clock.now(), lead));
    log.notify(new LeadTurnEnded("closed", clock.now(), lead, "answered"));
    log.notify(new LeadTurnStarted("reopened", clock.now(), lead));
    log.notify(new LeadTurnEnded("reopened", clock.now(), lead, "answered"));
    log.notify(new LeadTurnStarted("reopened", clock.now(), lead));
    expect(log.openLeadTurns().sort()).toEqual(["open", "reopened"]);
  });
});

describe("SqliteApprovalStore", () => {
  it("saves and filters approvals", () => {
    const { db, clock } = setup();
    const store = new SqliteApprovalStore(db);
    const approval = new Approval(
      "a1",
      "run-1",
      "tool",
      { phase: "triage" },
      "Bash",
      { command: "npm test" },
      "why",
      clock.now(),
    );
    store.save(approval.snapshot());
    expect(store.list({ status: "pending" })).toHaveLength(1);
    approval.decide("approved", "dashboard", null, clock.now());
    store.save(approval.snapshot());
    expect(store.list({ status: "pending" })).toHaveLength(0);
    expect(store.list({ runId: "run-1" })[0]).toMatchObject({ status: "approved", decidedVia: "dashboard" });
  });
});

describe("HealthNoticeStore", () => {
  it("records, lists active, and dismisses notices", () => {
    const { db, clock } = setup();
    const store = new HealthNoticeStore(db, clock);
    expect(store.active()).toHaveLength(0);
    store.record("crash", "Tracewise restarted after an unexpected shutdown.");
    const active = store.active();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ kind: "crash" });
    store.dismiss(active[0]?.id ?? 0);
    expect(store.active()).toHaveLength(0);
  });
});
