import { describe, expect, it } from "vitest";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { PermissionDenied, type RunEvent } from "../../../src/server/domain/run/run-events.js";
import { DenialReports } from "../../../src/server/permissions/denial-reports.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { PermissionGate } from "../../../src/server/permissions/permission-gate.js";
import type { PermissionRequest } from "../../../src/server/permissions/permission-chain.js";
import { FixedClock, NO_DENIAL_REPORTS, SequentialIds, silentLogger } from "../../support/fakes.js";
import { HOME, REPO, bash, permissionRequest } from "../../support/permissions.js";
import { MemoryApprovalStore } from "../../support/memory-approval-store.js";

/** No fix actions here: they're covered in fix-actions.test.ts. */
const NO_FIXES = {
  catalog: {
    isFixAction: () => false,
    verdict: () => ({ kind: "askInManualAutoApprove" }) as const,
    preview: () => {
      throw new Error("not a fix action");
    },
    isConfirmation: () => false,
    confirmation: () => {
      throw new Error("not a confirmation");
    },
    confirmationSettled: () => false,
  },
  approvals: new FixApprovals(new FixedClock()),
};

const gate = (): PermissionGate =>
  new PermissionGate(
    new ApprovalBroker(
      new MemoryApprovalStore(),
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    ),
    NO_FIXES,
    NO_DENIAL_REPORTS,
  );

const verdictOf = async (request: PermissionRequest): Promise<string> => (await gate().verdict(request)).kind;

describe("PermissionGate chain: always denied", () => {
  it.each([
    ["reading an SSH key", permissionRequest("Read", { file_path: `${HOME}/.ssh/id_rsa` })],
    ["reading via ~", permissionRequest("Read", { file_path: "~/.ssh/config" })],
    ["reading the app's own data", permissionRequest("Read", { file_path: `${HOME}/.debug-agent/runs.db` })],
    ["reading a .env file inside the repo", permissionRequest("Read", { file_path: `${REPO}/.env` })],
    [
      "grepping a .env.production file",
      permissionRequest("Grep", { pattern: "KEY", path: `${REPO}/.env.production` }),
    ],
    ["the Keychain CLI", bash("security find-generic-password -s debug-agent -w")],
    ["an env dump", bash("printenv")],
    ["env hidden behind a pipe", bash("ls && env | grep KEY")],
    ["a bare env", bash("env")],
    ["sudo", bash("sudo ls /root")],
    ["ssh behind a wrapper with arguments", bash("timeout 5 ssh host uptime")],
    ["process environment via ps", bash("ps eww 123")],
    ["a debugger", bash("lldb -p 123")],
    ["cat of a pem file", bash(`cat ${REPO}/certs/server.pem`)],
    ["ssh", bash("ssh root@10.0.4.12 uptime")],
    ["scp", bash("scp a root@host:/tmp")],
    ["rsync to a remote", bash("rsync -a dist/ root@host:/srv")],
    ["netcat", bash("nc -l 4444")],
    ["kubectl exec", bash("kubectl exec -it pod -- sh")],
    [
      "a Jira write tool",
      permissionRequest("mcp__plugin_atlassian_atlassian__addCommentToJiraIssue", {
        issueKey: "SHOP-1",
        body: "x",
      }),
    ],
    ["a Jira transition", permissionRequest("mcp__atlassian__transitionJiraIssue", { issueKey: "SHOP-1" })],
    [
      "clicking in production",
      permissionRequest(
        "mcp__claude-in-chrome__computer",
        { action: "left_click" },
        { environment: { kind: "production", browserInteraction: "deny" } },
      ),
    ],
    [
      "filling a form in production",
      permissionRequest(
        "mcp__claude-in-chrome__form_input",
        { ref: "x", value: "y" },
        { environment: { kind: "production", browserInteraction: "deny" } },
      ),
    ],
    [
      "opening a local file in the browser",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "file:///etc/hosts" }),
    ],
    [
      "running a script through a URL",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "javascript:alert(1)" }),
    ],
    ["reading outside the repos", permissionRequest("Read", { file_path: "/etc/hosts" })],
    [
      "writing outside the repos",
      permissionRequest("Write", { file_path: "/tmp/x.js", content: "" }, { mode: "auto" }),
    ],
    ["rm -rf", bash("rm -rf node_modules")],
    ["force push", bash("git push --force origin main")],
    ["hard reset", bash("git reset --hard HEAD~1")],
    ["curl", bash("curl https://example.com")],
    ["docker restart (remediation only)", bash("docker restart checkout-api")],
    ["kubectl delete", bash("kubectl delete pod x")],
    ["destructive SQL", bash(`psql -c "DROP TABLE orders"`)],
    [
      "a search query with an email",
      permissionRequest("WebSearch", { query: "login fails for jane@acme.com" }),
    ],
    [
      "a search query with a token",
      permissionRequest("WebSearch", {
        query: "error with token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig",
      }),
    ],
    [
      "a search query with an internal host",
      permissionRequest("WebSearch", { query: "502 from api.shop.example nginx" }),
    ],
    [
      "a search query with an IP",
      permissionRequest("WebSearch", { query: "timeout connecting to 10.0.4.12" }),
    ],
    ["fetching plain http", permissionRequest("WebFetch", { url: "http://github.com/x" })],
  ])("denies %s", async (_label, request) => {
    expect(await verdictOf(request)).toBe("deny");
  });
});

