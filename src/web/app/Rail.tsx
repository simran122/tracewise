import { APP_NAME } from "../../shared/constants.js";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { useClaudeStatus, usePendingApprovals, useProjects, useRuns } from "../shared/api/queries.js";
import { CLAUDE_STATE_VIEW } from "../shared/lib/claude.js";
import { cx } from "../shared/lib/cx.js";
import { leadAgent } from "../shared/lib/agents.js";
import { useStore } from "../shared/lib/store.js";
import { isLive } from "../shared/lib/status.js";
import { THEME_CHOICES, type ThemeChoice, setTheme, themeStore } from "../shared/lib/theme.js";
import { AgentIcon } from "../shared/ui/AgentIcon.js";
import { BrandLogo } from "../shared/ui/BrandLogo.js";
import { Button } from "../shared/ui/Button.js";
import { Icon } from "../shared/ui/Icon.js";
import type { IconName } from "../shared/ui/icons.js";
import { SegmentedControl } from "../shared/ui/SegmentedControl.js";
import { Select, type SelectOption } from "../shared/ui/Select.js";
import {
  ALL_PROJECTS,
  openNewRun,
  projectFilter,
  railCollapsed,
  setProjectFilter,
  toggleRail,
} from "./ui-state.js";

type NavBadge = "runs" | "approvals";

interface NavItem {
  readonly to: "/" | "/runs" | "/approvals" | "/my-work" | "/projects" | "/memory" | "/skills" | "/settings";
  readonly label: string;
  readonly icon: IconName;
  readonly badge?: NavBadge;
  readonly exact?: boolean;
}

/** Machines and Integrations join the rail in the phases that build them (PLAN §16). */
const NAV: readonly NavItem[] = [
  { to: "/", label: "Overview", icon: "house", exact: true },
  { to: "/runs", label: "Runs", icon: "messages-square", badge: "runs" },
  { to: "/approvals", label: "Approvals", icon: "list-checks", badge: "approvals" },
  { to: "/my-work", label: "My work", icon: "inbox" },
  { to: "/projects", label: "Projects", icon: "folder" },
  { to: "/memory", label: "Memory", icon: "brain" },
  { to: "/skills", label: "Skills", icon: "puzzle" },
  { to: "/settings", label: "Settings", icon: "settings" },
];

const THEME_LABELS: Readonly<Record<ThemeChoice, { readonly icon: IconName; readonly label: string }>> = {
  system: { icon: "monitor", label: "System" },
  light: { icon: "sun", label: "Light" },
  dark: { icon: "moon", label: "Dark" },
};

/** Claude Code's sign-in at a glance; opens Settings, where it can be checked again. */
const ClaudeChip = ({
  collapsed,
  onNavigate,
}: {
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}): ReactElement | null => {
  const { data: status } = useClaudeStatus();
  const navigate = useNavigate();
  if (!status) return null;
  const view = CLAUDE_STATE_VIEW[status.state];
  // A status that opens Settings, not a place in the app: a button, so it's never marked as the current page.
  return (
    <button
      type="button"
      className={cx("nav-link", "rail-claude", `rail-claude-${view.tone}`)}
      title={status.message}
      aria-label={collapsed ? view.label : undefined}
      onClick={() => {
        void navigate({ to: "/settings" });
        onNavigate();
      }}
    >
      <Icon name={view.icon} />
      <span className="grow rail-label">{view.label}</span>
    </button>
  );
};

export const Rail = ({ onNavigate }: { readonly onNavigate: () => void }): ReactElement => {
  const theme = useStore(themeStore);
  const collapsed = useStore(railCollapsed);
  const nextTheme = THEME_CHOICES[(THEME_CHOICES.indexOf(theme) + 1) % THEME_CHOICES.length] ?? "system";
  const filter = useStore(projectFilter);
  const projects = useProjects().data ?? [];
  const runs = useRuns().data ?? [];
  const pending = usePendingApprovals().data ?? [];
  const badges: Readonly<Record<NavBadge, number>> = {
    runs: runs.filter((run) => isLive(run.status)).length,
    approvals: pending.length,
  };

  const projectOptions: SelectOption<string>[] = [
    { value: ALL_PROJECTS, label: "All projects", hint: `${projects.length}` },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
      icon: project.repos[0] ? <BrandLogo stack={project.repos[0].stack} size={16} /> : undefined,
      hint: `${project.repos.length} repos`,
    })),
  ];

  return (
    <aside className="rail" aria-label="Main navigation">
      <div className="brand-mark">
        <span className="rail-brand-icon">
          <AgentIcon agent={leadAgent} size={20} />
        </span>
        <span className="rail-label grow">{APP_NAME}</span>
        <Button
          variant="ghost"
          size="sm"
          className="rail-toggle"
          icon={collapsed ? "panel-left-open" : "panel-left-close"}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          onClick={toggleRail}
        />
      </div>
      <div className="rail-project">
        <Select label="Project" options={projectOptions} value={filter} onChange={setProjectFilter} />
      </div>
      <Button
        variant="primary"
        icon="plus"
        aria-label="New run"
        title={collapsed ? "New run" : undefined}
        onClick={() => {
          openNewRun();
          onNavigate();
        }}
      >
        <span className="rail-label">New run</span>
      </Button>
      <nav className="nav">
        {NAV.map((item) => {
          const count = item.badge ? badges[item.badge] : 0;
          return (
            <Link
              key={item.to}
              to={item.to}
              className="nav-link"
              activeOptions={{ exact: item.exact ?? false }}
              activeProps={{ "aria-current": "page" }}
              onClick={onNavigate}
              title={collapsed ? item.label : undefined}
              // Labels are hidden when collapsed: name the link (and its count) explicitly.
              aria-label={
                collapsed
                  ? `${item.label}${count > 0 ? `, ${String(count)} ${item.badge === "approvals" ? "pending" : "live"}` : ""}`
                  : undefined
              }
            >
              <Icon name={item.icon} />
              <span className="grow rail-label">{item.label}</span>
              {count > 0 ? (
                <span className={item.badge === "approvals" ? "nav-badge nav-badge-warn" : "nav-badge"}>
                  {count}
                  <span className="visually-hidden">{item.badge === "approvals" ? " pending" : " live"}</span>
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
      <div className="rail-foot">
        <ClaudeChip collapsed={collapsed} onNavigate={onNavigate} />
        <Button
          variant="ghost"
          size="sm"
          className="rail-theme-compact"
          icon={THEME_LABELS[theme].icon}
          aria-label={`Theme: ${THEME_LABELS[theme].label}. Switch to ${THEME_LABELS[nextTheme].label}`}
          title={`Theme: ${THEME_LABELS[theme].label}`}
          onClick={() => {
            setTheme(nextTheme);
          }}
        />
        <SegmentedControl
          label="Theme"
          size="sm"
          options={THEME_CHOICES.map((choice) => ({
            value: choice,
            label: (
              <>
                <Icon name={THEME_LABELS[choice].icon} size={14} />
                {THEME_LABELS[choice].label}
              </>
            ),
          }))}
          value={theme}
          onChange={setTheme}
        />
      </div>
    </aside>
  );
};
