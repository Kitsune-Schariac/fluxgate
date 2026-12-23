// 代理页的几块，桌面和手机共用。数据和操作在 hooks/useProxyGroups.ts
import { CircleAlert, Pencil, Trash2 } from 'lucide-react';

import type { DelaysController } from '../hooks/useDelays';
import type { ProxyGroups } from '../hooks/useProxyGroups';
import type { ChainView, GroupMember, SmartGroupView } from '../lib/ipc';
import { followSelection } from '../lib/mainExit';
import { protocolName } from '../lib/nodes';
import { regionName } from '../lib/subscription';
import { Flip } from './Flip';
import { NodeCard } from './NodeCard';
import { Delay } from './ui';

const MEMBER_KIND_TEXT: Record<GroupMember['kind'], string> = { node: '节点', group: '代理组', builtin: '内置出站' };

/** 代理组列表：组名、现在选的节点、延迟 */
export function GroupList({
  view,
  selections,
  delays,
  onPick,
}: {
  view: ProxyGroups;
  selections: Readonly<Record<string, string>>;
  delays: DelaysController;
  onPick: (key: string) => void;
}) {
  return (
    <ul aria-label="代理组列表" className="isolate flex flex-col gap-1">
      {view.entries.map(({ key, name, now, detail, badge }) => {
        const final = now === null ? null : followSelection(selections, now);
        const active = key === view.activeKey;
        return (
          <li key={key}>
            <button
              type="button"
              aria-current={active ? 'true' : undefined}
              className="group-item"
              onClick={() => {
                onPick(key);
              }}
            >
              {active && <Flip id="group" className="thumb" />}
              <span className="group-name truncate" title={name}>
                {name}
              </span>
              <span className="text-right text-xs text-fg-muted">{badge}</span>
              <span className="truncate text-xs leading-4 text-fg-muted">{now ?? detail}</span>
              <span className="text-right text-xs leading-4">
                {final !== null && <Delay value={delays.delays[final]} testing={delays.testing.has(final)} />}
              </span>
            </button>
          </li>
        );
      })}
      {view.entries.length === 0 && <li className="px-3 py-1 text-fg-muted">当前配置里没有代理组。</li>}
    </ul>
  );
}

/** 组里的成员，一个一张小卡片；按地区排时分段 */
export function Members({ view, delays }: { view: ProxyGroups; delays: DelaysController }) {
  const { manual, current, isAll } = view;
  if (view.total === 0) {
    return (
      <p className="text-fg-muted">
        {view.selected?.dynamic ? '成员由内核展开，这里没有固定成员。' : '这个组没有成员。'}
      </p>
    );
  }
  if (view.sections.length === 0) {
    const query = view.query.trim();
    return (
      <p className="text-fg-muted">
        {query === '' ? '这个地区没有节点。' : `没有符合「${query}」的节点，换个名称或地区试试。`}
      </p>
    );
  }
  if (manual && !view.selectionsReady) {
    return <p className="text-fg-muted">内核未运行，或配置还没有下发，暂时不能切换。</p>;
  }
  return (
    <div
      role={manual ? 'radiogroup' : 'list'}
      aria-label={isAll ? '全部节点' : `${view.heading} 的成员`}
      className="flex flex-col gap-3"
    >
      {view.sections.map((section) => (
        <div key={section.key} role="presentation">
          {section.title !== null && <h3 className="h-7 text-xs text-fg-muted">{section.title}</h3>}
          <div role="presentation" className="node-grid">
            {section.rows.map((row) => {
              const isCurrent = row.name === current;
              const chain = view.chainsByName.get(row.name);
              return (
                <NodeCard
                  key={row.name}
                  name={row.name}
                  kind={row.kind}
                  region={row.node?.region}
                  facts={[
                    row.node === undefined ? MEMBER_KIND_TEXT[row.kind] : protocolName(row.node.type),
                    isCurrent && !manual ? '当前' : null,
                    // 组现在选的是谁
                    row.final !== row.name ? row.final : null,
                    isAll ? (row.node?.subscriptionName ?? null) : null,
                    chainText(chain),
                  ].filter((x) => x !== null)}
                  blocked={chain?.blocked}
                  delay={delays.delays[row.final]}
                  testing={delays.testing.has(row.final)}
                  current={isCurrent}
                  disabled={view.busyMember !== null}
                  flipId={`node-${view.activeKey}`}
                  onSelect={
                    manual
                      ? () => {
                          view.select(row.name);
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function chainText(chain: ChainView | undefined): string | null {
  if (chain === undefined || chain.nodeMissing) return null;
  if (chain.blocked !== null) return '链已拦截';
  return chain.front === null ? null : `经 ${chain.front}`;
}

/** 切换的结果：失败写原因，进行中只告诉读屏 */
export function SwitchStatus({ view }: { view: ProxyGroups }) {
  return (
    <>
      {view.actionError !== null && (
        <p role="alert" className="flex items-start gap-2 text-danger">
          <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">切换失败：{view.actionError}</span>
        </p>
      )}
      {view.busyMember !== null && (
        <p role="status" className="sr-only">
          正在切换到「{view.busyMember}」…
        </p>
      )}
    </>
  );
}

/** 智能组的定义：池怎么圈的、用哪个探测地址、什么时候切换 */
export function SmartDefinition({
  smart,
  onEdit,
  onDelete,
}: {
  smart: SmartGroupView;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <section aria-label={`智能组「${smart.name}」`} className="card">
      {/* 手机上放不下两列，按钮换到下一行 */}
      <div className="flex flex-wrap items-start justify-end gap-x-2 gap-y-3">
        <dl className="mr-2 grid min-w-60 flex-1 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <dt className="text-fg-muted">节点池</dt>
          <dd>
            {smart.pool.kind === 'region'
              ? `${regionName(smart.pool.code)}的全部节点`
              : `手选的 ${String(smart.pool.nodes.length)} 个节点`}
            {smart.inConfig && `，当前可用 ${String(smart.poolSize)} 个`}
          </dd>
          <dt className="text-fg-muted">探测地址</dt>
          <dd className="truncate select-text">{smart.probeUrl ?? '跟随全局测速地址'}</dd>
          <dt className="text-fg-muted">切换</dt>
          <dd>{smart.failoverOnly ? '只在当前节点故障时切换' : '有明显更好的节点时切换'}</dd>
        </dl>
        <button type="button" className="btn" onClick={onEdit}>
          <Pencil aria-hidden size={16} />
          编辑
        </button>
        <button type="button" className="btn btn-danger" onClick={onDelete}>
          <Trash2 aria-hidden size={16} />
          删除
        </button>
      </div>
      {smart.issue !== null && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-danger">
          <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{smart.issue}</span>
        </p>
      )}
    </section>
  );
}
