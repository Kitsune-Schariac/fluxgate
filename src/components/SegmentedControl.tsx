import type { LucideIcon } from 'lucide-react';

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

interface SegmentedControlProps<T extends string> {
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (next: T) => void;
  /** 关联可见标签的 id（aria-labelledby） */
  labelledBy: string;
  disabled?: boolean;
}

/** 分段单选：radiogroup + radio，选中项浮起。 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  labelledBy,
  disabled = false,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      className="inline-flex rounded-md border border-line bg-surface-2 p-0.5"
    >
      {options.map(({ value: optionValue, label, icon: Icon }) => {
        const selected = value === optionValue;
        return (
          <button
            key={optionValue}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => {
              if (!selected) onChange(optionValue);
            }}
            className={[
              'flex h-7 items-center gap-1.5 rounded px-3 text-sm outline-none',
              'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
              'disabled:cursor-not-allowed disabled:opacity-50',
              selected ? 'bg-surface font-medium text-fg shadow-sm' : 'text-fg-muted hover:text-fg',
            ].join(' ')}
          >
            {Icon && <Icon aria-hidden size={15} />}
            {label}
          </button>
        );
      })}
    </div>
  );
}
