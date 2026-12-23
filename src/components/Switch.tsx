interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}

/** 开关。`label` 只给读屏用（aria-label），可见文案由调用方在旁边自己排。 */
export function Switch({ checked, onChange, label, disabled = false }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        onChange(!checked);
      }}
      className="switch"
    >
      <span aria-hidden className="sw">
        <i />
      </span>
    </button>
  );
}
