import { ArrowRight, ChevronDown, ChevronRight, CircleAlert, RotateCw } from 'lucide-react';
import { useState } from 'react';

import { Panel } from '../../components/Panel';
import { useSmartGroupStatus } from '../../hooks/useSmartGroupStatus';
import {
  formatMs,
  formatRate,
  formatScore,
  formatTime,
  GROUP_STATE_TEXT,
  isAlertState,
  NODE_STATUS_TEXT,
  REASON_TEXT,
  sortNodes,
} from '../../lib/engine';
import type { NodeEval, SwitchEvent } from '../../lib/ipc';
import { BUTTON } from '../../lib/styles';

interface SmartRuntimePanelProps {
  groupName: string;
}

/** 代理组页选中被接管的组时显示：当前节点、组状态、每个节点的指标与分数、切换历史。 */
export function SmartRuntimePanel({ groupName }: SmartRuntimePanelProps) {
  const { runtime, reload } = useSmartGroupStatus(groupName);

  let body;
  if (runtime.status === 'loading') {
    body = <p className="text-sm text-fg-muted">正在读取…</p>;
  } else if (runtime.status === 'error') {
    body = (
      <p role="alert" className="text-sm text-danger">
        读取运行状态失败：{runtime.message}
      </p>
    );
  } else {
    const { group, events } = runtime;
    const alert = isAlertState(group.state);
    body = (
      <div className="flex flex-col gap-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-fg-muted">当前节点</dt>
          <dd className="min-w-0 truncate font-medium select-text">{group.current ?? '—'}</dd>
          <dt className="text-fg-muted">状态</dt>
          <dd className={['flex items-center gap-1.5', alert ? 'text-danger' : ''].join(' ')}>
            {alert && <CircleAlert aria-hidden size={14} />}
            {GROUP_STATE_TEXT[group.state]}
          </dd>
          <dt className="text-fg-muted">上次决策</dt>
          <dd>{group.lastDecisionAt === null ? '—' : formatTime(group.lastDecisionAt)}</dd>
        </dl>
        {group.error !== null && (
          <p role="alert" className="text-xs text-danger">
            {group.error}
          </p>
        )}
        {group.nodes.length > 0 && (
          // 十列指标平时用不上，默认收起，只在排查切换原因时展开
          <details className="group">
            <summary className="flex h-11 w-fit cursor-pointer items-center gap-1 rounded-md text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-accent">
              <ChevronRight aria-hidden size={14} className="text-fg-muted group-open:rotate-90 motion-safe:transition-transform" />
              每个节点的指标与分数
            </summary>
            <div className="mt-2">
              <NodeTable nodes={group.nodes} current={group.current} />
            </div>
          </details>
        )}
        <History events={events} />
      </div>
    );
  }

  return (
    <Panel
      title="运行状态"
      actions={
        <button type="button" className={BUTTON} aria-label="刷新运行状态" onClick={reload}>
          <RotateCw aria-hidden size={15} />
        </button>
      }
    >
      {body}
    </Panel>
  );
}

