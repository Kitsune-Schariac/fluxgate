import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { useRef, useState, type RefObject } from 'react';

import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { CoreMode, Node, Routing } from '../lib/ipc';
import type { PageId } from '../navigation';
import { formatSpeed } from '../lib/stats';
import type { ExitView } from '../lib/exitView';
import { ExitPicker } from './ExitPicker';
import { Delay, Region } from '../components/ui';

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
 * 顶栏：左边怎么分流、从哪出去，右边谁来接管。
 * 首页的出口卡片、代理页的组列表已经写着出口，这两页不重复显示。
 */
export function Bus({
  page,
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
  page: PageId;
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
  const exitRef = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const { status } = core;
  const settings = status?.settings;
  const disabled = status === null || core.busy;
  const tunAvailable = status?.tunAvailable ?? true;
  const running = status?.core.state === 'running';
  const showExit = page !== 'home' && page !== 'proxy';

  return (
    <header aria-label="线路" className="bus">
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
      {showExit &&
        (view.kind === 'proxy' || view.kind === 'direct' ? (
          <button
            ref={exitRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={picking}
            title="换出口"
            className="btn bus-exit"
            disabled={view.kind === 'direct' && view.reason !== 'match'}
            onClick={() => {
              setPicking((v) => !v);
            }}
          >
            {view.kind === 'proxy' ? (
              <>
                <Region code={view.node?.region} />
                <span className="truncate">{view.name ?? view.group}</span>
                {view.name !== null && (
                  <span className="shrink-0 text-xs">
                    <Delay value={delays.delays[view.name]} testing={delays.testing.has(view.name)} />
                  </span>
                )}
              </>
            ) : (
              <span className="truncate pl-1">{DIRECT_TEXT[view.reason]}</span>
            )}
          </button>
        ) : (
          <span className="truncate text-fg-muted">
            {view.kind === 'loading' ? '正在读取…' : '内核未运行'}
          </span>
        ))}
      <span className="flex-1" />
      {page !== 'home' && (
        <span className="flex gap-2 text-xs whitespace-nowrap text-fg-muted max-[1000px]:hidden">
          <Rate icon="down" value={running ? (traffic.down.at(-1) ?? 0) : null} />
          <Rate icon="up" value={running ? (traffic.up.at(-1) ?? 0) : null} />
        </span>
      )}
      <button
        type="button"
        role="switch"
        aria-label="系统代理"
        aria-checked={settings?.systemProxy ?? false}
        disabled={disabled}
        className="switch"
        onClick={() => {
          core.update({ systemProxy: !(settings?.systemProxy ?? false) });
        }}
      >
        系统代理
        <span aria-hidden className="sw">
          <i />
        </span>
      </button>
      <button
        type="button"
        role="switch"
        aria-label="TUN 模式"
        aria-checked={settings?.tun ?? false}
        disabled={disabled || !tunAvailable}
        title={tunAvailable ? '接管整台电脑的流量' : '未安装 FluxGate 服务，TUN 模式不可用'}
        className="switch"
        onClick={() => {
          core.update({ tun: !(settings?.tun ?? false) });
        }}
      >
        TUN
        {!tunAvailable && <span className="text-xs">未安装服务</span>}
        <span aria-hidden className="sw">
          <i />
        </span>
      </button>
      <button
        ref={searchRef}
        type="button"
        aria-label="打开命令面板"
        aria-keyshortcuts="Control+K"
        title="搜索节点和页面（Ctrl K）"
        className="icon-btn"
        onClick={onSearch}
      >
        <Search aria-hidden size={16} />
      </button>
      {picking && showExit && (view.kind === 'proxy' || view.kind === 'direct') && (
        <ExitPicker
          anchor={exitRef}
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
