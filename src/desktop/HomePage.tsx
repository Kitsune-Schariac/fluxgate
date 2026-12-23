import { useEffect, useMemo, useRef, useState } from 'react';

import { AppList } from '../components/AppList';
import { RateCurve, RateValue } from '../components/RateCurve';
import { DelayTag, Meter, Region } from '../components/ui';
import { useConnections } from '../hooks/useConnections';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { RoutingController } from '../hooks/useRouting';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
import { summarizeApps } from '../lib/apps';
import { formatTime, REASON_TEXT } from '../lib/engine';
import {
  errorMessage,
  getTrafficTrend,
  listSwitchEvents,
  type ConnectionView,
  type Node,
  type Routing,
  type Subscription,
  type SwitchEvent,
} from '../lib/ipc';
import { followSelection } from '../lib/mainExit';
import { protocolName } from '../lib/nodes';
import { rangeOf } from '../lib/stats';
import { expireText, formatBytes, usageOf } from '../lib/subscription';
import type { PageId } from '../navigation';
import type { ExitView } from './exit';
import { ExitPicker, PinBroken } from './ExitPicker';

/** 程序的速率取最近几次推送的平均：每秒一次，就是 3 秒 */
const SMOOTH = 3;
/** 首页只列用得最多的几个程序，其余去连接页看 */
const APP_LIMIT = 8;
/** 常用组最多列几个：再多首页就成了第二个代理页 */
const COMMON_GROUP_LIMIT = 5;

export function HomePage({
  core,
  traffic,
  view,
  routing: controller,
  delays,
  main,
  onOpenGroup,
  onGo,
}: {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  view: ExitView;
  routing: RoutingController;
  delays: DelaysController;
  main: MainExitController;
  /** 打开代理页并选中这个组（`GLOBAL` 表示全局组） */
  onOpenGroup: (name: string) => void;
  onGo: (page: PageId) => void;
}) {
  const { connections, error } = useConnections();
  const history = useRecent(connections);
  const { state: subs } = useSubscriptions();
  const ready = controller.state.status === 'ready' ? controller.state : null;
  const routing = ready?.routing ?? null;
  const nodes = ready?.nodes ?? [];
  const { status } = core;
  const running = status?.core.state === 'running';
  const taken = status !== null && (status.settings.systemProxy || status.settings.tun);
  // 内核停了推送也就停了，手里剩的是停之前那一秒的，不能接着列
  const apps = useMemo(() => (running ? summarizeApps(history) : []), [running, history]);

  return (
    <div className="page-scroll">
      <h1 className="sr-only">首页</h1>
      <div className="home">
        <ExitCard
          core={core}
          traffic={traffic}
          view={view}
          routing={routing}
          nodes={nodes}
          delays={delays}
          main={main}
          onOpenGroup={onOpenGroup}
        />

        <section aria-labelledby="home-apps" className="card">
          <div className="card-head">
            <h2 id="home-apps">正在用网的程序</h2>
            {running && connections !== null && connections.length > 0 && (
              <button
                type="button"
                className="text-accent-text hover:underline"
                onClick={() => {
                  onGo('conn');
                }}
              >
                全部 {connections.length} 条连接
              </button>
            )}
          </div>
          {error !== null ? (
            <p role="alert" className="text-danger">
              读取连接失败：{error}
            </p>
          ) : apps.length > 0 ? (
            <AppList apps={apps.slice(0, APP_LIMIT)} onOpenGroup={onOpenGroup} />
          ) : !running ? (
            <p className="text-fg-muted">内核运行后，这里会列出正在用网的程序。</p>
          ) : !taken ? (
            <>
              <p className="mb-3 text-fg-muted">
                系统代理和 TUN 都关着，应用不会经过 FluxGate。打开后，这里会列出正在用网的程序。
              </p>
              <button
                type="button"
                className="btn btn-main"
                disabled={core.busy}
                onClick={() => {
                  core.update({ systemProxy: true });
                }}
              >
                打开系统代理
              </button>
            </>
          ) : (
            <p className="text-fg-muted">现在没有流量。有应用联网时，这里会列出它们从哪出去。</p>
          )}
        </section>

        <div className="home-side">
          <Quota
            subscription={
              subs.status === 'ready' && routing !== null
                ? (subs.subscriptions.find((s) => s.id === routing.source.subscriptionId) ?? null)
                : null
            }
          />
          {routing !== null && (
            <CommonGroups
              routing={routing}
              nodes={nodes}
              main={main}
              onOpenGroup={onOpenGroup}
            />
          )}
        </div>
        <SwitchEvents routing={routing} />
      </div>
    </div>
  );
}

