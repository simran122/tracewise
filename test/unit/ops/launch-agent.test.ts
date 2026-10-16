import { describe, expect, it } from "vitest";
import { LAUNCH_AGENT_LABEL, launchAgentPlist } from "../../../src/server/ops/launch-agent.js";

describe("launchAgentPlist", () => {
  it("starts at login, restarts when it stops, logs to the file, and escapes values", () => {
    const plist = launchAgentPlist({
      program: [
        "/usr/local/bin/node",
        "--import",
        "file:///repo/node_modules/tsx/esm",
        "/repo/src/server/main.ts",
      ],
      workingDirectory: "/Users/me/R&D <tools>",
      logFile: "/Users/me/.debug-agent/logs/server.log",
      environment: { PATH: "/usr/bin:/bin" },
    });
    expect(plist).toContain(`<key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<string>/Users/me/R&amp;D &lt;tools&gt;</string>");
    expect(plist).toContain("<key>PATH</key><string>/usr/bin:/bin</string>");
    expect(plist.match(/server\.log/g)).toHaveLength(2);
  });
});
