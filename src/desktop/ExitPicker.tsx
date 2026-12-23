import { ChevronRight, TriangleAlert } from 'lucide-react';
import { useId, useState, type RefObject } from 'react';

import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import { useToast } from '../hooks/useToast';
import { errorMessage, type Node, type Routing } from '../lib/ipc';
import { compareByLatency } from '../lib/latency';
import { matchNode } from '../lib/nodes';
import { followSelection } from '../lib/mainExit';
import type { ExitView } from './exit';
import { Popover } from './Popover';
import { Delay, Region, SearchField } from '../components/ui';

/** 「换出口」弹出来的出口快切：选节点就地切换，底下能改主出口用哪个组 */
export function ExitPicker({
  anchor,
  view,
  routing,
  nodes,
  delays,
  main,
  onClose,
  onOpenGroup,
}: {
  anchor: RefObject<HTMLElement | null>;
  view: Extract<ExitView, { kind: 'proxy' | 'direct' }>;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onClose: () => void;
  onOpenGroup: (name: string) => void;
}) {
  const toast = useToast();
  const pinId = useId();
  const [query, setQuery] = useState('');
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const group = view.kind === 'proxy' ? view.group : null;
  const q = query.trim();
  const latencyOf = (name: string) => followSelection(main.selections, name);
  const members =
    view.kind === 'proxy' && view.switchable
      ? view.members
          .filter((name) => matchNode(q, name, byName.get(name)?.region ?? null))
          // 组排在节点前面：它们不多，按延迟混排会找不到
          .sort(
            (a, b) =>
              Number(byName.has(a)) - Number(byName.has(b)) ||
              compareByLatency(delays.delays, latencyOf(a), latencyOf(b)),
          )
      : [];

  const pick = (name: string) => {
    onClose();
    if (name === main.current) return;
    main
      .select(name)
      .then(() => {
        toast.show(`「${group ?? ''}」已切换到 ${name}`);
      })
      .catch((e: unknown) => {
        toast.show(errorMessage(e), { tone: 'error' });
      });
  };

  return (
    <Popover anchor={anchor} label="切换出口" width={360} onClose={onClose}>
      {view.kind === 'proxy' && view.switchable ? (
        <>
          <SearchField
            label="搜索节点"
            placeholder="换到哪个节点？"
            value={query}
            onChange={setQuery}
            className="shrink-0"
          />
          <div role="radiogroup" aria-label="节点" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {members.map((name) => (
              <button
                key={name}
                type="button"
                role="radio"
                aria-checked={name === main.current}
                className="pop-item"
                onClick={() => {
                  pick(name);
                }}
              >
                <Region code={byName.get(latencyOf(name))?.region} />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <Delay value={delays.delays[latencyOf(name)]} testing={delays.testing.has(latencyOf(name))} />
              </button>
            ))}
            {members.length === 0 && (
              <p className="px-3 py-2 text-fg-muted">
                {q === '' ? '还没有读到可以切换的节点。' : '没有匹配的节点。'}
              </p>
            )}
          </div>
        </>
      ) : (
        view.kind === 'proxy' && (
          <p className="px-3 pt-2 text-fg-muted">「{view.group}」由引擎或内核自动选节点，不能手动切换。</p>
        )
      )}

      {main.exit?.kind !== 'global' && routing !== null && (
        <div className="flex shrink-0 flex-col gap-2 border-t border-line px-3 pt-2 pb-1">
          <label htmlFor={pinId} className="flex items-center gap-3">
            <span className="shrink-0 text-xs text-fg-muted">主出口用哪个组</span>
            <select
              id={pinId}
              className="input min-w-0 flex-1"
              value={main.pinned ?? ''}
              onChange={(e) => {
                main.pin(e.target.value === '' ? null : e.target.value);
              }}
            >
              <option value="">自动（兜底规则指向的组）</option>
              {routing.groups.map((g) => (
                <option key={g.name} value={g.name}>
                  {g.name}
                </option>
              ))}
              {main.pinned !== null && !routing.groups.some((g) => g.name === main.pinned) && (
                <option value={main.pinned}>{main.pinned}（不在当前配置里）</option>
              )}
            </select>
          </label>
          {main.exit?.pinBroken === true && <PinBroken name={main.pinned ?? ''} />}
        </div>
      )}
      {group !== null && (
        <button
          type="button"
          className="pop-item text-fg-muted"
          onClick={() => {
            onClose();
            onOpenGroup(group);
          }}
        >
          <span className="min-w-0 flex-1 truncate">在代理页打开「{group}」</span>
          <ChevronRight aria-hidden size={16} />
        </button>
      )}
    </Popover>
  );
}

export function PinBroken({ name }: { name: string }) {
  return (
    <p className="flex items-start gap-2 text-xs text-warn">
      <TriangleAlert aria-hidden size={16} className="shrink-0" />
      钉选的组「{name}」不在当前配置里，暂时改用兜底规则指向的组
    </p>
  );
}
