/**
 * macOS LaunchAgent for the server: starts at login, restarts if it stops, logs to a file.
 * Mac-only on purpose (PLAN §19): Docker uses compose `restart: unless-stopped` instead.
 */
export const LAUNCH_AGENT_LABEL = "com.debug-agent.server";

export interface LaunchAgentSpec {
  readonly program: readonly string[];
  readonly workingDirectory: string;
  readonly logFile: string;
  readonly environment: Readonly<Record<string, string>>;
}

const escapeXml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const string = (value: string): string => `<string>${escapeXml(value)}</string>`;

export const launchAgentPlist = (spec: LaunchAgentSpec): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
${spec.program.map((arg) => `    ${string(arg)}`).join("\n")}
  </array>
  <key>WorkingDirectory</key>${string(spec.workingDirectory)}
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(spec.environment)
  .map(([key, value]) => `    <key>${escapeXml(key)}</key>${string(value)}`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key>${string(spec.logFile)}
  <key>StandardErrorPath</key>${string(spec.logFile)}
</dict>
</plist>
`;
