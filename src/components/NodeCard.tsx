import { Ban, Layers, MoveRight } from 'lucide-react';

import { Flip } from './Flip';
import { Delay, Region } from './ui';

interface NodeCardProps {
  name: string;
  /** 节点显示地区代码；组和内置出站没有地区，用图标 */
  kind: 'node' | 'group' | 'builtin';
  region?: string | null | undefined;
  /** 第二行：协议、订阅名、链，太长就截断，全文在提示里 */
  facts: readonly string[];
  /** 链被拦截的原因，有就把第二行标红 */
  blocked?: string | null | undefined;
  delay?: number | null | undefined;
  testing?: boolean;
  current: boolean;
  disabled?: boolean;
  /** 选中框的共享 id：同一组里换节点时，框从旧卡片滑到新卡片 */
  flipId: string;
  /** 不给就是只读，不能点 */
  onSelect?: (() => void) | undefined;
}

/** 一个节点一张小卡片：地区代码、名称、协议、延迟 */
export function NodeCard({
  name,
  kind,
  region,
  facts,
  blocked,
  delay,
  testing = false,
  current,
  disabled = false,
  flipId,
  onSelect,
}: NodeCardProps) {
  const detail = facts.join(' · ');
  const Icon = kind === 'group' ? Layers : name.startsWith('REJECT') ? Ban : MoveRight;
  const body = (
    <>
      {kind === 'node' ? (
        <Region code={region} large />
      ) : (
        <span aria-hidden className="region region-lg">
          <Icon size={16} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="node-name" title={name}>
          {name}
        </span>
        <span
          className={['block truncate text-xs leading-4', blocked ? 'text-danger' : 'text-fg-muted'].join(' ')}
          title={blocked ?? detail}
        >
          {detail}
        </span>
      </span>
      {kind !== 'builtin' && (
        <span className="node-ms">
          <Delay value={delay} testing={testing} />
        </span>
      )}
      {current && <Flip id={flipId} className="node-pick" duration={360} />}
    </>
  );
  return onSelect === undefined ? (
    <div role="listitem" className={['node select-text', current ? 'node-current' : ''].join(' ')}>
      {body}
    </div>
  ) : (
    <button
      type="button"
      role="radio"
      aria-checked={current}
      disabled={disabled}
      className="node"
      onClick={() => {
        if (!current) onSelect();
      }}
    >
      {body}
    </button>
  );
}
