import { describe, expect, it } from "vitest";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { LookOnlyTabs } from "../../../src/server/browser/look-only-tabs.js";
import type { RunEvent } from "../../../src/server/domain/run/run-events.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { PermissionGate } from "../../../src/server/permissions/permission-gate.js";
import type { PermissionRequest } from "../../../src/server/permissions/permission-chain.js";
import { FixedClock, SequentialIds, silentLogger } from "../../support/fakes.js";
import { HOME, REPO, bash, permissionRequest } from "../../support/permissions.js";
import { MemoryApprovalStore } from "../../support/memory-approval-store.js";

/** No fix actions here: they're covered in fix-actions.test.ts. */
const NO_FIXES = {
  catalog: {
    isFixAction: () => false,
    preview: () => {
      throw new Error("not a fix action");
    },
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
    new LookOnlyTabs(),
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
      "browsing outside the project URLs",
      permissionRequest("mcp__claude-in-chrome__navigate", { url: "https://mail.google.com" }),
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
  ])("asks for %s", async (_label, request) => {
    expect(await verdictOf(request)).toBe("ask");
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

describe("PermissionGate chain: look-only sites", () => {
  const chrome = (tool: string, input: Record<string, unknown>, mode: "manual" | "auto" = "manual") =>
    permissionRequest(`mcp__claude-in-chrome__${tool}`, input, { mode });
  const GRAFANA = "https://grafana.example.com/d/shop";
  const APP = "http://localhost:5173/cart";

  it("opens another site of the environment, and refuses any interaction on that tab, even locally and in Auto", async () => {
    const subject = gate();
    expect((await subject.verdict(chrome("navigate", { url: GRAFANA, tabId: 7 }))).kind).toBe("allow");
    for (const request of [
      chrome("computer", { action: "left_click", coordinate: [10, 10], tabId: 7 }),
      chrome("computer", { action: "type", text: "x", tabId: 7 }, "auto"),
      chrome("form_input", { ref: "ref_1", value: "x", tabId: 7 }),
      chrome("javascript_tool", { action: "javascript_exec", text: "1", tabId: 7 }),
    ]) {
      expect(await subject.verdict(request)).toMatchObject({
        kind: "deny",
        message: expect.stringMatching(/look-only/) as unknown,
      });
    }
    // Looking stays allowed on that tab, and other tabs are unaffected.
    expect((await subject.verdict(chrome("computer", { action: "screenshot", tabId: 7 }))).kind).toBe(
      "allow",
    );
    expect((await subject.verdict(chrome("read_console_messages", { tabId: 7 }))).kind).toBe("allow");
    expect(
      (await subject.verdict(chrome("computer", { action: "left_click", coordinate: [1, 1], tabId: 8 })))
        .kind,
    ).toBe("allow");
  });

  it("clears the mark when the tab opens an app URL, and keeps it through back/forward", async () => {
    const subject = gate();
    const click = chrome("computer", { action: "left_click", coordinate: [1, 1], tabId: 7 });
    await subject.verdict(chrome("navigate", { url: GRAFANA, tabId: 7 }));
    await subject.verdict(chrome("navigate", { url: APP, tabId: 7 }));
    expect((await subject.verdict(click)).kind).toBe("allow");
    // History may lead back to the look-only site.
    await subject.verdict(chrome("navigate", { url: "back", tabId: 7 }));
    expect((await subject.verdict(click)).kind).toBe("deny");
  });

  it("needs a named tab for a look-only site, and refuses sites that aren't listed", async () => {
    const subject = gate();
    expect(await subject.verdict(chrome("navigate", { url: GRAFANA }))).toMatchObject({
      kind: "deny",
      message: expect.stringMatching(/pass tabId/) as unknown,
    });
    expect(
      await subject.verdict(chrome("navigate", { url: "https://mail.google.com", tabId: 7 })),
    ).toMatchObject({
      kind: "deny",
      message: expect.stringMatching(/https:\/\/grafana\.example\.com \(look only\)/) as unknown,
    });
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

  it("answers questions itself, on the record, without pausing the run", async () => {
    const store = new MemoryApprovalStore();
    const broker = new ApprovalBroker(
      store,
      new EventBus<RunEvent>(silentLogger()),
      new SequentialIds(),
      new FixedClock(),
      60_000,
    );
    const subject = new PermissionGate(broker, NO_FIXES, new LookOnlyTabs());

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
      (await new PermissionGate(broker, NO_FIXES, new LookOnlyTabs()).decide(auto(request))).behavior,
    ).toBe("deny");
    expect(store.list({})).toEqual([]);
  });
});