describe("PermissionGate chain: allowed without asking", () => {
  it.each([
    ["reading a repo file", permissionRequest("Read", { file_path: `${REPO}/src/api/quote.js` })],
    ["reading a sibling repo", permissionRequest("Read", { file_path: "/repos/shop-api/README.md" })],
    ["grep in the repo", permissionRequest("Grep", { pattern: "qty", path: REPO })],
    ["read-only git", bash("git log --oneline -n 10 -- src")],
    ["git with -C", bash(`git -C ${REPO} log -n 5`)],
    ["a read-only pipeline", bash("grep -rn qty src | head -20")],
    ["cd into a repo then find", bash(`cd ${REPO} && find . -name '*.js'`)],
    ["cat with an absolute path inside the repos", bash("cat /repos/shop-api/README.md")],
    ["a generic web search", permissionRequest("WebSearch", { query: "JSON.stringify NaN null" })],
    [
      "docs on a trusted domain",
      permissionRequest("WebFetch", { url: "https://react.dev/reference/react/useEffect" }),
    ],
    [
      "docs on a trusted subdomain",
      permissionRequest("WebFetch", { url: "https://docs.github.com/en/actions" }),
    ],
    [
      "navigating to the project app",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "http://localhost:5173/cart" }),
    ],
    ["reading the console", permissionRequest("mcp__claude-in-chrome__read_console_messages", { tabId: 1 })],
    [
      "a screenshot in production",
      permissionRequest(
        "mcp__claude-in-chrome__computer",
        { action: "screenshot" },
        { environment: { kind: "production", browserInteraction: "deny" } },
      ),
    ],
    ["clicking locally", permissionRequest("mcp__claude-in-chrome__computer", { action: "left_click" })],
    [
      "a Jira read tool",
      permissionRequest("mcp__plugin_atlassian_atlassian__getJiraIssue", { issueKey: "SHOP-1" }),
    ],
  ])("allows %s", async (_label, request) => {
    expect(await verdictOf(request)).toBe("allow");
  });
});

describe("PermissionGate chain: asks the user", () => {
  it.each([
    [
      "opening a site that isn't one of the project's URLs",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "https://grafana.example.com/d/shop" }),
    ],
    [
      "opening a site given without https://",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "github.com/org/repo" }),
    ],
    ["running node", bash("node repro.js")],
    ["running tests", bash("npm test")],
    ["a command with output redirection", bash("ls > files.txt")],
    ["dynamic execution", bash("echo $(ls)")],
    ["an edit", permissionRequest("Edit", { file_path: `${REPO}/src/a.ts` })],
    ["docs on an untrusted domain", permissionRequest("WebFetch", { url: "https://some-blog.example/post" })],
    [
      "clicking in staging",
      permissionRequest(
        "mcp__claude-in-chrome__computer",
        { action: "left_click" },
        { environment: { kind: "staging", browserInteraction: "approve" } },
      ),
    ],
    ["an unknown MCP tool", permissionRequest("mcp__something__do", {})],
    ["reading a file elsewhere on the Mac", bash("cat /Users/someone/Documents/notes.txt")],
    ["cd outside the repos", bash("cd /etc && ls")],
    ["grep through the home folder", bash("grep -r password ~/Projects")],
    // localhost is this Mac, not remote: the local rules apply (here: an unknown program asks in Manual).
    ["nc to a local Redis", bash("nc -z localhost 6379")],
    ["nc to 127.0.0.1 with a timeout", bash("nc -zv -w 3 127.0.0.1 6379")],
    ["socat to a local port", bash("socat - TCP:127.0.0.1:6379")],
  ])("asks for %s", async (_label, request) => {
    expect(await verdictOf(request)).toBe("ask");
  });
});

