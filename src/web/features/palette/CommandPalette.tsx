import { useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactElement, type ReactNode, useId, useState } from "react";
import { openNewRun, setProjectFilter } from "../../app/ui-state.js";
import { useSignOut } from "../../shared/api/auth.js";
import { useProjects, useRuns } from "../../shared/api/queries.js";
import { leadAgent } from "../../shared/lib/agents.js";
import { cx } from "../../shared/lib/cx.js";
import { RUN_STATUS } from "../../shared/lib/status.js";
import { useStore } from "../../shared/lib/store.js";
import { THEME_CHOICES, setTheme } from "../../shared/lib/theme.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { Icon } from "../../shared/ui/Icon.js";
import type { IconName } from "../../shared/ui/icons.js";
import { runTitle } from "../runs/run-title.js";
import { closeOverlay, openOverlay, overlay } from "./palette-state.js";
import { GO_TO, SHORTCUT_HELP, THEME_LABEL } from "./shortcuts.js";

interface PaletteItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly hint?: string;
  readonly icon: ReactNode;
  readonly run: () => void;
}

const RECENT_RUNS = 20;
const MAX_RESULTS = 50;

const PAGE_ICONS: Readonly<Record<string, IconName>> = {
  o: "house",
  r: "messages-square",
  a: "list-checks",
  p: "folder",
  s: "settings",
};

/** Every word you type must appear in the label or hint. */
const matches = (item: PaletteItem, words: readonly string[]): boolean => {
  const haystack = `${item.label} ${item.hint ?? ""} ${item.group}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
};

const Palette = (): ReactElement => {
  const navigate = useNavigate();
  const runs = useRuns().data ?? [];
  const projects = useProjects().data ?? [];
  const signOut = useSignOut();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputId = useId();

  const done = (action: () => void) => () => {
    closeOverlay();
    action();
  };

  const items: PaletteItem[] = [
    {
      id: "new-run",
      group: "Actions",
      label: "New run",
      hint: "N",
      icon: <Icon name="plus" />,
      run: done(() => {
        openNewRun();
      }),
    },
    {
      id: "sign-out",
      group: "Actions",
      label: "Sign out",
      icon: <Icon name="log-out" />,
      run: done(() => {
        signOut.mutate(undefined);
      }),
    },
    {
      id: "shortcuts",
      group: "Actions",
      label: "Keyboard shortcuts",
      hint: "?",
      icon: <Icon name="keyboard" />,
      run: () => {
        openOverlay("shortcuts");
      },
    },
    ...Object.entries(GO_TO).map(([key, target]) => ({
      id: `go-${key}`,
      group: "Go to",
      label: target.label,
      hint: `G ${key.toUpperCase()}`,
      icon: <Icon name={PAGE_ICONS[key] ?? "house"} />,
      run: done(() => void navigate({ to: target.path })),
    })),
    ...THEME_CHOICES.map((choice) => ({
      id: `theme-${choice}`,
      group: "Theme",
      label: `${THEME_LABEL[choice]} theme`,
      icon: <Icon name={choice === "dark" ? "moon" : choice === "light" ? "sun" : "monitor"} />,
      run: done(() => {
        setTheme(choice);
      }),
    })),
    ...runs.slice(0, RECENT_RUNS).map((run) => ({
      id: `run-${run.id}`,
      group: "Runs",
      label: runTitle(run),
      hint: `${RUN_STATUS[run.status].label} · ${run.projectId}`,
      icon: <AgentIcon agent={leadAgent} size={18} status={RUN_STATUS[run.status].tone} />,
      run: done(
        () =>
          void navigate({ to: "/runs/$runId", params: { runId: run.id }, search: { tab: "conversation" } }),
      ),
    })),
    ...projects.map((project) => ({
      id: `project-${project.id}`,
      group: "Projects",
      label: project.name,
      hint: "Show only this project",
      icon: project.repos[0] ? <BrandLogo stack={project.repos[0].stack} /> : <Icon name="folder" />,
      run: done(() => {
        setProjectFilter(project.id);
      }),
    })),
  ];

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = (words.length === 0 ? items : items.filter((item) => matches(item, words))).slice(
    0,
    MAX_RESULTS,
  );
  const current = Math.min(active, Math.max(results.length - 1, 0));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const moves: Readonly<Record<string, () => number>> = {
      ArrowDown: () => (current + 1) % Math.max(results.length, 1),
      ArrowUp: () => (current - 1 + results.length) % Math.max(results.length, 1),
      Home: () => 0,
      End: () => Math.max(results.length - 1, 0),
    };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      setActive(move());
      document.getElementById(`${listId}-${move()}`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      results[current]?.run();
    }
  };

  return (
    <div className="palette">
      <div className="palette-search">
        <Icon name="search" className="muted" />
        <label htmlFor={inputId} className="visually-hidden">
          Search commands, runs and projects
        </label>
        <input
          id={inputId}
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? `${listId}-${current}` : undefined}
          data-autofocus
          placeholder="Search commands, runs, projects…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div id={listId} role="listbox" aria-label="Results" className="palette-list">
        {results.length === 0 ? <p className="muted palette-empty">Nothing matches “{query}”.</p> : null}
        {results.map((item, index) => (
          // Focus stays in the input (aria-activedescendant); clicks are a mouse convenience.
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
          <div
            key={item.id}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === current}
            className={cx("palette-item", index === current && "palette-item-active")}
            onPointerMove={() => {
              setActive(index);
            }}
            onClick={item.run}
          >
            {index === 0 || results[index - 1]?.group !== item.group ? (
              <span className="palette-group label">{item.group}</span>
            ) : null}
            <span className="palette-row">
              {item.icon}
              <span className="ellipsis grow">{item.label}</span>
              {item.hint ? <span className="palette-hint">{item.hint}</span> : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

const ShortcutList = (): ReactElement => (
  <table className="shortcut-table">
    <tbody>
      {SHORTCUT_HELP.map((shortcut) => (
        <tr key={shortcut.does}>
          <td>
            {shortcut.keys.map((key) => (
              <kbd key={key}>{key}</kbd>
            ))}
          </td>
          <td>{shortcut.does}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

/** ⌘K command palette and the `?` shortcuts list. */
export const KeyboardOverlays = (): ReactElement => {
  const open = useStore(overlay);
  return (
    <>
      <Dialog open={open === "palette"} onClose={closeOverlay} title="Command palette">
        <Palette />
      </Dialog>
      <Dialog open={open === "shortcuts"} onClose={closeOverlay} title="Keyboard shortcuts">
        <ShortcutList />
      </Dialog>
    </>
  );
};
