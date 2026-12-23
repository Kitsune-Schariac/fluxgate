interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  /** 已经点了、还没生效：停在要去的那一侧，色环转圈 */
  pending?: boolean;
}

/** 开关。`label` 只给读屏用（aria-label），可见文案由调用方在旁边自己排。 */
export function Switch({ checked, onChange, label, disabled = false, pending = false }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={pending || undefined}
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
