import { ArrowRight, ChevronRight, CircleAlert, RotateCw } from 'lucide-react';
import { useState } from 'react';

import { useSmartGroupStatus } from '../hooks/useSmartGroupStatus';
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
} from '../lib/engine';
import type { NodeEval, SwitchEvent } from '../lib/ipc';

/** 收起时表里先列几个节点：前几名才是引擎在比的 */
const TOP = 6;

/** 引擎管的组：谁在用、每个节点几分、最近为什么换 */
export function SmartRuntime({ groupName, note }: { groupName: string; note: string }) {
  const { runtime, reload } = useSmartGroupStatus(groupName);
  const [full, setFull] = useState(false);

  return (
    <section aria-label="运行状态" className="card">
      <div className="flex items-center gap-2">
        <h3 className="shrink-0 font-semibold">引擎打分</h3>
        <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" title={note}>
          越低越好。{note}
        </span>
        <button
          type="button"
          className="icon-btn -my-1"
          aria-label="刷新运行状态"
          title="刷新"
          onClick={reload}
        >
          <RotateCw aria-hidden size={16} />
        </button>
      </div>
      {runtime.status === 'loading' ? (
        <p className="mt-2 text-fg-muted">正在读取…</p>
      ) : runtime.status === 'error' ? (
        <p role="alert" className="mt-2 text-danger">
          读取运行状态失败：{runtime.message}
        </p>
      ) : (
        <>
          <dl className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
            <div className="flex min-w-0 gap-2">
              <dt className="shrink-0 text-fg-muted">当前节点</dt>
              <dd className="truncate font-semibold select-text">{runtime.group.current ?? '—'}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 text-fg-muted">状态</dt>
              <dd
                className={[
                  'flex items-center gap-1',
                  isAlertState(runtime.group.state) ? 'text-danger' : '',
                ].join(' ')}
              >
                {isAlertState(runtime.group.state) && <CircleAlert aria-hidden size={16} />}
                {GROUP_STATE_TEXT[runtime.group.state]}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 text-fg-muted">上次决策</dt>
              <dd>{runtime.group.lastDecisionAt === null ? '—' : formatTime(runtime.group.lastDecisionAt)}</dd>
            </div>
          </dl>
          {runtime.group.error !== null && (
            <p role="alert" className="mt-1 text-danger">
              {runtime.group.error}
            </p>
          )}
          {runtime.group.nodes.length > 0 && (
            <>
              <NodeTable nodes={runtime.group.nodes} current={runtime.group.current} full={full} limit={!full} />
              <button
                type="button"
                className="btn btn-quiet mt-1 -ml-3"
                aria-expanded={full}
                onClick={() => {
                  setFull((v) => !v);
                }}
              >
                <ChevronRight aria-hidden size={16} className={full ? 'rotate-90' : ''} />
                {full ? '收起' : `看全部 ${String(runtime.group.nodes.length)} 个节点和全部指标`}
              </button>
            </>
          )}
          <History events={runtime.events} />
        </>
      )}
    </section>
  );
}

