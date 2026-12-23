import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';

import { Flip } from './Flip';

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
  /** 手机工具栏里用的窄一号尺寸 */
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
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className={compact ? 'seg seg-compact' : 'seg'}>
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
        >
          {value === optionValue && <Flip id={id} className="thumb" />}
          {Icon && <Icon aria-hidden size={16} />}
          {label}
        </button>
      ))}
    </div>
  );
}
