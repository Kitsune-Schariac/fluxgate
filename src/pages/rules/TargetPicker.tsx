import { useMemo, useState } from 'react';

import type { GroupView, Node, Target } from '../../lib/ipc';
import { nodesBySubscription, targetKey, targetLabel } from '../../lib/routing';
import { INPUT } from '../../lib/styles';

/** 选择器能显示的目标种类。链式代理的前置不收直连 / 拒绝 */
export type TargetKind = Target['kind'];

interface TargetPickerProps {
  groups: readonly GroupView[];
  nodes: readonly Node[];
  /** null = 还没选（链式代理新增时前置是空的） */
  value: Target | null;
  /** 只显示这些分区；不传就全显示（覆盖规则用）。落地只显示节点，前置显示节点、智能组和代理组 */
  kinds?: readonly TargetKind[];
  /** 同一对话框里有两个选择器时用来区分搜索框和列表的无障碍名称 */
  label?: string;
  disabled?: boolean;
  onChange: (target: Target) => void;
}

const ALL_KINDS: readonly TargetKind[] = ['direct', 'reject', 'group', 'node', 'smart'];

interface TargetOption {
  key: string;
  label: string;
  target: Target;
}

const OUTBOUND_OPTIONS: readonly TargetOption[] = [
  { key: 'direct', label: '直连（DIRECT）', target: { kind: 'direct' } },
  { key: 'reject', label: '拒绝（REJECT）', target: { kind: 'reject' } },
];

/** 覆盖规则的目标选择器：出站、智能组、底的代理组、配置里的节点，节点多时靠搜索缩小范围 */
export function TargetPicker({
  groups,
  nodes,
  value,
  kinds = ALL_KINDS,
  label,
  disabled = false,
  onChange,
}: TargetPickerProps) {
  const [query, setQuery] = useState('');
  const selectedKey = value === null ? null : targetKey(value);
  const needle = query.trim().toLowerCase();
  const allows = (kind: TargetKind) => kinds.includes(kind);

  // groups 里底的组和智能组混在一起：智能组按 id 引用，要单独成区、给出不同形状的目标
  const groupOptions = useMemo(() => {
    if (!kinds.includes('group')) return [];
    const matches = (label: string) => needle === '' || label.toLowerCase().includes(needle);
    return groups.filter((g) => g.smartId === null && matches(g.name));
  }, [groups, needle, kinds]);
  const smartOptions = useMemo(() => {
    if (!kinds.includes('smart')) return [];
    const matches = (label: string) => needle === '' || label.toLowerCase().includes(needle);
    return groups.flatMap((g) =>
      g.smartId !== null && matches(g.name) ? [{ id: g.smartId, name: g.name }] : [],
    );
  }, [groups, needle, kinds]);
  const nodeSections = useMemo(() => {
    if (!kinds.includes('node')) return [];
    const matches = (label: string) => needle === '' || label.toLowerCase().includes(needle);
    return nodesBySubscription(nodes)
      .map((section) => ({
        name: section.name,
        nodes: section.nodes.filter((n) => matches(n.name)),
      }))
      .filter((section) => section.nodes.length > 0);
  }, [nodes, needle, kinds]);

  // 保存时目标存在，机场更新后可能消失；这里只提示，改不改由用户决定
  const missing =
    value === null
      ? null
      : value.kind === 'group' && !groups.some((g) => g.smartId === null && g.name === value.name)
      ? '当前底里没有这个代理组'
      : value.kind === 'node' && !nodes.some((n) => n.id === value.id || n.name === value.name)
        ? '这个节点已不在订阅里'
        : value.kind === 'smart' && !groups.some((g) => g.smartId === value.id)
          ? '这个智能组已被删除，或因重名没有生效'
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
          selected ? 'bg-accent-soft font-medium text-accent-text' : 'hover:bg-surface-2',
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
        当前：<span className="text-fg">{value === null ? '未选择' : targetLabel(value)}</span>
        {missing !== null && <span className="text-danger">（{missing}）</span>}
      </p>
      <input
        type="search"
        className={INPUT}
        aria-label={label === undefined ? '搜索目标' : `搜索${label}`}
        placeholder={
          kinds.includes('group') || kinds.includes('smart') ? '搜索代理组或节点' : '搜索节点'
        }
        value={query}
        disabled={disabled}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
      />
      <div
        role="listbox"
        aria-label={label === undefined ? '可选目标' : `${label}选项`}
        className="max-h-52 overflow-y-auto rounded-md border border-line py-1"
      >
        {(allows('direct') || allows('reject')) && (
          <div role="group" aria-label="出站">
            {OUTBOUND_OPTIONS.filter((option) => allows(option.target.kind)).map(renderOption)}
          </div>
        )}
        {smartOptions.length > 0 && (
          <div role="group" aria-label="智能组">
            {smartOptions.map((s) => {
              const target: Target = { kind: 'smart', id: s.id, name: s.name };
              return renderOption({ key: targetKey(target), label: s.name, target });
            })}
          </div>
        )}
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
        {/* 出站两项始终列着，不算搜索结果：搜不到组和节点时照样提示 */}
        {smartOptions.length === 0 && groupOptions.length === 0 && nodeSections.length === 0 && (
          <p className="px-2 py-1.5 text-sm text-fg-muted">
            {allows('group') || allows('smart') ? '没有匹配的代理组或节点。' : '没有匹配的节点。'}
          </p>
        )}
      </div>
    </div>
  );
}
