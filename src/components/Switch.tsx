import { IS_ANDROID } from '../lib/platform';

interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}

/** 开关。`label` 只给读屏用（aria-label），可见文案由调用方在旁边自己排。 */
export function Switch({ checked, onChange, label, disabled = false }: SwitchProps) {
  if (!IS_ANDROID) {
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
        className="shrink-0 rounded-full disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span aria-hidden className="sw">
          <i />
        </span>
      </button>
    );
  }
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
      className={[
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none',
        // 手机上的热区比可视区域大：20px 高的开关直接点很难中，扩到 44px 而不改变外观
        "before:absolute before:-inset-3 before:content-['']",
        'focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
        'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
        // 关闭态不用 bg-line：浅色主题下它与白色卡片几乎同色，开关轮廓看不清
        checked ? 'bg-accent' : 'bg-fg-muted/50',
      ].join(' ')}
    >
      <span
        aria-hidden
        className={[
          'inline-block size-4 rounded-full bg-white shadow-sm motion-safe:transition-transform',
          checked ? 'translate-x-4.5' : 'translate-x-0.5',
        ].join(' ')}
      />
    </button>
  );
}
