import type { ReactElement } from "react";
import { Setting } from "./Setting.js";
import { SshKeysPanel } from "./SshKeysPanel.js";
import { useNote } from "../../shared/ui/InlineNote.js";
import { AccountPanel } from "./AccountPanel.js";
import { RUN_MODES } from "../../../shared/constants.js";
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

const MODE_LABELS: Readonly<Record<(typeof RUN_MODES)[number], string>> = {
  investigate: "Investigate",
  approve: "Ask first",
  autoEdits: "Auto edits",
};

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
      <PageHeader
        title="Settings"
        subtitle="Defaults for new runs and how the app looks. Changes save as you make them."
      />
      <div className="page-body">
        <div className="settings">
          <AccountPanel />
          <SshKeysPanel />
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
                  help="Ask first: anything outside the read-only list waits for your approval."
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
                  title="Sandbox answer for new projects"
                  note={noteFor("sandboxByDefault")}
                  help="Each run asks in its chat. This is the pre-selected answer until a project has a run; after that, your last answer for that project is used."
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
              help="Times in conversations and RCAs are shown in this zone. Type to jump."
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
            <p className="muted">
              Retention days, PII masking defaults, run concurrency, Slack bot and your Slack user ID, Jira
              status map, model per agent, and auto-start at login.
            </p>
          </Panel>
        </div>
      </div>
    </>
  );
};
