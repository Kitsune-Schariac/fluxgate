import { Moon, Search, Sun } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { CommandPalette } from './components/CommandPalette';
import { ImportConfirmDialog, ImportReportDialog } from './components/ConfigTransfer';
import { MobileShell, type LeaveGuard } from './components/MobileShell';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { ToastProvider } from './components/Toast';
import { useCompileStatus } from './hooks/useCompileStatus';
import { useCoreStatus, type CoreStatusController } from './hooks/useCoreStatus';
import { useDelays, type DelaysController } from './hooks/useDelays';
import { useMainExit, type MainExitController } from './hooks/useMainExit';
import { usePendingImport, pendingErrorText } from './hooks/usePendingImport';
import { useRealtimeTraffic, type RealtimeTraffic } from './hooks/useRealtimeTraffic';
import { useRouting } from './hooks/useRouting';
import { useTheme, type ThemeController } from './hooks/useTheme';
import { useToast } from './hooks/useToast';
import {
  configBackupDir,
  errorMessage,
  importConfigText,
  type ImportReport,
  type Issue,
  type Routing,
} from './lib/ipc';
import { IS_ANDROID } from './lib/platform';
import { readLastPage, writeLastPage } from './lib/prefs';
import { pageOfIssue, type RulePrefill } from './lib/routing';
import { ICON_BUTTON } from './lib/styles';
import { NAV_ITEMS, NAV_ITEMS_ANDROID, type NavItem, type PageId } from './navigation';
import { AndroidDebugPage } from './pages/AndroidDebugPage';
import { ChainPage } from './pages/ChainPage';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { HomePage } from './pages/HomePage';
import { LogsPage } from './pages/LogsPage';
import { PerAppPage } from './pages/PerAppPage';
import { ProxyPage } from './pages/ProxyPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { StatsPage } from './pages/StatsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

export interface Shared {
  theme: ThemeController;
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  routing: Routing | null;
  delays: DelaysController;
  main: MainExitController;
  /** 状态栏「定位」到的对象，目标页据此选中 / 高亮 */
  focus: Issue['location'] | null;
  /** 从首页等处「打开某个组」：代理页按组名选中 */
  openGroup: string | null;
  onOpenGroup: (name: string) => void;
  /** 从连接页「为它加规则」：规则页预填 */
  rulePrefill: RulePrefill | null;
  onAddRule: (prefill: RulePrefill) => void;
  /** 压入二级页（手机外壳）；桌面下等同切页 */
  onOpenPage: (page: PageId) => void;
  /** 二级页注册离开检查（只有手机外壳提供） */
  onBeforeLeave?: (guard: LeaveGuard | null) => void;
}

export function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}