/** 从哪出去、多快。没在工作时写清为什么，按钮就是下一步该做的事 */
function ExitCard({
  core,
  traffic,
  view,
  routing,
  nodes,
  delays,
  main,
  onOpenGroup,
}: {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  view: ExitView;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onOpenGroup: (name: string) => void;
}) {
  const toast = useToast();
  const pickRef = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const today = useTodayTraffic();
  const { status } = core;
  const running = status?.core.state === 'running';
  const taken = status !== null && (status.settings.systemProxy || status.settings.tun);
  const down = traffic.down.at(-1) ?? 0;
  const up = traffic.up.at(-1) ?? 0;
  // 两个开关都关着，局域网设备或手动填了端口的程序照样会用：有流量就照画
  const live = running && (taken || down + up > 0);
  const stopped = status !== null && !running;
  const pickable = view.kind === 'proxy' || (view.kind === 'direct' && view.reason === 'match');
  const testing = view.kind === 'proxy' && view.name !== null && delays.testing.has(view.name);

  const name = stopped
    ? status.core.state === 'restarting'
      ? '正在自动重启'
      : status.core.state === 'faulted'
        ? '内核故障'
        : '内核未运行'
    : view.kind === 'loading'
      ? '正在读取…'
      : view.kind === 'direct'
        ? '直连'
        : view.kind === 'proxy'
          ? (view.name ?? view.group)
          : '内核未运行';
  const note = stopped
    ? status.core.state === 'faulted'
      ? status.core.reason
      : '应用的流量现在不经过 FluxGate'
    : view.kind === 'proxy'
      ? [taken ? '当前出口' : '打开后走这个出口', [view.group, view.via].filter((x) => x !== null).join(' › ')].join(
          ' · ',
        )
      : view.kind === 'direct'
        ? { mode: '出站模式是直连，流量不经代理。', match: '没命中规则的流量走直连。', empty: '还没有启用任何订阅，所有流量都直连。' }[
            view.reason
          ]
        : '当前出口';

  return (
    <section aria-label="当前出口" className="card home-exit">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p
            className={['truncate text-xs leading-4', stopped ? 'text-danger' : 'text-fg-muted'].join(' ')}
            title={note}
          >
            {note}
          </p>
          <div className="mt-1 flex h-7 items-center gap-2">
            {!stopped && view.kind === 'proxy' && <Region code={view.node?.region} large />}
            <span className="big min-w-0 truncate" title={name}>
              {name}
            </span>
            {!stopped && view.kind === 'proxy' && view.name !== null && (
              <>
                <DelayTag value={delays.delays[view.name]} testing={testing} />
                {view.node !== undefined && <span className="tag">{protocolName(view.node.type)}</span>}
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          {stopped ? (
            <button type="button" className="btn btn-main" disabled={core.busy} onClick={core.restart}>
              重启内核
            </button>
          ) : (
            <>
              {view.kind === 'proxy' && view.name !== null && (
                <button
                  type="button"
                  className="btn"
                  disabled={testing}
                  onClick={() => {
                    delays.test([view.name ?? '']).catch((e: unknown) => {
                      toast.show(errorMessage(e), { tone: 'error' });
                    });
                  }}
                >
                  测速
                </button>
              )}
              {pickable && (
                <button
                  ref={pickRef}
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={picking}
                  className="btn btn-main"
                  onClick={() => {
                    setPicking((v) => !v);
                  }}
                >
                  换出口
                </button>
              )}
            </>
          )}
        </div>
      </div>
      <div className="flex items-baseline gap-8 max-[1000px]:gap-6">
        <RateValue kind="down" value={live ? down : null} />
        <RateValue kind="up" value={live ? up : null} />
        <span className="flex-1" />
        <span className="truncate text-xs text-fg-muted">
          {[
            today === null ? null : `今日 ${formatBytes(today)}`,
            running && traffic.memory !== null ? `内核内存 ${formatBytes(traffic.memory)}` : null,
          ]
            .filter((x) => x !== null)
            .join(' · ')}
        </span>
      </div>
      {traffic.error !== null && (
        <p role="alert" className="text-xs text-danger">
          订阅实时速率失败：{traffic.error}
        </p>
      )}
      {main.exit !== null && main.exit.kind !== 'global' && main.exit.pinBroken && (
        <PinBroken name={main.pinned ?? ''} />
      )}
      <RateCurve down={traffic.down} up={traffic.up} live={live} className="-mx-5 mt-auto h-22" />
      {picking && pickable && (
        <ExitPicker
          anchor={pickRef}
          view={view}
          routing={routing}
          nodes={nodes}
          delays={delays}
          main={main}
          onClose={() => {
            setPicking(false);
          }}
          onOpenGroup={onOpenGroup}
        />
      )}
    </section>
  );
}

/** 最近几次推送。推送对象每次都是新的，变了就追加 */
function useRecent(connections: ConnectionView[] | null): readonly (readonly ConnectionView[])[] {
  const [seen, setSeen] = useState<ConnectionView[] | null>(null);
  const [history, setHistory] = useState<ConnectionView[][]>([]);
  if (connections !== null && connections !== seen) {
    setSeen(connections);
    setHistory((prev) => [...prev, connections].slice(-SMOOTH));
  }
  return history;
}

/** 今天 0 点到现在的总流量（上下行合计）。读不到就不显示，不打扰首页 */
function useTodayTraffic(): number | null {
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const { from } = rangeOf('today', new Date());
    getTrafficTrend(from, Math.floor(Date.now() / 1000), 'hour')
      .then((points) => {
        if (!cancelled) setTotal(points.reduce((sum, p) => sum + p.upload + p.download, 0));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return total;
}

function CommonGroups({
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
    <section aria-labelledby="common-groups" className="card">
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

function Quota({ subscription }: { subscription: Subscription | null }) {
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
function SwitchEvents({ routing }: { routing: Routing | null }) {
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
    <section aria-label="智能切换" className="card home-events">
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
