import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';

import { Flip } from '../desktop/Flip';
import { IS_ANDROID } from '../lib/platform';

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
  /** 状态栏、工具栏里用的矮一号尺寸 */
  compact?: boolean;
}

/** 分段单选：radiogroup + radio，选中项浮起。 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  labelledBy,
  disabled = false,
  compact = false,
}: SegmentedControlProps<T>) {
  const id = useId();
  if (!IS_ANDROID) {
    return (
      <div role="radiogroup" aria-labelledby={labelledBy} className="seg">
        {options.map(({ value: optionValue, label, icon: Icon }) => (
          <button
            key={optionValue}
            type="button"
            role="radio"
            aria-checked={value === optionValue}
            disabled={disabled}
            onClick={() => {
              if (value !== optionValue) onChange(optionValue);
            }}
            className="flex items-center gap-1.5"
          >
            {value === optionValue && <Flip id={id} className="thumb" />}
            {Icon && <Icon aria-hidden size={16} />}
            {label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      className="inline-flex shrink-0 rounded-lg bg-surface-2 p-0.5"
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
              // 手机上的选项要够得着：高度按触控目标放大（紧凑版只是更窄，用在工具栏里）
              compact
                ? 'flex h-11 items-center gap-1 rounded-md px-2.5 text-xs outline-none'
                : 'flex h-11 items-center gap-1.5 rounded-md px-3 text-sm outline-none',
              'relative isolate focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
              'disabled:cursor-not-allowed disabled:opacity-50',
              selected ? 'font-medium text-fg' : 'text-fg-muted hover:text-fg',
            ].join(' ')}
          >
            {selected && (
              <Flip
                id={id}
                duration={320}
                className="absolute inset-0 -z-1 rounded-md bg-surface shadow-sm"
              />
            )}
            {Icon && <Icon aria-hidden size={15} />}
            {label}
          </button>
        );
      })}
    </div>
  );
}
