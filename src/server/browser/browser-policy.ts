import type { AppUrlDto } from "../../shared/schemas/project.js";
import type { EventSource } from "../domain/run/run-events.js";
import type { RunRequest } from "../domain/run/run-request.js";

const chrome = (tool: string): string => `mcp__claude-in-chrome__${tool}`;

/**
 * The Claude in Chrome tools a debugging session may hold. Reading tools run without asking; clicks, typing and
 * scripts go through the permission chain (allowed on local, approved on staging, refused on production), and
 * navigation is limited to the environment's own URLs (BrowserScopeHandler).
 */
export const CHROME_TOOLS: readonly string[] = [
  "tabs_context_mcp",
  "tabs_create_mcp",
  "tabs_close_mcp",
  "navigate",
  "read_page",
  "get_page_text",
  "find",
  "read_console_messages",
  "read_network_requests",
  "resize_window",
  "computer",
  "form_input",
  "javascript_tool",
].map(chrome);

/** Never granted: they could carry local files to a page, run your saved shortcuts, or move to another browser. */
export const CHROME_DENIED_TOOLS: readonly string[] = [
  "file_upload",
  "upload_image",
  "shortcuts_execute",
  "shortcuts_list",
  "switch_browser",
  "select_browser",
  "gif_creator",
].map(chrome);

/** What a session gets: the browser tools, the app URLs it may open, and other sites it may only look at. */
export interface BrowserAccess {
  readonly tools: readonly string[];
  readonly urls: readonly AppUrlDto[];
  readonly sites: readonly AppUrlDto[];
}

/**
 * Which sessions of a run get a browser (Strategy). The Mac uses Claude in Chrome (your Chrome and its logins); a
 * container build would plug in a headless browser here instead (PLAN §19).
 */
export interface BrowserPolicy {
  access(request: RunRequest, source: EventSource): BrowserAccess | null;
}

export const NO_BROWSER: BrowserPolicy = { access: () => null };

/**
 * Claude in Chrome for the sessions that need it: triage (a first look at the symptom) and the specialist working in a
 * frontend repo. Backend specialists don't get one, so a run opens one or two tab groups, not one per agent.
 */
export class ClaudeInChromePolicy implements BrowserPolicy {
  /** `enabled`: the Settings switch, read when each session starts. */
  constructor(private readonly enabled: () => boolean) {}

  access(request: RunRequest, source: EventSource): BrowserAccess | null {
    if (!this.enabled()) return null;
    const { urls, sites } = request.project.environment(request.environment);
    if (urls.length === 0 && sites.length === 0) return null;
    const needsBrowser =
      source.phase === "triage" ||
      ((source.phase === "repoInvestigation" || source.phase === "fix") &&
        source.repoId !== undefined &&
        request.project.repo(source.repoId).role === "frontend");
    return needsBrowser ? { tools: CHROME_TOOLS, urls, sites } : null;
  }
}
