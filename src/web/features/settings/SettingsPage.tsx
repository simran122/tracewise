import type { ReactElement } from "react";
import { Setting } from "./Setting.js";
import { SshKeysPanel } from "./SshKeysPanel.js";
import { ApiNotesPanel } from "./ApiNotesPanel.js";
import { BitbucketPanel } from "./BitbucketPanel.js";
import { JiraPanel } from "./JiraPanel.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";
import { AccountPanel } from "./AccountPanel.js";
import { ClaudePanel } from "./ClaudePanel.js";
import { EFFORT_LEVELS, RUN_MODES } from "../../../shared/constants.js";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { errorText } from "../../shared/api/http.js";
import { useSaveSettings, useSettings } from "../../shared/api/queries.js";
import { useStore } from "../../shared/lib/store.js";
import { THEME_CHOICES, setTheme, themeStore } from "../../shared/lib/theme.js";
import { Icon } from "../../shared/ui/Icon.js";
import { PageHeader, Panel } from "../../shared/ui/Panel.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Select, type SelectOption } from "../../shared/ui/Select.js";
import { Switch } from "../../shared/ui/Switch.js";
import { TagInput } from "../../shared/ui/TagInput.js";
import { skillSourceSchema } from "../../../shared/schemas/skills.js";
import type { EffortLevel } from "../../../shared/constants.js";
import { DEFAULT_EFFORT, EFFORT_LABELS, MODE_HELP, MODE_LABELS } from "../../shared/lib/run-modes.js";

const EFFORT_OPTIONS: readonly SelectOption<string>[] = [
  { value: DEFAULT_EFFORT, label: "Default" },
  ...EFFORT_LEVELS.map((level) => ({ value: level, label: EFFORT_LABELS[level] })),
];

const isEffort = (value: string): value is EffortLevel =>
  (EFFORT_LEVELS as readonly string[]).includes(value);

const zoneOption = (zone: string): SelectOption<string> => ({
  value: zone,
  label: zone.replaceAll("_", " "),
});

const CANONICAL_ZONES = Intl.supportedValuesOf("timeZone");

/** The runtime lists canonical names only (e.g. Asia/Calcutta); a saved alias such as Asia/Kolkata must still show. */
const timeZoneOptions = (current: string): SelectOption<string>[] =>
  (CANONICAL_ZONES.includes(current) ? CANONICAL_ZONES : [current, ...CANONICAL_ZONES]).map(zoneOption);

