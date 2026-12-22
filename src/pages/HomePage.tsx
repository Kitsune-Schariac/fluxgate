import { ArrowLeftRight, Pin, Power, TriangleAlert, Zap } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { LatencyDot } from '../components/LatencyDot';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { TimeSeriesChart, type ChartLine } from '../components/TimeSeriesChart';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import { slideFollowers } from '../hooks/useListMotion';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
import { useVpn } from '../hooks/useVpn';
import { REASON_TEXT, formatTime } from '../lib/engine';
import {
  getTrafficTrend,
  listSwitchEvents,
  type CoreMode,
  type GroupView,
  type Node,
  type Routing,
  type Subscription,
  type SwitchEvent,
} from '../lib/ipc';
import { formatSpeed, rangeOf } from '../lib/stats';
import { BUTTON_TALL, CONTROL, PRIMARY_BUTTON_TALL } from '../lib/styles';
import { expireText, formatBytes, usageOf } from '../lib/subscription';

interface HomePageProps {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  /** 还没读到为 null */
  routing: Routing | null;
  delays: DelaysController;
  main: MainExitController;
  /** 打开代理页并选中这个组（`GLOBAL` 表示全局组） */
  onOpenGroup: (name: string) => void;
}

// 模块级常量：图表按它重建，不能每次渲染新建
const RATE_LINES: readonly ChartLine[] = [
  { label: '下载', tone: 'accent' },
  { label: '上传', tone: 'muted' },
];

/** 常用组卡片最多几张：再多首页就成了第二个代理页 */
const COMMON_GROUP_LIMIT = 6;

const CARD = 'rounded-xl bg-surface shadow-sm';

const MODE_OPTIONS: readonly SegmentOption<CoreMode>[] = [
  { value: 'rule', label: '规则' },
  { value: 'global', label: '全局' },
  { value: 'direct', label: '直连' },
];

export function HomePage({ core, traffic, routing, delays, main, onOpenGroup }: HomePageProps) {
  const { state: subs } = useSubscriptions();
  const running = core.status?.core.state === 'running';
  const nodes = subs.status === 'ready' ? subs.nodes : [];

  return (
    <div className="flex flex-col gap-4">
      {/* 手机上内核状态和速率只在首页这张卡片里，不常驻底部（design §2） */}
      <VpnCard core={core} traffic={traffic} />
      <ExitCard
        running={running}
        routing={routing}
        nodes={nodes}
        delays={delays}
        main={main}
        onOpenGroup={onOpenGroup}
      />

      {routing !== null && (
        <CommonGroups
          routing={routing}
          main={main}
          delays={delays}
          onOpenGroup={onOpenGroup}
        />
      )}

      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))] gap-4">
        <QuotaCard
          subscription={
            subs.status === 'ready' && routing !== null
              ? (subs.subscriptions.find((s) => s.id === routing.source.subscriptionId) ?? null)
              : null
          }
        />
        <SwitchEvents routing={routing} />
      </div>
    </div>
  );
}

/**
 * 手机首页的 VPN 卡片：开关 + 状态 + 实时上下行 + 出站模式。
 * 开关走 VpnService 的真命令（未授权先 prepare），状态同时看服务和内核：
 * 服务在跑但内核还没拉起时显示「连接中」（design §5）。
 */
