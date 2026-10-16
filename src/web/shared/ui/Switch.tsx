import type { ReactElement } from "react";

export interface SwitchProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly id?: string;
  readonly disabled?: boolean;
}

/** On/off: WAI-ARIA switch (Space/Enter toggle via the native button). */
export const Switch = ({ checked, onChange, label, id, disabled = false }: SwitchProps): ReactElement => (
  <button
    type="button"
    role="switch"
    id={id}
    className="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => {
      onChange(!checked);
    }}
  />
);