function Shell() {
  // 这几个 hook 全应用只调用一次：实时订阅在后端不做引用计数，多开一份会互相掐断（frontend/state-management.md）
  const theme = useTheme();
  const core = useCoreStatus();
  const traffic = useRealtimeTraffic();
  const compile = useCompileStatus();
  const appliedAt = compile?.appliedAt ?? null;
  const running = core.status?.core.state === 'running';
  const routingState = useRouting();
  const routing = routingState.state.status === 'ready' ? routingState.state.routing : null;
  const delays = useDelays(running);
  const main = useMainExit({ routing, mode: core.status?.settings.mode ?? 'rule', coreRunning: running, appliedAt });
  // WebView 随窗口销毁，靠 localStorage 记住上次停留的页面
  const [page, setPage] = useState<PageId>(readLastPage);
  const [focus, setFocus] = useState<Issue['location'] | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [rulePrefill, setRulePrefill] = useState<RulePrefill | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 桌面和 Android 共用一份导航，只按平台多一个调试页。平台同步判断（lib/platform.ts），首帧就选对
  const nav = IS_ANDROID ? NAV_ITEMS_ANDROID : NAV_ITEMS;
  const reloadRouting = routingState.reload;

  // 每次配置下发都重读：规则、智能组在各页改完后，首页和主出口判定要跟上
  useEffect(() => {
    reloadRouting();
  }, [appliedAt, reloadRouting]);
  const current = nav.find((item) => item.id === page) ?? nav[0];

  const go = useCallback((next: PageId) => {
    setPage(next);
    setFocus(null);
    setOpenGroup(null);
    setRulePrefill(null);
    writeLastPage(next);
  }, []);

  const onAddRule = useCallback(
    (prefill: RulePrefill) => {
      go('rules');
      setRulePrefill(prefill);
    },
    [go],
  );

  const onOpenGroup = useCallback(
    (name: string) => {
      go('proxy');
      setOpenGroup(name);
    },
    [go],
  );

  const onLocate = (location: Issue['location']) => {
    const target = pageOfIssue(location.kind);
    setPage(target);
    setOpenGroup(null);
    writeLastPage(target);
    // 每次定位都给新对象：同一页里重复点「定位」也能让页面识别为新的定位请求
    setFocus({ ...location });
  };

  // Ctrl+K 打开命令面板（输入框里也生效），Ctrl+1…8 按侧边栏顺序切页。
  // 手机上这两组快捷键都不做（对齐表「不做」）：命令面板也不在手机界面上
  useEffect(() => {
    if (IS_ANDROID) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing) return;
      // 对话框开着时不在它背后做任何事（命令面板自己也是 <dialog>）
      const dialogOpen = document.querySelector('dialog[open]') !== null;
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!dialogOpen) setPaletteOpen(true);
        return;
      }
      const index = Number(e.key) - 1;
      const item = Number.isInteger(index) ? nav[index] : undefined;
      if (item === undefined) return;
      // 输入框里留给编辑
      if (isEditable(e.target) || dialogOpen) return;
      e.preventDefault();
      go(item.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [go, nav]);

  const dark = theme.resolved === 'dark';

  const shared: Shared = {
    theme,
    core,
    traffic,
    routing,
    delays,
    main,
    focus,
    openGroup,
    onOpenGroup,
    rulePrefill,
    onAddRule,
    onOpenPage: go,
  };

  // 手机端：底部标签 + 页面栈（components/MobileShell.tsx）。上面这些 hook 只调用一次，两边共用。
  // 导航状态在手机外壳里自管（标签 + 二级页），这里的 page 只决定首屏落在哪里
  if (IS_ANDROID) {
    return (
      <>
        <MobileShell
          page={page}
          theme={theme}
          compile={compile}
          onLocate={onLocate}
          renderPage={(item, intents) => renderPage(item, { ...shared, ...intents })}
        />
        {/* 「用 FluxGate 打开」收到的配置：与页面无关，挂在外壳旁边（design §7） */}
        <PendingImportHost />
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1">
        <Sidebar items={nav} current={page} onSelect={go} />
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-7 pt-5 pb-3">
            <h1 className="text-xl font-semibold tracking-tight">{current?.label}</h1>
            {current?.hint !== undefined && (
              <span className="text-xs text-fg-muted">{current.hint}</span>
            )}
            <span className="flex-1" />
            <button
              type="button"
              aria-label="打开命令面板"
              aria-keyshortcuts="Control+K"
              onClick={() => {
                setPaletteOpen(true);
              }}
              className={[
                'flex h-8 min-w-0 items-center gap-2 rounded-lg bg-surface px-2.5 text-sm text-fg-muted shadow-sm',
                'outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
              ].join(' ')}
            >
              <Search aria-hidden size={14} />
              <span className="hidden truncate sm:inline">搜索节点、代理组、页面</span>
              <kbd className="rounded-md bg-surface-2 px-1.5 font-mono text-xs">Ctrl K</kbd>
            </button>
            <button
              type="button"
              className={ICON_BUTTON}
              aria-label={dark ? '切换到浅色' : '切换到深色'}
              title={dark ? '切换到浅色' : '切换到深色'}
              onClick={() => {
                theme.setPreference(dark ? 'light' : 'dark');
              }}
            >
              {dark ? <Sun aria-hidden size={16} /> : <Moon aria-hidden size={16} />}
            </button>
          </header>
          {/* relative：让页面里 sr-only 这类绝对定位元素跟着滚动容器走，否则它们以 body 为包含块，会把整页撑出第二条滚动条 */}
          <div className="relative min-h-0 flex-1 overflow-y-auto px-7 pb-7">
            {current && renderPage(current, shared)}
          </div>
        </main>
      </div>
      <StatusBar core={core} traffic={traffic} compile={compile} onLocate={onLocate} />
      {paletteOpen && (
        <CommandPalette
          routing={routing}
          nodes={routingState.state.status === 'ready' ? routingState.state.nodes : []}
          delays={delays}
          main={main}
          onClose={() => {
            setPaletteOpen(false);
          }}
          onGo={go}
          onOpenGroup={onOpenGroup}
        />
      )}
    </div>
  );
}

