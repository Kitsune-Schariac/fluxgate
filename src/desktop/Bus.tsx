import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { useRef, useState, type RefObject } from 'react';

import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { CoreMode, Node, Routing } from '../lib/ipc';
import { formatSpeed } from '../lib/stats';
import type { ExitView } from './exit';
import { ExitPicker } from './ExitPicker';
import { Flip } from './Flip';
import { Delay, Region } from './ui';

const MODE_OPTIONS: readonly SegmentOption<CoreMode>[] = [
  { value: 'rule', label: '规则' },
  { value: 'global', label: '全局' },
  { value: 'direct', label: '直连' },
];

const DIRECT_TEXT = {
  mode: '直连，不经代理',
  match: '没命中规则的走直连',
  empty: '没有订阅，全部直连',
} as const;

/**
 * 顶部总线，从左到右就是流量经过的顺序：谁来接管 → 怎么分流 → 从哪出去。
 * 首页自己有大路牌，这里让出位置给搜索；离开首页时大路牌缩进来（同一个 Flip id）。
 */
export function Bus({
  home,
  core,
  traffic,
  view,
  routing,
  nodes,
  delays,
  main,
  searchRef,
  onSearch,
  onOpenGroup,
}: {
  home: boolean;
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  view: ExitView;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  searchRef: RefObject<HTMLButtonElement | null>;
  onSearch: () => void;
  onOpenGroup: (name: string) => void;
}) {
  const signRef = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const { status } = core;
  const settings = status?.settings;
  const disabled = status === null || core.busy;
  const tunAvailable = status?.tunAvailable ?? true;
  const running = status?.core.state === 'running';
  const live = running && settings !== undefined && (settings.systemProxy || settings.tun);

  return (
    <header aria-label="线路" className={['bus', live ? 'bus-live' : ''].join(' ')}>
      <button
        type="button"
        role="switch"
        aria-label="系统代理"
        aria-checked={settings?.systemProxy ?? false}
        disabled={disabled}
        className="toggle"
        onClick={() => {
          core.update({ systemProxy: !(settings?.systemProxy ?? false) });
        }}
      >
        <span className="sw">
          <i />
        </span>
        系统代理
      </button>
      <button
        type="button"
        role="switch"
        aria-label="TUN 模式"
        aria-checked={settings?.tun ?? false}
        disabled={disabled || !tunAvailable}
        title={tunAvailable ? '接管整台电脑的流量' : '未安装 FluxGate 服务，TUN 模式不可用'}
        className="toggle"
        onClick={() => {
          core.update({ tun: !(settings?.tun ?? false) });
        }}
      >
        <span className="sw">
          <i />
        </span>
        TUN
        {!tunAvailable && <span className="text-xs">未安装服务</span>}
      </button>
      <span aria-hidden className="lane" />
      <span id="bus-mode" className="sr-only">
        出站模式
      </span>
      <SegmentedControl
        labelledBy="bus-mode"
        options={MODE_OPTIONS}
        value={settings?.mode ?? 'rule'}
        disabled={disabled}
        onChange={(mode) => {
          core.update({ mode });
        }}
      />
      <span aria-hidden className={['lane', home ? 'lane-long' : ''].join(' ')} />

      {home ? (
        <button
          ref={searchRef}
          type="button"
          aria-label="打开命令面板"
          aria-keyshortcuts="Control+K"
          className="kbar"
          onClick={onSearch}
        >
          <Search aria-hidden size={16} />
          <span className="min-w-0 flex-1 truncate">搜索节点和页面</span>
          <kbd className="key">Ctrl K</kbd>
        </button>
      ) : (
        <>
          {view.kind === 'proxy' ? (
            <button
              ref={signRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={picking}
              title="切换出口"
              className="sign bus-sign"
              onClick={() => {
                setPicking((v) => !v);
              }}
            >
              <Flip key={view.name} id="plate" className="sign-plate" duration={340} fadeSiblings />
              <Region code={view.node?.region} />
              <span className="truncate">{view.name ?? view.group}</span>
              {view.name !== null && (
                <span className="shrink-0 font-normal [&_*]:text-inherit">
                  <Delay value={delays.delays[view.name]} testing={delays.testing.has(view.name)} />
                </span>
              )}
            </button>
          ) : view.kind === 'direct' ? (
            <button
              ref={signRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={picking}
              className="sign sign-direct bus-sign"
              disabled={view.reason !== 'match'}
              onClick={() => {
                setPicking((v) => !v);
              }}
            >
              <Flip key={view.reason} id="plate" className="sign-plate" duration={340} fadeSiblings />
              <span className="truncate">{DIRECT_TEXT[view.reason]}</span>
            </button>
          ) : (
            <span className="truncate text-fg-muted">
              {view.kind === 'loading' ? '正在读取…' : '内核未运行'}
            </span>
          )}
          <span className="flex-1" />
          <span className="mx-2 flex gap-2 text-xs whitespace-nowrap text-fg-muted max-[1000px]:hidden">
            <Rate icon="down" value={running ? (traffic.down.at(-1) ?? 0) : null} />
            <Rate icon="up" value={running ? (traffic.up.at(-1) ?? 0) : null} />
          </span>
          <button
            ref={searchRef}
            type="button"
            aria-label="打开命令面板"
            aria-keyshortcuts="Control+K"
            title="搜索（Ctrl K）"
            className="icon-btn"
            onClick={onSearch}
          >
            <Search aria-hidden size={16} />
          </button>
        </>
      )}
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
    </header>
  );
}

function Rate({ icon, value }: { icon: 'up' | 'down'; value: number | null }) {
  const Icon = icon === 'down' ? ArrowDown : ArrowUp;
  return (
    <span className="flex items-center">
      <Icon aria-hidden size={12} />
      <span className="sr-only">{icon === 'down' ? '下载' : '上传'}</span>
      <span className="inline-block min-w-14 text-right text-fg">{value === null ? '—' : formatSpeed(value)}</span>
    </span>
  );
}