function VpnCard({ core, traffic }: { core: CoreStatusController; traffic: RealtimeTraffic }) {
  const modeLabelId = useId();
  const toast = useToast();
  const vpn = useVpn();
  const status = core.status;
  const settings = status?.settings;
  const coreRunning = status?.core.state === 'running';
  const on = vpn.state?.running ?? false;
  const disabled = status === null || core.busy || vpn.busy;
  const serviceError = vpn.error ?? vpn.state?.error ?? null;
  const stateText = vpn.busy
    ? on
      ? '断开中'
      : '连接中'
    : serviceError !== null && !on
      ? '连接失败'
      : status?.core.state === 'faulted'
        ? '内核故障'
        : on && coreRunning
          ? '已连接'
          : on
            ? '连接中'
            : '未连接';
  const stateTone =
    stateText === '已连接'
      ? 'text-ok'
      : stateText === '内核故障' || stateText === '连接失败'
        ? 'text-danger'
        : 'text-fg-muted';
  const connecting = stateText === '连接中' || stateText === '断开中';
  const connected = stateText === '已连接';

  // 速率那一块随连接出现和消失：卡片高度变了，下面的卡片跟着平移过去，不跳
  const showRate = on && coreRunning;
  const cardRef = useRef<HTMLElement>(null);
  const heightRef = useRef<{ showRate: boolean; height: number } | null>(null);
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const height = card.offsetHeight;
    const last = heightRef.current;
    heightRef.current = { showRate, height };
    if (last === null || last.showRate === showRate || typeof card.animate !== 'function') return;
    slideFollowers(card, last.height - height);
  }, [showRate]);

  const toggle = async () => {
    if (on) {
      await vpn.disconnect();
      return;
    }
    const error = await vpn.connect();
    if (error === null) toast.show('正在连接，等内核起来');
    else toast.show(error, { tone: 'error' });
  };

  return (
    <section ref={cardRef} aria-label="VPN" className={[CARD, 'flex flex-col gap-3 p-4'].join(' ')}>
      <div className="flex items-center gap-3">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="VPN"
          disabled={disabled}
          onClick={() => {
            void toggle();
          }}
          className={[
            'relative isolate flex size-14 shrink-0 items-center justify-center rounded-full outline-none',
            'focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
            'bg-surface-2 disabled:cursor-not-allowed motion-safe:transition-colors motion-safe:duration-300',
            connected ? 'text-accent-fg' : connecting ? 'text-accent-text' : 'text-fg-muted',
            disabled && !connecting ? 'opacity-50' : '',
          ].join(' ')}
        >
          {/* 连上后强调色从中间铺满；断开时收回去。都是 CSS 过渡，状态来回变也接得上 */}
          <span
            aria-hidden
            className={[
              'absolute inset-0 -z-1 rounded-full bg-accent',
              'motion-safe:transition-[scale,opacity] motion-safe:duration-400 motion-safe:ease-[cubic-bezier(.32,.72,0,1)]',
              connected ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
            ].join(' ')}
          />
          {/* 连接中的转圈：连上时收拢进按钮里 */}
          <span
            aria-hidden
            className={[
              'absolute -inset-1 motion-safe:transition-[scale,opacity] motion-safe:duration-300',
              connecting ? 'scale-100 opacity-100' : 'scale-75 opacity-0',
            ].join(' ')}
          >
            <svg
              viewBox="0 0 64 64"
              className={['size-full text-accent', connecting ? 'motion-safe:animate-spin' : ''].join(' ')}
            >
              <circle
                cx="32"
                cy="32"
                r="30.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeDasharray="60 132"
              />
            </svg>
          </span>
          <Power aria-hidden size={26} strokeWidth={2} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-base font-semibold">VPN</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs">
            <span
              aria-hidden
              className={['size-1.5 rounded-full', connected ? 'bg-ok' : 'bg-fg-muted'].join(' ')}
            />
            <span className={stateTone}>{stateText}</span>
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
        <span id={modeLabelId} className="text-sm text-fg-muted">
          出站模式
        </span>
        <SegmentedControl
          labelledBy={modeLabelId}
          options={MODE_OPTIONS}
          value={settings?.mode ?? 'rule'}
          disabled={disabled}
          onChange={(mode) => {
            core.update({ mode });
          }}
        />
      </div>

      {showRate && <Rate traffic={traffic} />}

      {serviceError !== null && (
        <p role="alert" className="text-xs text-danger">
          {serviceError}
        </p>
      )}
      {core.actionError !== null && (
        <p role="alert" className="text-xs text-danger">
          {core.actionError}
        </p>
      )}
    </section>
  );
}

