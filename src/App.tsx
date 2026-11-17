import { Moon, Sun } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { ToastProvider } from './components/Toast';
import { useCompileStatus } from './hooks/useCompileStatus';
import { useCoreStatus, type CoreStatusController } from './hooks/useCoreStatus';
import { useRealtimeTraffic, type RealtimeTraffic } from './hooks/useRealtimeTraffic';
import { useTheme, type ThemeController } from './hooks/useTheme';
import type { Issue } from './lib/ipc';
import { readLastPage, writeLastPage } from './lib/prefs';
import { pageOfIssue } from './lib/routing';
import { ICON_BUTTON } from './lib/styles';
import { NAV_ITEMS, type NavItem, type PageId } from './navigation';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { LogsPage } from './pages/LogsPage';
import { OrchestrationPage } from './pages/OrchestrationPage';
import { OverviewPage } from './pages/OverviewPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { StatsPage } from './pages/StatsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

interface Shared {
  theme: ThemeController;
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  /** 状态栏「定位」到的对象，目标页据此选中 / 高亮 */
  focus: Issue['location'] | null;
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
  // WebView 随窗口销毁，靠 localStorage 记住上次停留的页面
  const [page, setPage] = useState<PageId>(readLastPage);
  const [focus, setFocus] = useState<Issue['location'] | null>(null);
  const current = NAV_ITEMS.find((item) => item.id === page) ?? NAV_ITEMS[0];

  const go = useCallback((next: PageId) => {
    setPage(next);
    setFocus(null);
    writeLastPage(next);
  }, []);

  const onLocate = (location: Issue['location']) => {
    const target = pageOfIssue(location.kind);
    setPage(target);
    writeLastPage(target);
    // 每次定位都给新对象：同一页里重复点「定位」也能让页面识别为新的定位请求
    setFocus({ ...location });
  };

  // Ctrl+1…8 按侧边栏顺序切页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing) return;
      const index = Number(e.key) - 1;
      const item = Number.isInteger(index) ? NAV_ITEMS[index] : undefined;
      if (item === undefined) return;
      // 输入框里留给编辑；对话框开着时不在它背后换页
      if (isEditable(e.target) || document.querySelector('dialog[open]') !== null) return;
      e.preventDefault();
      go(item.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [go]);

  const dark = theme.resolved === 'dark';

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1">
        <Sidebar items={NAV_ITEMS} current={page} onSelect={go} />
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-7 pt-5 pb-3">
            <h1 className="text-xl font-semibold tracking-tight">{current?.label}</h1>
            {current?.hint !== undefined && (
              <span className="text-xs text-fg-muted">{current.hint}</span>
            )}
            <span className="flex-1" />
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
            {current && renderPage(current, { theme, core, traffic, focus })}
          </div>
        </main>
      </div>
      <StatusBar core={core} traffic={traffic} compile={compile} onLocate={onLocate} />
    </div>
  );
}

function renderPage(item: NavItem, shared: Shared) {
  switch (item.id) {
    case 'home':
      return <OverviewPage core={shared.core} traffic={shared.traffic} />;
    case 'settings':
      return <SettingsPage theme={shared.theme} focus={shared.focus} />;
    case 'logs':
      return <LogsPage />;
    case 'subs':
      return <SubscriptionsPage />;
    case 'proxy':
      return <OrchestrationPage focus={shared.focus} />;
    case 'rules':
      return <RulesPage focus={shared.focus} />;
    case 'conn':
      return <ConnectionsPage />;
    case 'stats':
      return <StatsPage />;
  }
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}