function renderPage(item: NavItem, shared: Shared) {
  switch (item.id) {
    case 'home':
      return (
        <HomePage
          core={shared.core}
          traffic={shared.traffic}
          routing={shared.routing}
          delays={shared.delays}
          main={shared.main}
          onOpenGroup={shared.onOpenGroup}
        />
      );
    case 'settings':
      return (
        <SettingsPage
          theme={shared.theme}
          core={shared.core}
          focus={shared.focus}
          onOpenPerApp={() => {
            shared.onOpenPage('per-app');
          }}
        />
      );
    case 'logs':
      return <LogsPage />;
    case 'subs':
      return <SubscriptionsPage />;
    case 'proxy':
      return (
        <ProxyPage
          focus={shared.focus}
          openGroup={shared.openGroup}
          mode={shared.core.status?.settings.mode ?? 'rule'}
          delays={shared.delays}
          main={shared.main}
        />
      );
    case 'chain':
      return <ChainPage focus={shared.focus} delays={shared.delays} main={shared.main} />;
    case 'rules':
      return <RulesPage focus={shared.focus} prefill={shared.rulePrefill} />;
    case 'conn':
      return <ConnectionsPage onAddRule={shared.onAddRule} onOpenGroup={shared.onOpenGroup} />;
    case 'stats':
      return <StatsPage />;
    case 'android-debug':
      return <AndroidDebugPage core={shared.core} />;
    case 'per-app':
      return <PerAppPage onBeforeLeave={shared.onBeforeLeave} />;
  }
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}

/**
 * 「用 FluxGate 打开」的宿主（design §7）：Kotlin 把收到的配置存进 Rust，回到前台时取一次。
 * 有文本就弹与桌面相同的导入确认，结果弹层也复用；读不了 / 超过上限时直接 toast 错误。
 */
function PendingImportHost() {
  const toast = useToast();
  const { pending, clear } = usePendingImport();
  const [backupDir, setBackupDir] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  const text = pending?.text ?? null;
  const error = pendingErrorText(pending);

  // 有文本时先取备份目录：确认框里要告诉用户旧配置备份到哪
  useEffect(() => {
    if (text === null) return;
    let cancelled = false;
    configBackupDir()
      .then((dir) => {
        if (!cancelled) setBackupDir(dir);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        toast.show(errorMessage(e), { tone: 'error' });
        clear();
      });
    return () => {
      cancelled = true;
    };
  }, [text, toast, clear]);

  // 读不了文件 / 超过上限：直接提示，不让确认框弹出来
  useEffect(() => {
    if (error === null) return;
    toast.show(error, { tone: 'error' });
    clear();
  }, [error, toast, clear]);

  return (
    <>
      {text !== null && (
        <ImportConfirmDialog
          backupDir={backupDir}
          onImport={() => importConfigText(text)}
          onClose={clear}
          onDone={(next) => {
            setReport(next);
            clear();
          }}
          onError={(message) => {
            toast.show(message, { tone: 'error' });
            clear();
          }}
        />
      )}
      {report !== null && (
        <ImportReportDialog
          report={report}
          onClose={() => {
            setReport(null);
          }}
        />
      )}
    </>
  );
}
