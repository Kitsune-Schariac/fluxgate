import { useEffect, useId, useMemo, useState } from 'react';

import { Field } from '../../components/Field';
import { errorMessage, previewPool, type Node, type Pool, type Subscription } from '../../lib/ipc';
import { INPUT } from '../../lib/styles';
import { regionName } from '../../lib/subscription';

interface PoolFieldsProps {
  pool: Pool;
  onChange: (pool: Pool) => void;
  nodes: Node[];
  subscriptions: Subscription[];
  /** 没有节点命中时的说明：智能组会被跳过，手动组只是不自动包含，后果不同 */
  emptyText: string;
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; ids: number[] }
  | { status: 'error'; message: string };

/** 节点池条件编辑器 + 命中预览。智能组的节点池和手动组的「自动包含节点」共用，两边条件含义完全一样。 */
export function PoolFields({ pool, onChange, nodes, subscriptions, emptyText }: PoolFieldsProps) {
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' });

  // 输入防抖 200ms 再预览：打正则时不用每个字符都打一次后端
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      previewPool(pool)
        .then((ids) => {
          if (!cancelled) setPreview({ status: 'ready', ids });
        })
        .catch((e: unknown) => {
          if (!cancelled) setPreview({ status: 'error', message: errorMessage(e) });
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pool, nodes]);

  // 选项从现有节点里统计；已选但当前没有节点的值也保留，免得用户的条件被悄悄丢掉
  const regionOptions = useMemo(() => {
    const codes = new Set(nodes.flatMap((n) => (n.region === null ? [] : [n.region])));
    for (const r of pool.regions) codes.add(r);
    return [...codes].sort().map((code) => ({ value: code, label: `${regionName(code)} ${code}` }));
  }, [nodes, pool.regions]);
  const typeOptions = useMemo(() => {
    const types = new Set(nodes.map((n) => n.type));
    for (const t of pool.types) types.add(t);
    return [...types].sort().map((t) => ({ value: t, label: t }));
  }, [nodes, pool.types]);

  const setPool = (patch: Partial<Pool>) => {
    onChange({ ...pool, ...patch });
  };
  const hits = preview.status === 'ready' ? nodes.filter((n) => preview.ids.includes(n.id)) : [];

  return (
    // min-w-0：fieldset 默认不会收缩得比内容窄，预览列表里的长节点名会把它撑得比面板还宽，窄窗口下出现横向滚动
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="mb-2 text-xs font-medium text-fg-muted">
        节点池（条件之间是「并且」，同一条件内是「或者」；都不选就是全部节点）
      </legend>
      <ChipGroup
        label="订阅"
        options={subscriptions.map((s) => ({ value: s.id, label: s.enabled ? s.name : `${s.name}（已停用）` }))}
        selected={pool.subscriptions}
        onChange={(next) => {
          setPool({ subscriptions: next });
        }}
        empty="还没有订阅"
      />
      <ChipGroup
        label="地区"
        options={regionOptions}
        selected={pool.regions}
        onChange={(regions) => {
          setPool({ regions });
        }}
        empty="节点里没有识别出地区"
      />
      <ChipGroup
        label="协议类型"
        options={typeOptions}
        selected={pool.types}
        onChange={(types) => {
          setPool({ types });
        }}
        empty="还没有节点"
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="名称包含（正则）" hint="不区分大小写，例如 IPLC|专线">
          <input
            className={[INPUT, 'font-mono text-xs'].join(' ')}
            value={pool.nameInclude}
            onChange={(e) => {
              setPool({ nameInclude: e.target.value });
            }}
          />
        </Field>
        <Field label="名称排除（正则）" hint="例如 过期|剩余|官网">
          <input
            className={[INPUT, 'font-mono text-xs'].join(' ')}
            value={pool.nameExclude}
            onChange={(e) => {
              setPool({ nameExclude: e.target.value });
            }}
          />
        </Field>
      </div>
      <div className="rounded-md border border-line bg-canvas px-3 py-2" aria-live="polite">
        {preview.status === 'loading' && <p className="text-xs text-fg-muted">正在筛选…</p>}
        {preview.status === 'error' && (
          <p role="alert" className="text-xs text-danger">
            {preview.message}
          </p>
        )}
        {preview.status === 'ready' && (
          <>
            <p className={['text-xs', hits.length === 0 ? 'text-danger' : 'text-fg-muted'].join(' ')}>
              {hits.length === 0 ? emptyText : `命中 ${String(hits.length)} 个节点`}
            </p>
            {hits.length > 0 && (
              <ul className="mt-1.5 max-h-40 overflow-y-auto text-xs" aria-label="命中的节点">
                {hits.map((n) => (
                  <li key={n.id} className="flex gap-2 py-0.5">
                    <span className="min-w-0 flex-1 truncate">{n.name}</span>
                    <span className="shrink-0 text-fg-muted">{n.subscriptionName}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </fieldset>
  );
}

/** 多选标签：原生 checkbox，键盘和读屏都不用额外处理。 */
function ChipGroup<T extends string | number>({
  label,
  options,
  selected,
  onChange,
  empty,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  empty: string;
}) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <span id={labelId} className="text-sm">
        {label}
        <span className="ml-2 text-xs text-fg-muted">
          {selected.length === 0 ? '不限' : `已选 ${String(selected.length)} 项`}
        </span>
      </span>
      {options.length === 0 ? (
        <span className="text-xs text-fg-muted">{empty}</span>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => {
            const checked = selected.includes(o.value);
            return (
              <label
                key={o.value}
                className={[
                  'flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs',
                  'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent',
                  checked ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-surface-2',
                ].join(' ')}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={checked}
                  onChange={() => {
                    onChange(checked ? selected.filter((v) => v !== o.value) : [...selected, o.value]);
                  }}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