/** 当前出口：主出口组选中的节点、延迟，测速和换节点两个按钮，以及钉选主出口的入口 */
function ExitCard({
  running,
  routing,
  nodes,
  delays,
  main,
  onOpenGroup,
}: {
  running: boolean;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onOpenGroup: (name: string) => void;
}) {
  const toast = useToast();
  const pinId = useId();
  const exit = main.exit;
  const groupName = exit?.kind === 'group' ? exit.name : exit?.kind === 'global' ? 'GLOBAL' : null;
  // 主出口选中的可能又是一个组（例如「节点选择」选了「自动选择」），往下再追一层才是实际节点
  const via = main.current !== null && isGroup(routing, main.current) ? main.current : null;
  const finalNode = via !== null ? (main.selections[via] ?? null) : main.current;
  const node = finalNode === null ? undefined : nodes.find((n) => n.name === finalNode);

  const test = () => {
    const names = finalNode === null ? [] : [finalNode];
    delays.test(names).catch((e: unknown) => {
      toast.show(e instanceof Error ? e.message : String(e), { tone: 'error' });
    });
  };

  return (
    <section aria-label="当前出口" className={[CARD, 'flex flex-col gap-3 p-4'].join(' ')}>
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-fg-muted">
        <span className="text-sm font-semibold text-fg">当前出口</span>
        {exit?.kind === 'group' && (
          <span>
            {exit.name} · {exit.pinned ? '已钉为主出口' : '未命中其他规则的流量都走这里'}
          </span>
        )}
        {exit?.kind === 'global' && <span>GLOBAL · 全局模式下所有流量都走这里</span>}
      </p>

      {exit !== null && exit.kind !== 'global' && exit.pinBroken && (
        <p className="flex items-start gap-1.5 text-xs text-warn">
          <TriangleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
          钉选的组「{main.pinned}」不在当前配置里，暂时改用 MATCH 指向的组
        </p>
      )}

      {exit === null ? (
        <p className="text-sm text-fg-muted">正在读取…</p>
      ) : exit.kind === 'direct' ? (
        <div>
          <p className="text-2xl font-semibold tracking-tight">直连</p>
          <p className="mt-1 text-sm text-fg-muted">
            {routing?.source.kind === 'none'
              ? '还没有启用任何订阅，所有流量都直连。'
              : '未命中规则的流量不走代理。'}
          </p>
        </div>
      ) : !running ? (
        <p className="text-sm text-fg-muted">内核未运行</p>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-3">
            <RegionBadge region={node?.region ?? null} large />
            <p className="min-w-0 truncate text-2xl font-semibold tracking-tight select-text">
              {finalNode ?? '—'}
            </p>
          </div>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
            {via !== null && <span>经由 {via}</span>}
            {node !== undefined && <span className="font-mono text-xs">{node.type}</span>}
            {finalNode !== null && (
              <span className="text-fg">
                <LatencyDot delay={delays.delays[finalNode]} testing={delays.testing.has(finalNode)} />
              </span>
            )}
          </p>
          <div className="mt-auto flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON_TALL}
              disabled={finalNode === null}
              onClick={test}
            >
              <Zap aria-hidden size={14} />
              测速
            </button>
            {groupName !== null && (
              <button
                type="button"
                className={PRIMARY_BUTTON_TALL}
                onClick={() => {
                  onOpenGroup(groupName);
                }}
              >
                <ArrowLeftRight aria-hidden size={14} />
                换节点
              </button>
            )}
          </div>
        </>
      )}

      {routing !== null && exit?.kind !== 'global' && (
        <label
          htmlFor={pinId}
          className="mt-1 flex items-center gap-2 border-t border-line pt-3 text-sm text-fg-muted"
        >
          <Pin aria-hidden size={13} />
          主出口
          <select
            id={pinId}
            className={[CONTROL, 'min-w-0 flex-1'].join(' ')}
            value={main.pinned ?? ''}
            onChange={(e) => {
              main.pin(e.target.value === '' ? null : e.target.value);
            }}
          >
            <option value="">自动（MATCH 指向的组）</option>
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
      )}
    </section>
  );
}