function NodeTable({
  nodes,
  current,
  full,
  limit,
}: {
  nodes: readonly NodeEval[];
  current: string | null;
  /** 全部指标，否则只看关键几列 */
  full: boolean;
  limit: boolean;
}) {
  const sorted = sortNodes(nodes);
  const shown = limit ? sorted.slice(0, TOP) : sorted;
  const worst = Math.max(1, ...shown.map((n) => n.score ?? 0));
  return (
    // 全部指标有十列，窄窗口下只让表格自己横向滚动
    <div className="mt-1 overflow-x-auto">
      <table className="data">
        <thead>
          <tr>
            <th scope="col">节点</th>
            <th scope="col">分数</th>
            {full && <th scope="col">状态</th>}
            <th scope="col" className="num">
              延迟中位数
            </th>
            {full && (
              <>
                <th scope="col" className="num">
                  最近延迟
                </th>
                <th scope="col" className="num">
                  抖动
                </th>
                <th scope="col" className="num">
                  10 分钟失败率
                </th>
              </>
            )}
            <th scope="col" className="num">
              1 小时失败率
            </th>
            {full && (
              <>
                <th scope="col" className="num">
                  样本
                </th>
                <th scope="col" className="num">
                  连续失败
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {shown.map((n) => {
            const isCurrent = n.name === current;
            const m = n.metrics;
            const ms = (v: number) => (n.status === 'noData' ? '—' : formatMs(v));
            const rate = (v: number) => (n.status === 'noData' ? '—' : formatRate(v));
            return (
              <tr key={n.nodeId} aria-current={isCurrent ? 'true' : undefined}>
                <td className={['max-w-52 truncate select-text', isCurrent ? 'font-semibold' : ''].join(' ')}>
                  {n.name}
                  {isCurrent && <span className="ml-2 text-xs text-accent-text">当前</span>}
                </td>
                <td>
                  {n.status === 'ok' && n.score !== null ? (
                    <>
                      <span aria-hidden className={['score', isCurrent ? 'score-current' : ''].join(' ')}>
                        <i style={{ width: `${Math.max(2, (n.score / worst) * 100)}%` }} />
                      </span>
                      {formatScore(n.score)}
                    </>
                  ) : (
                    <span className={n.status === 'noData' ? 'text-fg-muted' : 'text-danger'}>
                      {NODE_STATUS_TEXT[n.status]}
                    </span>
                  )}
                </td>
                {full && (
                  <td className={n.status === 'ok' || n.status === 'noData' ? 'text-fg-muted' : 'text-danger'}>
                    {NODE_STATUS_TEXT[n.status]}
                  </td>
                )}
                <td className="num">{ms(m.latencyP50)}</td>
                {full && (
                  <>
                    <td className="num">{ms(m.latencyLast)}</td>
                    <td className="num">{ms(m.jitter)}</td>
                    <td className="num">{rate(m.failRate10m)}</td>
                  </>
                )}
                <td className="num">{rate(m.failRate1h)}</td>
                {full && (
                  <>
                    <td className="num">{m.samples1h}</td>
                    <td className="num">{m.consecutiveFails}</td>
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

function History({ events }: { events: readonly SwitchEvent[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section aria-label="切换历史" className="mt-2 border-t border-line pt-3">
      <h3 className="font-semibold">切换历史</h3>
      {events.length === 0 ? (
        <p className="mt-1 text-fg-muted">还没有切换记录。</p>
      ) : (
        <ul className="mt-1">
          {events.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                className="row-btn disabled:cursor-default"
                aria-expanded={open === e.id}
                disabled={e.snapshot === null}
                onClick={() => {
                  setOpen(open === e.id ? null : e.id);
                }}
              >
                <ChevronRight
                  aria-hidden
                  size={16}
                  className={[
                    'shrink-0 text-fg-muted',
                    open === e.id ? 'rotate-90' : '',
                    e.snapshot === null ? 'invisible' : '',
                  ].join(' ')}
                />
                <span className="shrink-0 text-xs text-fg-muted">{formatTime(e.switchedAt)}</span>
                <span className="min-w-0 truncate">{e.fromNode ?? '—'}</span>
                <ArrowRight aria-label="切换到" size={16} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 truncate font-semibold">{e.toNode}</span>
                <span
                  className={[
                    'ml-auto shrink-0 text-xs',
                    e.reason === 'failover' || e.reason === 'unavailable' ? 'text-warn' : 'text-fg-muted',
                  ].join(' ')}
                >
                  {REASON_TEXT[e.reason]}
                </span>
              </button>
              {open === e.id && e.snapshot !== null && (
                <div className="mb-2 pl-6">
                  <p className="text-xs text-fg-muted">
                    当时的打分表达式：<code className="font-mono select-text">{e.snapshot.score}</code>
                  </p>
                  <NodeTable nodes={e.snapshot.nodes} current={e.toNode} full={false} limit={false} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
