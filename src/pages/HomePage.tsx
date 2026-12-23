import { useId, useLayoutEffect, useRef } from 'react';

import { AppList } from '../components/AppList';
import { CommonGroups, PinBroken, Quota, SwitchEvents } from '../components/HomeCards';
import { RateCurve, RateValue } from '../components/RateCurve';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { DelayTag, Region } from '../components/ui';
import { useAndroidApps } from '../hooks/useAndroidApps';
import { useApps } from '../hooks/useApps';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import { slideFollowers } from '../hooks/useListMotion';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
import { useTodayTraffic } from '../hooks/useTodayTraffic';
import { useVpn, type VpnController } from '../hooks/useVpn';
import { describeExit } from '../lib/exitView';
import { errorMessage, type CoreMode, type Node, type Routing } from '../lib/ipc';
import { latencyText } from '../lib/latency';
import { protocolName } from '../lib/nodes';
import { formatBytes } from '../lib/subscription';
import type { PageId } from '../navigation';

interface HomePageProps {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  /** 还没读到为 null */
  routing: Routing | null;
  delays: DelaysController;
  main: MainExitController;
  /** 打开代理页并选中这个组（`GLOBAL` 表示全局组） */
  onOpenGroup: (name: string) => void;
  onOpenPage: (page: PageId) => void;
}

/** 首页只列用得最多的几个程序，其余去连接页看 */
const APP_LIMIT = 6;

const MODE_OPTIONS: readonly SegmentOption<CoreMode>[] = [
  { value: 'rule', label: '规则' },
  { value: 'global', label: '全局' },
  { value: 'direct', label: '直连' },
];