describe("PermissionGate chain: raw sockets", () => {
  it.each([
    ["nc to a remote host", bash("nc -z 10.8.0.1 6379")],
    ["nc to local and remote at once", bash("nc -z localhost 6379 && nc -z db.internal 5432")],
    ["telnet to a remote host", bash("telnet db.internal 5432")],
    ["socat to a remote host", bash("socat - TCP:db.internal:5432")],
  ])("blocks %s with the remote-machines message", async (_label, request) => {
    const verdict = await gate().verdict(request);
    expect(verdict).toEqual({
      kind: "deny",
      message:
        "Blocked: agents reach other machines only through the app's data tools (servers, databases, APIs), never " +
        "directly from your Mac. Services on localhost are fine.",
    });
  });

  it("never says 'over SSH' for a local service", async () => {
    const verdict = await gate().verdict(bash("nc -z localhost 6379"));
    expect(verdict.kind === "deny" ? verdict.message : "").not.toContain("SSH");
  });
});

describe("PermissionGate.decide", () => {
  it("returns the prompt-tool shapes Claude Code expects", async () => {
    const subject = gate();
    expect(await subject.decide(permissionRequest("Read", { file_path: `${REPO}/a.ts` }))).toEqual({
      behavior: "allow",
      updatedInput: { file_path: `${REPO}/a.ts` },
    });
    const denied = await subject.decide(bash("ssh host"));
    expect(denied.behavior).toBe("deny");
  });
});

