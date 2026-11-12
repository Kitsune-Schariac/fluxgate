import { useMemo, useState } from 'react';

import type { GroupView, Node, Target } from '../../lib/ipc';
import { nodesBySubscription, targetKey, targetLabel } from '../../lib/routing';
import { INPUT } from '../../lib/styles';

interface TargetPickerProps {
  groups: readonly GroupView[];
  nodes: readonly Node[];
  value: Target;
  disabled?: boolean;
  onChange: (target: Target) => void;
}

interface TargetOption {
  key: string;
  label: string;
  target: Target;
}

const OUTBOUND_OPTIONS: readonly TargetOption[] = [
  { key: 'direct', label: '直连（DIRECT）', target: { kind: 'direct' } },
  { key: 'reject', label: '拒绝（REJECT）', target: { kind: 'reject' } },
];

/** 覆盖规则的目标选择器：出站、底的代理组、配置里的节点，节点多时靠搜索缩小范围 */
export function TargetPicker({ groups, nodes, value, disabled = false, onChange }: TargetPickerProps) {
  const [query, setQuery] = useState('');
  const selectedKey = targetKey(value);
  const needle = query.trim().toLowerCase();

  const groupOptions = useMemo(() => {
    const matches = (label: string) => needle === '' || label.toLowerCase().includes(needle);
    return groups.filter((g) => matches(g.name));
  }, [groups, needle]);
  const nodeSections = useMemo(() => {
    const matches = (label: string) => needle === '' || label.toLowerCase().includes(needle);
    return nodesBySubscription(nodes)
      .map((section) => ({
        name: section.name,
        nodes: section.nodes.filter((n) => matches(n.name)),
      }))
      .filter((section) => section.nodes.length > 0);
  }, [nodes, needle]);

  // 保存时目标存在，机场更新后可能消失；这里只提示，改不改由用户决定
  const missing =
    value.kind === 'group' && !groups.some((g) => g.name === value.name)
      ? '当前底里没有这个代理组'
      : value.kind === 'node' && !nodes.some((n) => n.id === value.id || n.name === value.name)
        ? '这个节点已不在订阅里'
        : null;

  const renderOption = (option: TargetOption) => {
    const selected = option.key === selectedKey;
    return (
      <button
        key={option.key}
        type="button"
        role="option"
        aria-selected={selected}
        disabled={disabled}
        onClick={() => {
          onChange(option.target);
        }}
        className={[
          'flex h-7 w-full min-w-0 items-center rounded px-2 text-left text-sm outline-none',
          'focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 motion-safe:transition-colors',
          selected ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-surface-2',
        ].join(' ')}
      >
        <span className="truncate">{option.label}</span>
        {selected && <span className="ml-auto shrink-0 pl-2 text-xs text-fg-muted">当前</span>}
      </button>
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-fg-muted">
        当前：<span className="text-fg">{targetLabel(value)}</span>
        {missing !== null && <span className="text-danger">（{missing}）</span>}
      </p>
      <input
        type="search"
        className={INPUT}
        aria-label="搜索目标"
        placeholder="搜索代理组或节点"
        value={query}
        disabled={disabled}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
      />
      <div
        role="listbox"
        aria-label="可选目标"
        className="max-h-52 overflow-y-auto rounded-md border border-line py-1"
      >
        <div role="group" aria-label="出站">
          {OUTBOUND_OPTIONS.map(renderOption)}
        </div>
        {groupOptions.length > 0 && (
          <div role="group" aria-label="代理组">
            {groupOptions.map((g) => {
              const target: Target = { kind: 'group', name: g.name };
              return renderOption({ key: targetKey(target), label: g.name, target });
            })}
          </div>
        )}
        {nodeSections.map((section) => (
          <div key={section.name} role="group" aria-label={`节点 · ${section.name}`}>
            {section.nodes.map((node) => {
              const target: Target = { kind: 'node', id: node.id, name: node.name };
              return renderOption({ key: targetKey(target), label: node.name, target });
            })}
          </div>
        ))}
        {groupOptions.length === 0 && nodeSections.length === 0 && (
          <p className="px-2 py-1.5 text-sm text-fg-muted">没有匹配的代理组或节点。</p>
        )}
      </div>
    </div>
  );
}
