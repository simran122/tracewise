import { type ReactElement, type ReactNode, useEffect, useId, useState } from "react";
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

type SaveStatus =
  | { readonly key: keyof AppSettings; readonly ok: true }
  | { readonly key: keyof AppSettings; readonly ok: false; readonly error: string };

const SAVED_VISIBLE_MS = 2200;

/** Inline result next to the control you changed: "✓ Saved" fades out; an error stays until the next change. */
const SaveNote = ({ status }: { readonly status: SaveStatus | undefined }): ReactElement => (
  <span className="save-note" role="status" aria-live="polite">
    {status?.ok ? (
      <span className="save-note-ok">
        <Icon name="check" size={14} /> Saved
      </span>
    ) : status ? (
      <span className="save-note-err">{status.error}</span>
    ) : null}
  </span>
);

/** Label + help on the left, compact control on the right (your settings layout). */
const Setting = ({
  title,
  help,
  status,
  children,
}: {
  readonly title: string;
  readonly help: ReactNode;
  readonly status?: SaveStatus | undefined;
  readonly children: (labelId: string) => ReactNode;
}): ReactElement => {
  const labelId = useId();
  return (
    <div className="setting">
      <div className="setting-what">
        <b id={labelId}>{title}</b>
        <span>{help}</span>
      </div>
      <div className="setting-control">
        <SaveNote status={status} />
        {children(labelId)}
      </div>
    </div>
  );
};

export const SettingsPage = (): ReactElement => {
  const { data: settings } = useSettings();
  const save = useSaveSettings();
  const theme = useStore(themeStore);
  const [status, setStatus] = useState<SaveStatus | null>(null);
  const statusOf = (key: keyof AppSettings): SaveStatus | undefined =>
    status?.key === key ? status : undefined;

  useEffect(() => {
    if (!status?.ok) return;
    const timer = setTimeout(() => {
      setStatus(null);
    }, SAVED_VISIBLE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [status]);

  const update = <K extends keyof AppSettings>(key: K, value: AppSettings[K]): void => {
    if (!settings) return;
    save.mutate(
      { ...settings, [key]: value },
      {
        onSuccess: () => {
          setStatus({ key, ok: true });
        },
        onError: (error) => {
          setStatus({ key, ok: false, error: errorText(error) });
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
          <Panel title="New runs" className="settings-group">
            {settings ? (
              <>
                <Setting
                  title="Default model"
                  help="Opus gives the deepest analysis; Sonnet is faster."
                  status={statusOf("defaultModel")}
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
                  status={statusOf("defaultMode")}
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
                  status={statusOf("sandboxByDefault")}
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
              status={statusOf("timeZone")}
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