function NodeTable({
  nodes,
  current,
  compact = false,
}: {
  nodes: readonly NodeEval[];
  current: string | null;
  /** 快照里只看关键列 */
  compact?: boolean;
}) {
  const head = 'px-2 py-1.5 text-left font-medium text-fg-muted whitespace-nowrap';
  const cell = 'px-2 py-1.5 whitespace-nowrap tabular-nums';
  return (
    // 只让表格自己横向滚动，窄窗口下页面不出现横向滚动条
    <div className="overflow-x-auto rounded-md border border-line">
      <table className="w-full text-xs">
        <thead className="border-b border-line bg-surface-2">
          <tr>
            <th scope="col" className={head}>
              节点
            </th>
            <th scope="col" className={head}>
              状态
            </th>
            <th scope="col" className={head}>
              分数
            </th>
            <th scope="col" className={head}>
              延迟中位数
            </th>
            {!compact && (
              <>
                <th scope="col" className={head}>
                  最近延迟
                </th>
                <th scope="col" className={head}>
                  抖动
                </th>
                <th scope="col" className={head}>
                  失败率 10 分钟
                </th>
              </>
            )}
            <th scope="col" className={head}>
              失败率 1 小时
            </th>
            {!compact && (
              <>
                <th scope="col" className={head}>
                  样本
                </th>
                <th scope="col" className={head}>
                  连续失败
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {sortNodes(nodes).map((n) => {
            const isCurrent = n.name === current;
            const noData = n.status === 'noData';
            const m = n.metrics;
            return (
              <tr
                key={n.nodeId}
                aria-current={isCurrent ? 'true' : undefined}
                className={[
                  'border-b border-line last:border-b-0',
                  isCurrent ? 'bg-accent-soft' : '',
                ].join(' ')}
              >
                <td className="max-w-56 truncate px-2 py-1.5 select-text">
                  {isCurrent && <span className="mr-1.5 font-medium text-accent-text">当前</span>}
                  {n.name}
                </td>
                <td
                  className={[
                    cell,
                    n.status === 'ok' ? '' : n.status === 'noData' ? 'text-fg-muted' : 'text-danger',
                  ].join(' ')}
                >
                  {NODE_STATUS_TEXT[n.status]}
                </td>
                <td className={cell}>{formatScore(n.score)}</td>
                <td className={cell}>{noData ? '—' : formatMs(m.latencyP50)}</td>
                {!compact && (
                  <>
                    <td className={cell}>{noData ? '—' : formatMs(m.latencyLast)}</td>
                    <td className={cell}>{noData ? '—' : formatMs(m.jitter)}</td>
                    <td className={cell}>{noData ? '—' : formatRate(m.failRate10m)}</td>
                  </>
                )}
                <td className={cell}>{noData ? '—' : formatRate(m.failRate1h)}</td>
                {!compact && (
                  <>
                    <td className={cell}>{m.samples1h}</td>
                    <td className={cell}>{m.consecutiveFails}</td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function History({ events }: { events: SwitchEvent[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section aria-label="切换历史" className="flex flex-col gap-1">
      <h3 className="text-sm font-medium">切换历史</h3>
      {events.length === 0 ? (
        <p className="text-sm text-fg-muted">还没有切换记录。</p>
      ) : (
        <ul className="flex flex-col">
          {events.map((e) => {
            const expanded = open === e.id;
            return (
              <li key={e.id} className="border-b border-line py-1 last:border-b-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  disabled={e.snapshot === null}
                  onClick={() => {
                    setOpen(expanded ? null : e.id);
                  }}
                  className={[
                    'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-sm',
                    'outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
                    'disabled:cursor-default disabled:hover:bg-transparent motion-safe:transition-colors',
                  ].join(' ')}
                >
                  {expanded ? (
                    <ChevronDown aria-hidden size={14} className="shrink-0 text-fg-muted" />
                  ) : (
                    <ChevronRight aria-hidden size={14} className="shrink-0 text-fg-muted" />
                  )}
                  <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                    {formatTime(e.switchedAt)}
                  </span>
                  <span className="min-w-0 truncate">{e.fromNode ?? '—'}</span>
                  <ArrowRight aria-label="切换到" size={14} className="shrink-0 text-fg-muted" />
                  <span className="min-w-0 truncate font-medium">{e.toNode}</span>
                  <span
                    className={[
                      'ml-auto shrink-0 rounded px-1.5 text-xs',
                      e.reason === 'failover' || e.reason === 'unavailable'
                        ? 'text-danger'
                        : 'text-fg-muted',
                    ].join(' ')}
                  >
                    {REASON_TEXT[e.reason]}
                  </span>
                </button>
                {expanded && e.snapshot !== null && (
                  <div className="mt-1 mb-2 flex flex-col gap-1.5 pl-6">
                    <p className="text-xs text-fg-muted">
                      当时的打分表达式：<code className="font-mono select-text">{e.snapshot.score}</code>
                    </p>
                    <NodeTable nodes={e.snapshot.nodes} current={e.toNode} compact />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