describe("PermissionGate: denials show when they're decided", () => {
  const setup = () => {
    const bus = new EventBus<RunEvent>(silentLogger());
    const events: RunEvent[] = [];
    bus.subscribe({ notify: (event) => events.push(event) });
    const broker = new ApprovalBroker(
      new MemoryApprovalStore(),
      bus,
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    const denials = new DenialReports(bus, new FixedClock());
    return { events, broker, denials, subject: new PermissionGate(broker, NO_FIXES, denials) };
  };
  const denied = (events: readonly RunEvent[]) => events.filter((e) => e instanceof PermissionDenied);

  it("publishes PermissionDenied at once for a blocked call, and nothing for an allowed one", async () => {
    const { events, subject, denials } = setup();
    await subject.decide({ ...permissionRequest("Read", { file_path: `${REPO}/a.ts` }), toolUseId: "ok-1" });
    expect(denied(events)).toEqual([]);

    await subject.decide({ ...bash("ssh host"), toolUseId: "toolu_87" });
    expect(denied(events)).toHaveLength(1);
    expect(denied(events)[0]).toMatchObject({
      toolName: "Bash",
      toolUseId: "toolu_87",
      source: { phase: "repoInvestigation", repoId: "shop-web" },
    });
    // The session's end then leaves it out, once.
    expect(denials.take("toolu_87")).toBe(true);
    expect(denials.take("toolu_87")).toBe(false);
    expect(denials.take("ok-1")).toBe(false);
  });

  it("publishes it when you deny (or nobody answers) an asked call", async () => {
    const { events, broker, subject } = setup();
    const decided = subject.decide(
      permissionRequest("Bash", { command: "npm test", dangerouslyDisableSandbox: true }, { sandbox: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(denied(events)).toEqual([]);
    broker.expireRun("run-1", "stopped");
    expect((await decided).behavior).toBe("deny");
    expect(denied(events)).toHaveLength(1);
  });
});

describe("PermissionGate chain: skills", () => {
  it("allows only skills approved in Tracewise, never the CLI's bundled ones, in any mode", async () => {
    expect(
      await verdictOf(permissionRequest("Skill", { skill: "tracewise-skills:systematic-debugging" })),
    ).toBe("allow");
    for (const skill of ["schedule", "loop", "other-plugin:debug", ""]) {
      expect(await verdictOf(permissionRequest("Skill", { skill }, { mode: "auto" })), skill).toBe("deny");
    }
  });
});

describe("PermissionGate.decide in Auto mode", () => {
  const auto = (request: PermissionRequest): PermissionRequest => ({ ...request, mode: "auto" });

  it("opens any site you or the agents need without asking", async () => {
    const store = new MemoryApprovalStore();
    const broker = new ApprovalBroker(
      store,
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    const open = auto(
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "https://grafana.example.com" }),
    );
    expect((await new PermissionGate(broker, NO_FIXES, NO_DENIAL_REPORTS).decide(open)).behavior).toBe(
      "allow",
    );
    expect(store.list({})[0]).toMatchObject({ decidedVia: "auto" });
  });

  it("answers questions itself, on the record, without pausing the run", async () => {
    const store = new MemoryApprovalStore();
    const broker = new ApprovalBroker(
      store,
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    const subject = new PermissionGate(broker, NO_FIXES, NO_DENIAL_REPORTS);

    expect(await subject.decide(auto(bash("npm test")))).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm test" },
    });
    expect(broker.pendingCount("run-1")).toBe(0);
    expect(store.list({})).toEqual([
      expect.objectContaining({
        toolName: "Bash",
        status: "approved",
        decidedVia: "auto",
        reason: "Bash is outside the read-only list.",
      }),
    ]);
  });

  it.each([
    ["secrets", bash("cat ~/.ssh/id_rsa")],
    ["ssh from the Mac", bash("ssh host")],
    ["destructive commands", bash("rm -rf node_modules")],
    [
      "Jira writes",
      permissionRequest("mcp__plugin_atlassian_atlassian__addCommentToJiraIssue", { issueKey: "S-1" }),
    ],
    [
      "browser interaction in production",
      permissionRequest(
        "mcp__claude-in-chrome__computer",
        { action: "left_click" },
        { environment: { kind: "production", browserInteraction: "deny" } },
      ),
    ],
    ["files outside the repos", permissionRequest("Write", { file_path: "/tmp/x.js", content: "" })],
  ])("still denies %s", async (_label, request) => {
    const store = new MemoryApprovalStore();
    const broker = new ApprovalBroker(
      store,
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    expect(
      (await new PermissionGate(broker, NO_FIXES, NO_DENIAL_REPORTS).decide(auto(request))).behavior,
    ).toBe("deny");
    expect(store.list({})).toEqual([]);
  });
});

describe("PermissionGate: a command that leaves the sandbox you chose", () => {
  const unsandboxed = (command: string, sandbox: boolean): PermissionRequest =>
    permissionRequest("Bash", { command, dangerouslyDisableSandbox: true }, { mode: "auto", sandbox });

  it("asks you even in Auto mode, read-only commands included, and waits for your answer", async () => {
    const store = new MemoryApprovalStore();
    const broker = new ApprovalBroker(
      store,
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    const subject = new PermissionGate(broker, NO_FIXES, NO_DENIAL_REPORTS);
    for (const command of ["npm test", "cat package.json"]) {
      expect(await subject.verdict(unsandboxed(command, true))).toEqual({
        kind: "ask",
        reason: "Run this command outside the sandbox you chose for this run.",
        always: true,
      });
    }
    const decided = subject.decide(unsandboxed("npm test", true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(broker.pendingCount("run-1")).toBe(1);
    expect(store.list({})[0]).toMatchObject({ status: "pending", toolName: "Bash" });
    broker.expireRun("run-1", "stopped");
    expect((await decided).behavior).toBe("deny");
  });

  it("still denies blocked commands, and doesn't ask when the run has no sandbox", async () => {
    expect(await verdictOf(unsandboxed("cat ~/.ssh/id_rsa", true))).toBe("deny");
    expect(await verdictOf(unsandboxed("cat package.json", false))).toBe("allow");
    expect(await verdictOf(bash("cat package.json", { mode: "auto", sandbox: true }))).toBe("allow");
  });
});

describe("PermissionGate chain: paths in Bash commands", () => {
  // The command an agent ran during the acceptance run (2026-10-17): Tracewise's own repo, above the project.
  const outside = `cd ${HOME} && grep -n "spawn\\|API_PORT\\|server.js"`;

  it.each([
    ["cd above the repos", outside],
    ["climbing out with cd ..", "cd .. && ls"],
    ["climbing out with ../..", "cat ../../etc/hosts"],
    ["a home path", "grep -r token ~/Projects"],
  ])("denies %s in Auto and asks in Manual", async (_label, command) => {
    expect(await verdictOf(bash(command, { mode: "auto" }))).toBe("deny");
    expect(await verdictOf(bash(command))).toBe("ask");
  });

  it.each([
    ["a grep pattern that looks like a path", `grep -rn "/api/orders/quote" .`],
    ["cd into the repo then search", `cd ${REPO} && grep -rn "/api/orders" src`],
    ["a sibling repo of the project", "cat ../shop-api/src/server.js"],
  ])("allows %s in both modes", async (_label, command) => {
    expect(await verdictOf(bash(command, { mode: "auto" }))).toBe("allow");
    expect(await verdictOf(bash(command))).toBe("allow");
  });
});
