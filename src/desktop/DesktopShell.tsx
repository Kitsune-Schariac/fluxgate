import { Moon, Sun } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';

import { CommandPalette } from '../components/CommandPalette';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { RoutingController } from '../hooks/useRouting';
import type { ThemeController } from '../hooks/useTheme';
import type { UpdateController } from '../hooks/useUpdate';
import { useToast } from '../hooks/useToast';
import type { CompileStatus, Issue } from '../lib/ipc';
import type { RulePrefill } from '../lib/routing';
import { pendingRelease } from '../lib/update';
import { NAV_ITEMS, type NavItem, type NavSection, type PageId } from '../navigation';
import { MeshPage } from '../pages/MeshPage';
import { Bus } from './Bus';
import { ChainPage } from './ChainPage';
import { ConnectionsPage } from './ConnectionsPage';
import { CoreState } from './CoreState';
import { describeExit } from '../lib/exitView';
import { Flip } from '../components/Flip';
import { HomePage } from './HomePage';
import { LogsPage } from './LogsPage';
import { ProxyPage } from './ProxyPage';
import { RulesPage } from './RulesPage';
import { SettingsPage } from './SettingsPage';
import { StatsPage } from './StatsPage';
import { SubscriptionsPage } from './SubscriptionsPage';

export interface DesktopShellProps {
  page: PageId;
  onGo: (page: PageId) => void;
  theme: ThemeController;
  core: CoreStatusController;
  update: UpdateController;
  traffic: RealtimeTraffic;
  compile: CompileStatus | null;
  routing: RoutingController;
  delays: DelaysController;
  main: MainExitController;
  /** 从别处定位过来的对象，目标页据此选中 / 高亮 */
  focus: Issue['location'] | null;
  openGroup: string | null;
  rulePrefill: RulePrefill | null;
  onLocate: (location: Issue['location']) => void;
  onOpenGroup: (name: string) => void;
  onAddRule: (prefill: RulePrefill) => void;
}

const SECTIONS: readonly NavSection[] = ['use', 'config', 'observe', 'bottom'];