export function HomePage({ core, traffic, routing, delays, main, onOpenGroup, onOpenPage }: HomePageProps) {
  const vpn = useVpn();
  const { state: subs } = useSubscriptions();
  const nodes = subs.status === 'ready' ? subs.nodes : [];
  // 服务在跑但内核还没拉起时不算连上
  const connected = (vpn.state?.running ?? false) && core.status?.core.state === 'running';

  return (
    <div className="flex flex-col gap-3">
      <ConnectCard core={core} vpn={vpn} connected={connected} />
      <ExitCard
        core={core}
        connected={connected}
        traffic={traffic}
        routing={routing}
        nodes={nodes}
        delays={delays}
        main={main}
        onOpenGroup={onOpenGroup}
        onOpenPage={onOpenPage}
      />
      <Apps connected={connected} onOpenGroup={onOpenGroup} onOpenPage={onOpenPage} />
      {routing !== null && (
        <CommonGroups routing={routing} nodes={nodes} main={main} onOpenGroup={onOpenGroup} />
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
  );
}

/**
 * 连接开关和出站模式。开关走 VpnService 的真命令（未授权先 prepare），状态同时看服务和内核。
 * 过渡中开关停在要去的那一侧，色环转圈。
 */
function ConnectCard({
  core,
  vpn,
  connected,
}: {
  core: CoreStatusController;
  vpn: VpnController;
  connected: boolean;
}) {
  const modeLabelId = useId();
  const toast = useToast();
  const { status } = core;
  const on = vpn.state?.running ?? false;
  const faulted = status?.core.state === 'faulted' ? status.core.reason : null;
  const serviceError = vpn.error ?? vpn.state?.error ?? null;
  const pending = vpn.goal !== null || (on && !connected && faulted === null);
  const [text, tone] =
    vpn.goal === false
      ? ['断开中', '']
      : vpn.goal === true
        ? ['连接中', '']
        : serviceError !== null && !on
          ? ['连接失败', 'text-danger']
          : faulted !== null
            ? ['内核故障', 'text-danger']
            : connected
              ? ['已连接', '']
              : on
                ? ['连接中', '']
                : ['未连接', ''];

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
    <section aria-label="VPN" className="card flex flex-col gap-2">
      <div className="-mt-1 flex items-center justify-between gap-3">
        <p role="status" className={['text-base font-semibold', tone].join(' ')}>
          {text}
        </p>
        <Switch
          label="VPN"
          checked={vpn.goal ?? on}
          pending={pending}
          disabled={status === null || core.busy || vpn.busy}
          onChange={() => {
            void toggle();
          }}
        />
      </div>
      <span id={modeLabelId} className="sr-only">
        出站模式
      </span>
      <SegmentedControl
        labelledBy={modeLabelId}
        options={MODE_OPTIONS}
        value={status?.settings.mode ?? 'rule'}
        disabled={status === null || core.busy || vpn.busy}
        onChange={(mode) => {
          core.update({ mode });
        }}
      />
      {[serviceError, faulted, core.actionError].map(
        (message, i) =>
          message !== null && (
            <p key={i} role="alert" className="text-xs text-danger">
              {message}
            </p>
          ),
      )}
    </section>
  );
}

/** 从哪出去、多快。没连接时写清连上后走谁 */
function ExitCard({
  core,
  connected,
  traffic,
  routing,
  nodes,
  delays,
  main,
  onOpenGroup,
  onOpenPage,
}: {
  core: CoreStatusController;
  connected: boolean;
  traffic: RealtimeTraffic;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onOpenGroup: (name: string) => void;
  onOpenPage: (page: PageId) => void;
}) {
  const toast = useToast();
  const today = useTodayTraffic();
  const view = describeExit({
    main,
    routing,
    nodes,
    mode: core.status?.settings.mode ?? 'rule',
    running: core.status?.core.state === 'running',
  });
  const group = main.exit?.kind === 'group' ? main.exit.name : 'GLOBAL';
  const node = view.kind === 'proxy' ? view.name : null;
  const testing = node !== null && delays.testing.has(node);
  const name =
    view.kind === 'loading' ? '正在读取…' : view.kind === 'direct' ? '直连' : (node ?? group);
  const note =
    view.kind === 'direct'
      ? {
          mode: '出站模式是直连，流量不经代理',
          match: '没命中规则的流量走直连',
          empty: '还没有启用任何订阅，所有流量都直连',
        }[view.reason]
      : [
          connected
            ? '当前出口'
            : core.status?.core.state === 'faulted'
              ? '内核恢复后走这个出口'
              : '连接后走这个出口',
          // 内核没跑时拿不到节点，大字写的就是组名，这里不重复
          view.kind === 'proxy' && node !== null
            ? [view.group, view.via].filter((x) => x !== null).join(' › ')
            : null,
        ]
          .filter((x) => x !== null)
          .join(' · ');

  return (
    <section aria-label="当前出口" className="card flex flex-col gap-3 overflow-hidden pb-0">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs leading-4 text-fg-muted">{note}</p>
          <div className="mt-1 flex h-7 items-center gap-2">
            {node !== null && view.kind === 'proxy' && <Region code={view.node?.region} />}
            <span className="min-w-0 truncate text-base font-semibold select-text">{name}</span>
            {node !== null && (
              <button
                type="button"
                aria-label={`测速，${testing ? '正在测' : `现在 ${latencyText(delays.delays[node])}`}`}
                disabled={testing}
                className="relative shrink-0 before:absolute before:-inset-x-2 before:-inset-y-3"
                onClick={() => {
                  delays.test([node]).catch((e: unknown) => {
                    toast.show(errorMessage(e), { tone: 'error' });
                  });
                }}
              >
                <DelayTag value={delays.delays[node]} testing={testing} />
              </button>
            )}
          </div>
        </div>
        {(view.kind === 'proxy' || view.kind === 'stopped' || (view.kind === 'direct' && view.reason === 'match')) && (
          <button
            type="button"
            className="btn btn-main"
            onClick={() => {
              if (view.kind === 'direct') onOpenPage('proxy');
              else onOpenGroup(group);
            }}
          >
            换节点
          </button>
        )}
      </div>
      {main.exit !== null && main.exit.kind !== 'global' && main.exit.pinBroken && (
        <PinBroken name={main.pinned ?? ''} />
      )}
      <div className="flex items-baseline gap-4">
        <RateValue kind="down" value={connected ? (traffic.down.at(-1) ?? 0) : null} />
        <RateValue kind="up" value={connected ? (traffic.up.at(-1) ?? 0) : null} />
      </div>
      <p className="truncate text-xs text-fg-muted">
        {[
          view.kind === 'proxy' && view.node !== undefined ? protocolName(view.node.type) : null,
          today === null ? null : `今日 ${formatBytes(today)}`,
          connected && traffic.memory !== null ? `内核内存 ${formatBytes(traffic.memory)}` : null,
        ]
          .filter((x) => x !== null)
          .join(' · ')}
      </p>
      {traffic.error !== null && (
        <p role="alert" className="text-xs text-danger">
          订阅实时速率失败：{traffic.error}
        </p>
      )}
      <RateCurve down={traffic.down} up={traffic.up} live={connected} className="-mx-4 h-16" />
    </section>
  );
}

function Apps({
  connected,
  onOpenGroup,
  onOpenPage,
}: {
  connected: boolean;
  onOpenGroup: (name: string) => void;
  onOpenPage: (page: PageId) => void;
}) {
  const { apps: all, connections, error } = useApps(connected);
  const apps = all.slice(0, APP_LIMIT);
  const infoOf = useAndroidApps(apps.map((a) => a.name));

  // 列表出现、变长变短时卡片高度跟着变，下面的卡片平移过去，不跳
  const cardRef = useRef<HTMLElement>(null);
  const heightRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const height = card.offsetHeight;
    const last = heightRef.current;
    heightRef.current = height;
    if (last !== null && typeof card.animate === 'function') slideFollowers(card, last - height);
  }, [apps.length, connected, error]);

  return (
    <section ref={cardRef} aria-labelledby="home-apps" className="card card-list">
      <div className="card-head">
        <h2 id="home-apps">正在用网的程序</h2>
        {connections > 0 && (
          <button
            type="button"
            className="fade-in h-11 text-accent-text"
            onClick={() => {
              onOpenPage('conn');
            }}
          >
            全部 {connections} 条连接
          </button>
        )}
      </div>
      {error !== null ? (
        <p role="alert" className="pb-3 text-danger">
          读取连接失败：{error}
        </p>
      ) : apps.length > 0 ? (
        <AppList apps={apps} infoOf={infoOf} onOpenGroup={onOpenGroup} />
      ) : (
        <p className="fade-in pb-3 text-fg-muted">
          {connected ? '现在没有流量。有应用联网时，这里会列出它们从哪出去。' : '连接后，这里会列出正在用网的程序。'}
        </p>
      )}
    </section>
  );
}