export const SettingsPage = (): ReactElement => {
  const { data: settings } = useSettings();
  const save = useSaveSettings();
  const theme = useStore(themeStore);
  const [note, setNote] = useNote();
  const noteFor = (key: keyof AppSettings) => (note?.key === key ? note : null);

  const update = <K extends keyof AppSettings>(key: K, value: AppSettings[K]): void => {
    if (!settings) return;
    save.mutate(
      { ...settings, [key]: value },
      {
        onSuccess: () => {
          setNote({ key, tone: "ok", text: "Saved" });
        },
        onError: (error) => {
          setNote({ key, tone: "err", text: errorText(error) });
        },
      },
    );
  };

  return (
    <>
      <PageHeader title="Settings" subtitle="Defaults for new runs and the look of the app." />
      <div className="page-body">
        <div className="settings">
          <ClaudePanel />
          <AccountPanel />
          <SshKeysPanel />
          <JiraPanel />
          <BitbucketPanel />
          <ApiNotesPanel />
          <Panel title="New runs" className="settings-group">
            {settings ? (
              <>
                <Setting
                  title="Default model"
                  help="Opus gives the deepest analysis; Sonnet is faster."
                  note={noteFor("defaultModel")}
                >
                  {(labelId) => (
                    <SegmentedControl
                      label={{ labelledBy: labelId }}
                      options={[
                        { value: "opus", label: "Opus" },
                        { value: "sonnet", label: "Sonnet" },
                      ]}
                      value={settings.defaultModel}
                      onChange={(value) => {
                        update("defaultModel", value);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Default mode"
                  note={noteFor("defaultMode")}
                  help={MODE_HELP[settings.defaultMode]}
                >
                  {(labelId) => (
                    <SegmentedControl
                      label={{ labelledBy: labelId }}
                      options={RUN_MODES.map((mode) => ({ value: mode, label: MODE_LABELS[mode] }))}
                      value={settings.defaultMode}
                      onChange={(value) => {
                        update("defaultMode", value);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Model effort"
                  note={noteFor("effort")}
                  help="Higher is slower and uses more of your plan limits."
                >
                  {() => (
                    <Select
                      label="Model effort"
                      options={EFFORT_OPTIONS}
                      value={settings.effort ?? DEFAULT_EFFORT}
                      onChange={(value) => {
                        update("effort", isEffort(value) ? value : null);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Chat model"
                  note={noteFor("chatModel")}
                  help="Sonnet answers your chat sooner; Opus thinks deeper."
                >
                  {(labelId) => (
                    <SegmentedControl
                      label={{ labelledBy: labelId }}
                      options={[
                        { value: "sonnet", label: "Sonnet" },
                        { value: "opus", label: "Opus" },
                      ]}
                      value={settings.chatModel}
                      onChange={(value) => {
                        update("chatModel", value);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Chat effort"
                  note={noteFor("chatEffort")}
                  help="How hard the Lead thinks when you chat with it."
                >
                  {() => (
                    <Select
                      label="Chat effort"
                      options={EFFORT_OPTIONS}
                      value={settings.chatEffort ?? DEFAULT_EFFORT}
                      onChange={(value) => {
                        update("chatEffort", isEffort(value) ? value : null);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Sandbox answer for new projects"
                  note={noteFor("sandboxByDefault")}
                  help="Pre-selected answer to each run's sandbox question."
                >
                  {() => (
                    <Switch
                      label="Pre-select the sandbox for new projects"
                      checked={settings.sandboxByDefault}
                      onChange={(value) => {
                        update("sandboxByDefault", value);
                      }}
                    />
                  )}
                </Setting>
                <Setting
                  title="Browser for frontend bugs"
                  note={noteFor("browser")}
                  help="Opens the app in your Chrome for frontend bugs."
                >
                  {() => (
                    <Switch
                      label="Use Claude in Chrome"
                      checked={settings.browser === "chrome"}
                      onChange={(value) => {
                        update("browser", value ? "chrome" : "off");
                      }}
                    />
                  )}
                </Setting>
              </>
            ) : (
              <div className="skeleton" style={{ height: 160 }} />
            )}
          </Panel>

          {settings ? (
            <Panel title="Skills" className="settings-group">
              <TagInput
                label="Trusted skill sources"
                hint="GitHub repos as owner/repo. Enter adds one."
                placeholder="obra/superpowers"
                values={settings.skillSources}
                onChange={(sources) => {
                  const invalid = sources.find((source) => !skillSourceSchema.safeParse(source).success);
                  if (invalid) {
                    setNote({ key: "skillSources", tone: "err", text: `"${invalid}" isn't owner/repo.` });
                    return;
                  }
                  update("skillSources", sources);
                }}
              />
              <InlineNote note={noteFor("skillSources")} />
            </Panel>
          ) : null}

          <Panel title="Display" className="settings-group">
            <Setting title="Theme" help="System follows your Mac's appearance.">
              {(labelId) => (
                <SegmentedControl
                  label={{ labelledBy: labelId }}
                  options={THEME_CHOICES.map((choice) => ({
                    value: choice,
                    label: choice.charAt(0).toUpperCase() + choice.slice(1),
                  }))}
                  value={theme}
                  onChange={setTheme}
                />
              )}
            </Setting>
            <Setting
              title="Time zone"
              note={noteFor("timeZone")}
              help="Times in chats and RCAs use this zone."
            >
              {() =>
                settings ? (
                  <Select
                    label="Time zone"
                    options={timeZoneOptions(settings.timeZone)}
                    value={settings.timeZone}
                    onChange={(value) => {
                      update("timeZone", value);
                    }}
                  />
                ) : null
              }
            </Setting>
          </Panel>

          <Panel className="settings-group upcoming">
            <div className="row">
              <Icon name="clock" />
              <b className="grow">Coming with later phases</b>
            </div>
            <p className="muted">Retention, Slack, Jira and more arrive later.</p>
          </Panel>
        </div>
      </div>
    </>
  );
};
