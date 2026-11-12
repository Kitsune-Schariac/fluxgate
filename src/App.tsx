import { useState } from 'react';

import { Sidebar } from './components/Sidebar';
import { useTheme, type ThemeController } from './hooks/useTheme';
import type { Issue } from './lib/ipc';
import { pageOfIssue } from './lib/routing';
import { NAV_ITEMS, type NavItem, type PageId } from './navigation';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { LogsPage } from './pages/LogsPage';
import { OrchestrationPage } from './pages/OrchestrationPage';
import { OverviewPage } from './pages/OverviewPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { StatsPage } from './pages/StatsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

interface PageNav {
  /** 编译状态条「定位」到的对象，目标页据此选中 / 高亮 */
  focus: Issue['location'] | null;
  onLocate: (location: Issue['location']) => void;
}

export function App() {
  const theme = useTheme();
  // 桌面应用没有地址栏，用状态切页即可；窗口关闭即销毁，下次打开回到概览
  const [page, setPage] = useState<PageId>('overview');
  const [focus, setFocus] = useState<Issue['location'] | null>(null);
  const current = NAV_ITEMS.find((item) => item.id === page) ?? NAV_ITEMS[0];

  const nav: PageNav = {
    focus,
    onLocate: (location) => {
      setPage(pageOfIssue(location.kind));
      // 每次定位都给新对象：同一页里重复点「定位」也能让页面识别为新的定位请求
      setFocus({ ...location });
    },
  };

  return (
    <div className="flex h-full">
      <Sidebar
        items={NAV_ITEMS}
        current={page}
        onSelect={(next) => {
          setPage(next);
          setFocus(null);
        }}
      />
      {/* relative：让页面里 sr-only 这类绝对定位元素跟着 main 滚动，否则它们以 body 为包含块，会把整页撑出第二条滚动条 */}
      <main className="relative min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-8 py-6">
          {current && renderPage(current, theme, nav)}
        </div>
      </main>
    </div>
  );
}

function renderPage(item: NavItem, theme: ThemeController, nav: PageNav) {
  switch (item.id) {
    case 'overview':
      return <OverviewPage summary={item.summary} />;
    case 'settings':
      return <SettingsPage summary={item.summary} theme={theme} {...nav} />;
    case 'logs':
      return <LogsPage summary={item.summary} />;
    case 'subscriptions':
      return <SubscriptionsPage summary={item.summary} />;
    case 'orchestration':
      return <OrchestrationPage summary={item.summary} onLocate={nav.onLocate} />;
    case 'rules':
      return <RulesPage summary={item.summary} {...nav} />;
    case 'connections':
      return <ConnectionsPage summary={item.summary} />;
    case 'stats':
      return <StatsPage summary={item.summary} />;
  }
}
