import type { ThemeChoice } from "../../shared/lib/theme.js";

export type PagePath = "/" | "/runs" | "/approvals" | "/projects" | "/settings";

/** `g` then a key (two-key sequence, like GitHub/Linear). */
export const GO_TO: Readonly<Record<string, { readonly path: PagePath; readonly label: string }>> = {
  o: { path: "/", label: "Overview" },
  r: { path: "/runs", label: "Runs" },
  a: { path: "/approvals", label: "Approvals" },
  p: { path: "/projects", label: "Projects" },
  s: { path: "/settings", label: "Settings" },
};

export const THEME_LABEL: Readonly<Record<ThemeChoice, string>> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

/** Shown in the `?` overlay. One list, so help never drifts from behaviour. */
export const SHORTCUT_HELP: readonly { readonly keys: readonly string[]; readonly does: string }[] = [
  { keys: ["⌘", "K"], does: "Command palette (Ctrl K elsewhere)" },
  { keys: ["N"], does: "New run" },
  ...Object.entries(GO_TO).map(([key, target]) => ({
    keys: ["G", key.toUpperCase()],
    does: `Go to ${target.label}`,
  })),
  { keys: ["?"], does: "Keyboard shortcuts" },
  { keys: ["Esc"], does: "Close a dialog or list" },
  { keys: ["Enter"], does: "Send a chat message (Shift Enter for a new line)" },
];

/** Typing into a field, or a modal is open: single-key shortcuts stay out of the way. */
export const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA"].includes(target.tagName) ||
    target.closest("dialog[open]") !== null);
