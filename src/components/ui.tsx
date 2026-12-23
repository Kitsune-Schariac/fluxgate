// 两端共用的小件。样式在 controls.css
import { Globe, Search } from 'lucide-react';
import type { Ref } from 'react';

import { latencyText, latencyTier } from '../lib/latency';
import { regionName } from '../lib/subscription';

/** 地区代码块。常见的几个地区各有底色，其余用灰底；认不出地区的显示地球 */
export function Region({ code, large = false }: { code: string | null | undefined; large?: boolean }) {
  return (
    <span
      className={large ? 'region region-lg' : 'region'}
      data-hue={code ?? undefined}
      title={code ? regionName(code) : undefined}
    >
      {code ?? <Globe aria-hidden size={16} />}
    </span>
  );
}

const TIER_CLASS = { ok: 'text-ok', warn: 'text-warn', bad: 'text-danger', unknown: 'text-fg-muted' } as const;

/** 延迟数字。颜色只是辅助，文字本身说得清 */
export function Delay({ value, testing = false }: { value: number | null | undefined; testing?: boolean }) {
  if (testing) return <span className="whitespace-nowrap text-fg-muted">测速中</span>;
  return (
    <span className={['whitespace-nowrap', TIER_CLASS[latencyTier(value)]].join(' ')}>{latencyText(value)}</span>
  );
}

const TIER_TAG = { ok: 'tag tag-ok', warn: 'tag tag-warn', bad: 'tag tag-bad', unknown: 'tag' } as const;

/** 大标题旁边的延迟，带底色 */
export function DelayTag({ value, testing = false }: { value: number | null | undefined; testing?: boolean }) {
  return (
    <span className={testing ? 'tag' : TIER_TAG[latencyTier(value)]}>{testing ? '测速中' : latencyText(value)}</span>
  );
}

/** 去向：走代理只写名字，直连灰标签，拒绝红标签。给了 onOpen 就能点过去看那个组 */
export function TargetMark({ name, onOpen }: { name: string; onOpen?: (() => void) | undefined }) {
  const upper = name.toUpperCase();
  const direct = upper === 'DIRECT' || name === '直连';
  const deny = upper.startsWith('REJECT') || name === '拒绝';
  const text = direct ? '直连' : upper === 'REJECT' ? '拒绝' : name;
  if (onOpen !== undefined && !direct && !deny) {
    return (
      <button type="button" className="mark" onClick={onOpen}>
        <span className="truncate">{text}</span>
      </button>
    );
  }
  return (
    <span className={['mark', direct ? 'mark-direct' : deny ? 'mark-deny' : ''].join(' ')}>
      <span className="truncate">{text}</span>
    </span>
  );
}

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
  className = '',
  inputRef,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  className?: string;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className={['find', className].join(' ')}>
      <Search aria-hidden size={16} />
      <input
        ref={inputRef}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        spellCheck={false}
        className="input [&::-webkit-search-cancel-button]:hidden"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    </div>
  );
}

/** 用量条。九成以上换警示色 */
export function Meter({ label, ratio, className = '' }: { label: string; ratio: number; className?: string }) {
  const percent = Math.round(ratio * 100);
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className={['meter', className].join(' ')}
    >
      <i className={ratio >= 0.9 ? 'hot' : ''} style={{ width: `${Math.min(100, Math.max(percent, 2))}%` }} />
    </div>
  );
}

/** 大数字：「4.1 MB/s」拆成数字和小一号的单位 */
export function BigValue({ text, className = '' }: { text: string; className?: string }) {
  const [value, unit] = text.split(' ');
  return (
    <span className={['big', className].join(' ')}>
      {value}
      {unit !== undefined && <small>{unit}</small>}
    </span>
  );
}