/** VPN 卡片里的实时速率：两个数字、最近一分钟的曲线，以及今日流量和内核内存 */
function Rate({ traffic }: { traffic: RealtimeTraffic }) {
  const { xs, up, down, memory, error } = traffic;
  const lastDown = down.at(-1) ?? 0;
  const lastUp = up.at(-1) ?? 0;
  const today = useTodayTraffic();

  return (
    <div role="group" aria-label="实时速率" className="fade-in flex flex-col gap-2 border-t border-line pt-3">
      <dl className="grid grid-cols-2 gap-x-4">
        <div>
          <dt className="text-xs text-fg-muted">下载</dt>
          <dd className="text-xl font-semibold tracking-tight text-accent-text tabular-nums">
            {formatSpeed(lastDown)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">上传</dt>
          <dd className="text-xl font-semibold tracking-tight tabular-nums">{formatSpeed(lastUp)}</dd>
        </div>
      </dl>
      <TimeSeriesChart
        lines={RATE_LINES}
        xs={xs}
        data={[down, up]}
        formatValue={formatSpeed}
        label={`最近 60 秒的速率：当前下载 ${formatSpeed(lastDown)}，上传 ${formatSpeed(lastUp)}`}
        height={56}
        bare
      />
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted tabular-nums">
        <span>今日 {today === null ? '—' : formatBytes(today)}</span>
        <span>内核内存 {memory === null ? '—' : formatBytes(memory)}</span>
      </p>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          订阅实时速率失败：{error}
        </p>
      )}
    </div>
  );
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
  main,
  delays,
  onOpenGroup,
}: {
  routing: Routing;
  main: MainExitController;
  delays: DelaysController;
  onOpenGroup: (name: string) => void;
}) {
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  // 能手动换的组和引擎接管的组才值得放首页；按配置里的顺序，取前几个
  const groups = routing.groups
    .filter((g) => g.name !== exitName && (g.type === 'select' || g.takenOver || g.smartId !== null))
    .slice(0, COMMON_GROUP_LIMIT);
  if (groups.length === 0) return null;

  return (
    <section aria-labelledby="common-groups" className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-2">
        <h2 id="common-groups" className="text-base font-semibold">
          常用代理组
        </h2>
        <span className="text-xs text-fg-muted">点开直接换节点</span>
      </div>
      <ul className="grid grid-cols-2 gap-3">
        {groups.map((g) => {
          const current = main.selections[g.name] ?? null;
          const final = current !== null && isGroup(routing, current) ? (main.selections[current] ?? current) : current;
          return (
            <li key={g.name}>
              <button
                type="button"
                onClick={() => {
                  onOpenGroup(g.name);
                }}
                className={[
                  CARD,
                  'flex w-full flex-col gap-1 px-3 py-3 text-left outline-none',
                  'hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                ].join(' ')}
              >
                <span className="flex w-full items-center gap-2 text-xs text-fg-muted">
                  <span className="flex min-w-0 flex-1">
                    <span data-nav-title className="truncate">
                      {g.name}
                    </span>
                  </span>
                </span>
                <span className="w-full truncate text-sm font-semibold">{current ?? '—'}</span>
                <span className="flex w-full items-center justify-between gap-2 text-xs text-fg-muted">
                  {final === null ? (
                    '内核未运行'
                  ) : (
                    <LatencyDot delay={delays.delays[final]} testing={delays.testing.has(final)} />
                  )}
                  {groupKindText(g)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function QuotaCard({ subscription }: { subscription: Subscription | null }) {
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  if (subscription === null) return null;
  const usage = usageOf(subscription);

  return (
    <section aria-label="主订阅流量" className={[CARD, 'flex flex-col gap-2.5 p-4'].join(' ')}>
      <p className="flex items-baseline gap-2">
        <span className="truncate text-sm font-semibold">{subscription.name}</span>
        <span className="text-xs text-fg-muted">主订阅</span>
      </p>
      {usage === null ? (
        <p className="text-sm text-fg-muted">这个订阅没有提供流量信息</p>
      ) : (
        <>
          <p className="flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">
              {usage.total > 0 ? formatBytes(Math.max(0, usage.total - usage.used)) : formatBytes(usage.used)}
            </span>
            <span className="text-sm text-fg-muted">{usage.total > 0 ? '剩余' : '已用'}</span>
          </p>
          {usage.ratio !== null && (
            <div
              role="progressbar"
              aria-label="主订阅已用流量"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(usage.ratio * 100)}
              className="h-1.5 overflow-hidden rounded-full bg-surface-2"
            >
              <div
                className={['h-full rounded-full', usage.ratio >= 0.9 ? 'bg-danger' : 'bg-accent'].join(' ')}
                style={{ width: `${String(Math.max(usage.ratio * 100, 2))}%` }}
              />
            </div>
          )}
          <p className="flex flex-wrap gap-x-4 text-xs text-fg-muted tabular-nums">
            {usage.total > 0 && (
              <span>
                已用 {formatBytes(usage.used)} / {formatBytes(usage.total)}
              </span>
            )}
            {subscription.expireAt !== null && <span>{expireText(subscription.expireAt, now)}</span>}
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
      list.map((group) =>
        listSwitchEvents(group, 3).then((es) => es.map((e) => ({ ...e, group }))),
      ),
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
    <section aria-label="智能切换" className={[CARD, 'flex flex-col gap-2 p-4'].join(' ')}>
      <p className="flex items-baseline gap-2">
        <span className="text-sm font-semibold">智能切换</span>
        <span className="text-xs text-fg-muted">引擎最近的决定</span>
      </p>
      {events === null ? (
        <p className="text-sm text-fg-muted">正在读取…</p>
      ) : events.length === 0 ? (
        <p className="text-sm text-fg-muted">还没有切换记录。</p>
      ) : (
        <ul className="flex flex-col">
          {events.map((e) => (
            <li
              key={`${e.group}-${String(e.id)}`}
              className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 border-t border-line py-1.5 text-sm first:border-t-0"
            >
              <span className="font-mono text-xs leading-5 text-fg-muted">{formatTime(e.switchedAt)}</span>
              <span className="min-w-0">
                <span className="font-medium">{e.group}</span>
                <span className="text-fg-muted"> {e.fromNode ?? '—'} → </span>
                <span className="select-text">{e.toNode}</span>
                <span className="text-fg-muted"> · {REASON_TEXT[e.reason]}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RegionBadge({ region, large = false }: { region: string | null; large?: boolean }) {
  return (
    <span
      className={[
        'inline-flex shrink-0 items-center justify-center rounded-md bg-surface-2 font-mono font-semibold text-fg-muted',
        large ? 'h-7 min-w-10 px-1.5 text-sm' : 'h-5 min-w-8 px-1 text-xs',
      ].join(' ')}
    >
      {region ?? '—'}
    </span>
  );
}

function groupKindText(group: GroupView): ReactNode {
  if (group.smartId !== null) return <span>自建</span>;
  if (group.takenOver) return <span>智能</span>;
  return null;
}

function isGroup(routing: Routing | null, name: string): boolean {
  return routing?.groups.some((g) => g.name === name) ?? false;
}
