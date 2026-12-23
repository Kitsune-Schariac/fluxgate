// 首页的几张卡片，桌面和手机共用
import { TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type { MainExitController } from '../hooks/useMainExit';
import { formatTime, REASON_TEXT } from '../lib/engine';
import { listSwitchEvents, type Node, type Routing, type Subscription, type SwitchEvent } from '../lib/ipc';
import { followSelection } from '../lib/mainExit';
import { expireText, formatBytes, usageOf } from '../lib/subscription';
import { Meter, Region } from './ui';

/** 常用组最多列几个：再多首页就成了第二个代理页 */
const COMMON_GROUP_LIMIT = 5;

export function CommonGroups({
  routing,
  nodes,
  main,
  onOpenGroup,
}: {
  routing: Routing;
  nodes: readonly Node[];
  main: MainExitController;
  onOpenGroup: (name: string) => void;
}) {
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  // 能手动换的组和引擎接管的组才值得放首页；按配置里的顺序，取前几个
  const groups = routing.groups
    .filter((g) => g.name !== exitName && (g.type === 'select' || g.takenOver || g.smartId !== null))
    .slice(0, COMMON_GROUP_LIMIT);
  return (
    <section aria-labelledby="common-groups" className="card card-list">
      <div className="card-head">
        <h2 id="common-groups">常用代理组</h2>
      </div>
      {groups.length === 0 ? (
        <p className="text-fg-muted">
          {routing.source.kind === 'none' ? '启用订阅后，这里会列出它的代理组。' : '没有别的代理组。'}
        </p>
      ) : (
        <ul>
          {groups.map((g) => {
            const current = main.selections[g.name];
            const final = current === undefined ? undefined : followSelection(main.selections, current);
            return (
              <li key={g.name}>
                <button
                  type="button"
                  className="row-btn"
                  title={`${g.name}：${current ?? '内核未运行'}`}
                  onClick={() => {
                    onOpenGroup(g.name);
                  }}
                >
                  <Region code={nodes.find((n) => n.name === final)?.region} />
                  <span className="max-w-24 shrink-0 truncate">{g.name}</span>
                  <span className="min-w-0 flex-1 truncate text-right text-xs text-fg-muted">
                    {current ?? '内核未运行'}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function Quota({ subscription }: { subscription: Subscription | null }) {
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  if (subscription === null) return null;
  const usage = usageOf(subscription);
  return (
    <section aria-label="主订阅流量" className="card">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="truncate font-semibold">{subscription.name}</h2>
        {subscription.expireAt !== null && (
          // 右栏窄，只写还剩多久，日期放提示里
          <span className="shrink-0 text-xs text-fg-muted" title={expireText(subscription.expireAt, now)}>
            {subscription.expireAt <= now
              ? '已过期'
              : `剩 ${String(Math.floor((subscription.expireAt - now) / 86400))} 天`}
          </span>
        )}
      </div>
      {usage === null ? (
        <p className="mt-2 text-fg-muted">这个订阅没有提供流量信息</p>
      ) : (
        <>
          {usage.ratio !== null && <Meter label="主订阅已用流量" ratio={usage.ratio} className="mt-4" />}
          <p className="mt-3 flex items-baseline justify-between gap-3">
            <span>
              {usage.total > 0
                ? `剩 ${formatBytes(Math.max(0, usage.total - usage.used))}`
                : `已用 ${formatBytes(usage.used)}`}
            </span>
            {usage.total > 0 && (
              <span className="truncate text-xs text-fg-muted">
                已用 {formatBytes(usage.used)} / {formatBytes(usage.total)}
              </span>
            )}
          </p>
        </>
      )}
    </section>
  );
}

/** 智能切换的最近几次决定：各接管组最近 3 条合并后按时间取最新的 */
export function SwitchEvents({ routing }: { routing: Routing | null }) {
  const names = useMemo(
    () => (routing === null ? [] : routing.groups.filter((g) => g.takenOver).map((g) => g.name)),
    [routing],
  );
  const key = names.join('\n');
  const [events, setEvents] = useState<(SwitchEvent & { group: string })[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const list = key === '' ? [] : key.split('\n');
    Promise.all(
      list.map((group) => listSwitchEvents(group, 3).then((es) => es.map((e) => ({ ...e, group })))),
    )
      .then((all) => {
        if (cancelled) return;
        setEvents(
          all
            .flat()
            .sort((a, b) => b.switchedAt - a.switchedAt)
            .slice(0, 4),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key]);

  if (names.length === 0) return null;
  return (
    <section aria-label="智能切换" className="card card-list home-events">
      <div className="card-head">
        <h2>智能切换</h2>
      </div>
      {events === null ? (
        <p className="text-fg-muted">正在读取…</p>
      ) : events.length === 0 ? (
        <p className="text-fg-muted">还没有切换记录。</p>
      ) : (
        <ul>
          {events.map((e) => (
            <li
              key={`${e.group}-${String(e.id)}`}
              className="row-btn"
              title={`${e.group}：${e.fromNode ?? '—'} → ${e.toNode}，${REASON_TEXT[e.reason]}`}
            >
              <span className="shrink-0 text-xs text-fg-muted">{formatTime(e.switchedAt).slice(0, -3)}</span>
              <span className="min-w-0 flex-1 truncate">
                {e.group} → {e.toNode}
              </span>
              <span
                className={[
                  'shrink-0 text-xs',
                  e.reason === 'failover' || e.reason === 'unavailable' ? 'text-warn' : 'text-fg-muted',
                ].join(' ')}
              >
                {REASON_TEXT[e.reason]}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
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