/** 桌面外壳：左侧导航，顶栏，其余是页面。根部的 hook 都在 App 里调一次再传进来 */
export function DesktopShell(props: DesktopShellProps) {
  const { page, onGo, theme, core, traffic, compile, routing, delays, main, onOpenGroup } = props;
  const toast = useToast();
  const searchRef = useRef<HTMLButtonElement>(null);
  const [palette, setPalette] = useState<{ from: DOMRect | null } | null>(null);
  const ready = routing.state.status === 'ready' ? routing.state : null;
  const nodes = ready?.nodes ?? [];
  const mode = core.status?.settings.mode ?? 'rule';
  const running = core.status?.core.state === 'running';
  const view = describeExit({ main, routing: ready?.routing ?? null, nodes, mode, running });
  const hasUpdate = pendingRelease(props.update.status) !== null;
  const dark = theme.resolved === 'dark';
  const counts: Partial<Record<PageId, number>> =
    ready === null
      ? {}
      : {
          proxy: ready.routing.groups.length,
          chain: ready.routing.chains.length,
          rules: ready.routing.overrideRules.length,
        };

  // 改设置失败时的原因：顶栏放不下一行错误，交给全局提示
  useEffect(() => {
    if (core.actionError !== null) toast.show(core.actionError, { tone: 'error' });
  }, [core.actionError, toast]);

  // Ctrl+K 打开命令面板（输入框里也生效），Ctrl+1…9 按侧边栏顺序切页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing) return;
      // 对话框开着时不在它背后做任何事（命令面板自己也是 <dialog>）
      const dialogOpen = document.querySelector('dialog[open]') !== null;
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!dialogOpen) setPalette({ from: searchRef.current?.getBoundingClientRect() ?? null });
        return;
      }
      const index = Number(e.key) - 1;
      const item = Number.isInteger(index) ? NAV_ITEMS[index] : undefined;
      // 输入框里留给编辑
      if (item === undefined || isEditable(e.target) || dialogOpen) return;
      e.preventDefault();
      onGo(item.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onGo]);

  const navItem = ({ id, label, icon: Icon }: NavItem) => (
    <button
      key={id}
      type="button"
      aria-current={id === page ? 'page' : undefined}
      className="nav-item"
      onClick={() => {
        onGo(id);
      }}
    >
      {id === page && <Flip id="nav" className="thumb" />}
      <Icon aria-hidden size={16} strokeWidth={1.75} />
      <span className="min-w-0 truncate">{label}</span>
      {counts[id] !== undefined && counts[id] > 0 && (
        <span aria-hidden className="ml-auto text-xs font-normal text-fg-muted">
          {counts[id]}
        </span>
      )}
      {id === 'settings' && hasUpdate && (
        <span className="dot ml-auto text-accent-text">
          <span className="sr-only">有新版本</span>
        </span>
      )}
    </button>
  );

  return (
    <div className="shell">
      <div className="brand">
        <BrandMark />
        FluxGate
      </div>
      <Bus
        page={page}
        core={core}
        traffic={traffic}
        view={view}
        routing={ready?.routing ?? null}
        nodes={nodes}
        delays={delays}
        main={main}
        searchRef={searchRef}
        onSearch={() => {
          setPalette({ from: searchRef.current?.getBoundingClientRect() ?? null });
        }}
        onOpenGroup={onOpenGroup}
      />
      <aside className="side-nav">
        <nav aria-label="主导航">
          {SECTIONS.map((section, index) => (
            <Fragment key={section}>
              {index > 0 && index < 3 && <div aria-hidden className="nav-gap" />}
              {NAV_ITEMS.filter((item) => item.section === section).map(navItem)}
            </Fragment>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-1 pt-3">
          <CoreState status={core.status} compile={compile} onLocate={props.onLocate} />
          <button
            type="button"
            className="nav-item"
            aria-label={dark ? '切换到浅色' : '切换到深色'}
            onClick={() => {
              theme.setPreference(dark ? 'light' : 'dark');
            }}
          >
            {dark ? (
              <Sun aria-hidden size={16} strokeWidth={1.75} />
            ) : (
              <Moon aria-hidden size={16} strokeWidth={1.75} />
            )}
            {dark ? '浅色' : '深色'}
          </button>
        </div>
      </aside>
      {/* key：换页时整块重建，触发淡入；页面内部的状态变化不会重播 */}
      <main key={page} className="stage">
        <Page {...props} view={view} />
      </main>
      {palette !== null && (
        <CommandPalette
          from={palette.from}
          routing={ready?.routing ?? null}
          nodes={nodes}
          delays={delays}
          main={main}
          onClose={() => {
            setPalette(null);
          }}
          onGo={onGo}
          onOpenGroup={onOpenGroup}
        />
      )}
    </div>
  );
}

function Page(props: DesktopShellProps & { view: ReturnType<typeof describeExit> }) {
  const { core, delays, main, routing, focus } = props;
  switch (props.page) {
    case 'proxy':
      return (
        <ProxyPage
          focus={focus}
          openGroup={props.openGroup}
          mode={core.status?.settings.mode ?? 'rule'}
          routing={routing}
          delays={delays}
          main={main}
        />
      );
    case 'chain':
      return <ChainPage focus={focus} routing={routing} delays={delays} main={main} />;
    case 'conn':
      return <ConnectionsPage core={core} onAddRule={props.onAddRule} onOpenGroup={props.onOpenGroup} />;
    case 'rules':
      return (
        <RulesPage focus={focus} prefill={props.rulePrefill} routing={routing} onOpenGroup={props.onOpenGroup} />
      );
    case 'subs':
      return <SubscriptionsPage />;
    case 'mesh':
      return (
        <>
          <div className="bar">
            <h1 className="title">组网</h1>
          </div>
          <div className="page-scroll">
            <MeshPage core={core} />
          </div>
        </>
      );
    case 'stats':
      return <StatsPage />;
    case 'logs':
      return <LogsPage />;
    case 'settings':
      return (
        <SettingsPage
          theme={props.theme}
          core={core}
          update={props.update}
          routing={routing}
          focus={focus}
        />
      );
    // Android 才有的页到不了这里；存过这种页名的退回首页
    default:
      return (
        <HomePage
          core={core}
          traffic={props.traffic}
          view={props.view}
          routing={routing}
          delays={delays}
          main={main}
          onOpenGroup={props.onOpenGroup}
          onGo={props.onGo}
        />
      );
  }
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}

/** 应用图标，图形和 src-tauri/icons/source.svg 一致 */
function BrandMark() {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" className="size-6">
      <rect width="1024" height="1024" rx="224" fill="var(--brand)" />
      <g fill="none" strokeWidth="128" strokeLinecap="round">
        <path d="M320 768V448A192 192 0 0 1 512 256H704" stroke="var(--accent-fg)" />
        <path d="M512 768V608A96 96 0 0 1 608 512H672" stroke="var(--brand-flow)" />
      </g>
    </svg>
  );
}
