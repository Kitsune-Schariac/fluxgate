import { useState } from 'react';

import { Sidebar } from './components/Sidebar';
import { useTheme, type ThemeController } from './hooks/useTheme';
import { NAV_ITEMS, type NavItem, type PageId } from './navigation';
import { LogsPage } from './pages/LogsPage';
import { OverviewPage } from './pages/OverviewPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { SettingsPage } from './pages/SettingsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

export function App() {
  const theme = useTheme();
  // 桌面应用没有地址栏，用状态切页即可；窗口关闭即销毁，下次打开回到概览
  const [page, setPage] = useState<PageId>('overview');
  const current = NAV_ITEMS.find((item) => item.id === page) ?? NAV_ITEMS[0];

  return (
    <div className="flex h-full">
      <Sidebar items={NAV_ITEMS} current={page} onSelect={setPage} />
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-8 py-6">
          {current && renderPage(current, theme)}
        </div>
      </main>
    </div>
  );
}

function renderPage(item: NavItem, theme: ThemeController) {
  switch (item.id) {
    case 'overview':
      return <OverviewPage summary={item.summary} />;
    case 'settings':
      return <SettingsPage summary={item.summary} theme={theme} />;
    case 'logs':
      return <LogsPage summary={item.summary} />;
    case 'subscriptions':
      return <SubscriptionsPage summary={item.summary} />;
    case 'orchestration':
    case 'rules':
    case 'connections':
    case 'stats':
      return <PlaceholderPage title={item.label} summary={item.summary} />;
  }
}
