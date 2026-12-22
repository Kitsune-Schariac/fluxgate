import { useEffect, useMemo, useRef, useState } from 'react';

import { useConnections } from '../hooks/useConnections';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { RoutingController } from '../hooks/useRouting';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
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
import { formatSpeed, rangeOf, REALTIME_POINTS } from '../lib/stats';
import { expireText, formatBytes, usageOf } from '../lib/subscription';
import type { ExitView } from './exit';
import { ExitPicker, PinBroken } from './ExitPicker';
import { FlowMap } from './FlowMap';
import { BigValue, Delay, Meter, Region } from './ui';

/** 路网的速率取最近几次推送的平均：每秒一次，就是 3 秒 */
const SMOOTH = 3;
/** 常用组最多列几个：再多首页就成了第二个代理页 */
const COMMON_GROUP_LIMIT = 6;
// 矮窗口只留三行，把高度让给路网
const EXTRA_ROW = '[@media(max-height:859px)]:nth-[n+4]:hidden';

export function HomePage({
  core,
  traffic,
  view,
  routing: controller,
  delays,
  main,
  onOpenGroup,
}: {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  view: ExitView;
  routing: RoutingController;
  delays: DelaysController;
  main: MainExitController;
  /** 打开代理页并选中这个组（`GLOBAL` 表示全局组） */
  onOpenGroup: (name: string) => void;
}) {
  const toast = useToast();
  const signRef = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const { connections, error } = useConnections();
  const history = useRecent(connections);
  const today = useTodayTraffic();
  const { state: subs } = useSubscriptions();
  const ready = controller.state.status === 'ready' ? controller.state : null;
  const routing = ready?.routing ?? null;
  const nodes = ready?.nodes ?? [];
  const { status } = core;
  const running = status?.core.state === 'running';
  const taken = status !== null && (status.settings.systemProxy || status.settings.tun);
  const down = traffic.down.at(-1) ?? 0;
  const up = traffic.up.at(-1) ?? 0;
  const exit = main.exit;

  const empty = !running ? (
    <>
      <p className="title">{status === null ? '正在读取…' : '内核未运行'}</p>
      {status !== null && (
        <>
          <p className="mt-1 mb-3 text-fg-muted">
            {status.core.state === 'faulted'
              ? status.core.reason
              : status.core.state === 'restarting'
                ? '正在自动重启，稍等一下。'
                : '应用的流量现在不经过 FluxGate。'}
          </p>
          <button type="button" className="btn btn-main" disabled={core.busy} onClick={core.restart}>
            重启内核
          </button>
        </>
      )}
    </>
  ) : error !== null ? (
    <p role="alert" className="text-danger">
      读取连接失败：{error}
    </p>
  ) : !taken ? (
    <>
      <p className="title">没有流量进来</p>
      <p className="mt-1 mb-3 text-fg-muted">系统代理和 TUN 都关着，应用不会经过 FluxGate。</p>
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
    <>
      <p className="title">现在没有流量</p>
      <p className="mt-1 text-fg-muted">有应用联网时，这里会画出它们从哪条路出去。</p>
    </>
  );

  return (
    <div className="page-scroll">
      <h1 className="sr-only">首页</h1>
      <div className="home">
        <section aria-label="实时流量" className="card home-map">
          <div className="flex flex-none items-end gap-8 max-[1000px]:gap-5">
            <div>
              <p className="text-xs text-fg-muted">下载</p>
              <p className="min-w-38">
                <BigValue text={running ? formatSpeed(down) : '—'} />
              </p>
            </div>
            <div>
              <p className="text-xs text-fg-muted">上传</p>
              <p className="min-w-34">
                <BigValue text={running ? formatSpeed(up) : '—'} />
              </p>
            </div>
            <Spark values={running ? traffic.down : []} label={`最近 60 秒的下载速率，现在 ${formatSpeed(down)}`} />
            <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-xs whitespace-nowrap text-fg-muted">
              <dt>今日流量</dt>
              <dd className="text-right text-fg">{today === null ? '—' : formatBytes(today)}</dd>
              <dt>活动连接</dt>
              <dd className="text-right text-fg">{running && connections !== null ? connections.length : '—'}</dd>
              <dt>内核内存</dt>
              <dd className="text-right text-fg">
                {running && traffic.memory !== null ? formatBytes(traffic.memory) : '—'}
              </dd>
            </dl>
          </div>
          {traffic.error !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              订阅实时速率失败：{traffic.error}
            </p>
          )}
          {exit !== null && exit.kind !== 'global' && exit.pinBroken && (
            <div className="mt-2">
              <PinBroken name={main.pinned ?? ''} />
            </div>
          )}
          <FlowMap
            // 内核停了推送也就停了，手里剩的是停之前那一秒的，不能接着画
            history={running ? history : []}
            view={view}
            nodes={nodes}
            delays={delays.delays}
            testing={delays.testing}
            empty={empty}
            signRef={signRef}
            onTest={() => {
              if (view.kind !== 'proxy' || view.name === null) return;
              delays.test([view.name]).catch((e: unknown) => {
                toast.show(errorMessage(e), { tone: 'error' });
              });
            }}
            onSwitch={() => {
              setPicking((v) => !v);
            }}
            onOpenGroup={onOpenGroup}
          />
        </section>

        <div className="home-foot">
          {routing !== null && (
            <CommonGroups
              routing={routing}
              nodes={nodes}
              main={main}
              delays={delays}
              onOpenGroup={onOpenGroup}
            />
          )}
          <Quota
            subscription={
              subs.status === 'ready' && routing !== null
                ? (subs.subscriptions.find((s) => s.id === routing.source.subscriptionId) ?? null)
                : null
            }
          />
          <SwitchEvents routing={routing} />
        </div>
      </div>
      {picking && (view.kind === 'proxy' || view.kind === 'direct') && (
        <ExitPicker
          anchor={signRef}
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
    </div>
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

/** 60 秒速率的缩略线：只看起伏，准确数字在左边 */
function Spark({ values, label }: { values: readonly number[]; label: string }) {
  // 刚打开时不足 60 个点：靠右画，新的点总在最右
  const points = [...Array.from({ length: Math.max(0, REALTIME_POINTS - values.length) }, () => 0), ...values];
  const max = Math.max(1, ...points) * 1.05;
  const line = points
    .map((v, i) => `${((i / (REALTIME_POINTS - 1)) * 100).toFixed(2)},${(60 - (v / max) * 56).toFixed(1)}`)
    .join(' ');
  return (
    <div role="img" aria-label={label} className="spark">
      <svg viewBox="0 0 100 60" preserveAspectRatio="none">
        <polygon points={`0,60 ${line} 100,60`} fill="var(--route-soft)" />
        <polyline
          points={line}
          fill="none"
          stroke="var(--route)"
          strokeWidth="2"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
}

function CommonGroups({
  routing,
  nodes,
  main,
  delays,
  onOpenGroup,
}: {
  routing: Routing;
  nodes: readonly Node[];
  main: MainExitController;
  delays: DelaysController;
  onOpenGroup: (name: string) => void;
}) {
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  // 能手动换的组和引擎接管的组才值得放首页；按配置里的顺序，取前几个
  const groups = routing.groups
    .filter((g) => g.name !== exitName && (g.type === 'select' || g.takenOver || g.smartId !== null))
    .slice(0, COMMON_GROUP_LIMIT);
  return (
    <section aria-labelledby="common-groups" className="card">
      <h2 id="common-groups" className="font-semibold">
        常用代理组
      </h2>
      {groups.length === 0 ? (
        <p className="py-1.5 text-fg-muted">
          {routing.source.kind === 'none' ? '启用订阅后，这里会列出它的代理组。' : '没有别的代理组。'}
        </p>
      ) : (
        <ul>
          {groups.map((g) => {
            const current = main.selections[g.name];
            const final = current === undefined ? undefined : followSelection(main.selections, current);
            return (
              <li key={g.name} className={EXTRA_ROW}>
                <button
                  type="button"
                  className="row-btn"
                  onClick={() => {
                    onOpenGroup(g.name);
                  }}
                >
                  <Region code={nodes.find((n) => n.name === final)?.region} />
                  <span className="w-20 shrink-0 truncate font-semibold">{g.name}</span>
                  <span className="min-w-0 flex-1 truncate text-fg-muted">{current ?? '内核未运行'}</span>
                  {final !== undefined && (
                    <Delay value={delays.delays[final]} testing={delays.testing.has(final)} />
                  )}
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
      <h2 className="truncate font-semibold">{subscription.name}</h2>
      {usage === null ? (
        <p className="py-1.5 text-fg-muted">这个订阅没有提供流量信息</p>
      ) : (
        <>
          <p className="title mt-1">
            {usage.total > 0
              ? `剩 ${formatBytes(Math.max(0, usage.total - usage.used))}`
              : `已用 ${formatBytes(usage.used)}`}
          </p>
          {usage.ratio !== null && <Meter label="主订阅已用流量" ratio={usage.ratio} className="my-2" />}
          <p className="text-xs text-fg-muted">
            {[
              usage.total > 0 ? `已用 ${formatBytes(usage.used)} / ${formatBytes(usage.total)}` : null,
              subscription.expireAt === null ? null : expireText(subscription.expireAt, now),
            ]
              .filter((x) => x !== null)
              .join('，')}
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
    <section aria-label="智能切换" className="card">
      <h2 className="font-semibold">智能切换</h2>
      {events === null ? (
        <p className="py-1.5 text-fg-muted">正在读取…</p>
      ) : events.length === 0 ? (
        <p className="py-1.5 text-fg-muted">还没有切换记录。</p>
      ) : (
        <ul>
          {events.map((e) => (
            <li
              key={`${e.group}-${String(e.id)}`}
              className={['row-btn', EXTRA_ROW].join(' ')}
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
