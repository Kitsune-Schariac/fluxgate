import {
  Activity,
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  Ellipsis,
  House,
  ListFilter,
  LocateFixed,
  Moon,
  Route,
  Sun,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';

import { useBackStack } from '../hooks/useBackStack';
import type { ThemeController } from '../hooks/useTheme';
import type { CompileStatus, Issue } from '../lib/ipc';
import { pageOfIssue, type RulePrefill } from '../lib/routing';
import { ICON_BUTTON_TALL } from '../lib/styles';
import { NAV_ITEMS_ANDROID, type NavItem, type PageId } from '../navigation';
import { Modal } from './Modal';

/** 手机外壳从 App 拿到的「打开某个组 / 为它加规则」意图：外壳自己换成标签 + 二级页 */
export interface PageIntents {
  openGroup: string | null;
  rulePrefill: RulePrefill | null;
  onOpenGroup: (name: string) => void;
  onAddRule: (prefill: RulePrefill) => void;
}

interface MobileShellProps {
  /** 上次停留的页面（lib/prefs）：首屏落在对应的标签或二级页 */
  page: PageId;
  theme: ThemeController;
  compile: CompileStatus | null;
  onLocate: (location: Issue['location']) => void;
  /** App 的页面分发；handlers 是外壳接管后的意图，页面照旧拿到同一份 props */
  renderPage: (item: NavItem, intents: PageIntents) => ReactNode;
}

type MobileTab = 'home' | 'proxy' | 'rules' | 'conn' | 'more';

interface MobileTabItem {
  id: MobileTab;
  label: string;
  icon: LucideIcon;
}

// 标签顺序按 mobile 的用法排（规则比连接常用），与桌面侧边栏无关
const TABS: readonly MobileTabItem[] = [
  { id: 'home', label: '首页', icon: House },
  { id: 'proxy', label: '代理', icon: Route },
  { id: 'rules', label: '规则', icon: ListFilter },
  { id: 'conn', label: '连接', icon: Activity },
  { id: 'more', label: '更多', icon: Ellipsis },
];

/** 「更多」里放桌面侧边栏的其余页面，顺序同桌面；调试页在 fg-android-runtime 验收完之前保留 */
const MORE_PAGES: readonly PageId[] = ['subs', 'stats', 'logs', 'settings', 'android-debug'];

/** 一层界面：哪个标签 + 可选的二级页（null 表示标签自己的页面） */
interface Route {
  tab: MobileTab;
  page: PageId | null;
}

const TAB_PAGES: readonly PageId[] = ['home', 'proxy', 'rules', 'conn'];

function isTabPage(page: PageId): boolean {
  return TAB_PAGES.includes(page);
}

function tabOfPage(page: PageId): MobileTab {
  return isTabPage(page) ? (page as MobileTab) : 'more';
}

function routeOf(page: PageId): Route {
  return { tab: tabOfPage(page), page: isTabPage(page) ? null : page };
}

function navItemOf(page: PageId): NavItem | undefined {
  return NAV_ITEMS_ANDROID.find((item) => item.id === page);
}

/**
 * Android 外壳：顶栏 + 唯一的滚动内容区 + 底部标签栏（design §2）。
 * 桌面外壳仍然在 App.tsx 里，两边共用同一份页面组件。
 */
export function MobileShell({ page, theme, compile, onLocate, renderPage }: MobileShellProps) {
  const { push, back, clear } = useBackStack();
  const [route, setRoute] = useState<Route>(() => routeOf(page));
  // 这些是一次性的跳转意图：只在打开的那一刻传给页面，切走标签就清掉，免得下次进来又自动选中
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [rulePrefill, setRulePrefill] = useState<RulePrefill | null>(null);
  // 同一个组连点两次也要再进二级页：换 key 让代理页重新挂载
  const [proxyEpoch, setProxyEpoch] = useState(0);
  const [issuesOpen, setIssuesOpen] = useState(false);

  const selectTab = (tab: MobileTab) => {
    clear();
    setRoute({ tab, page: null });
    setOpenGroup(null);
    setRulePrefill(null);
  };

  const openPage = (target: PageId) => {
    // 关闭二级页要回到打开它的地方：把当前这一层记在 popstate 回调里
    const parent = route;
    push(() => {
      setRoute(parent);
    });
    setRoute(routeOf(target));
  };

  const intents: PageIntents = {
    openGroup,
    rulePrefill,
    onOpenGroup: (name) => {
      clear();
      setOpenGroup(name);
      setProxyEpoch((n) => n + 1);
      setRoute({ tab: 'proxy', page: null });
    },
    onAddRule: (prefill) => {
      clear();
      setRulePrefill(prefill);
      setRoute({ tab: 'rules', page: null });
    },
  };

  const locate = (location: Issue['location']) => {
    const target = pageOfIssue(location.kind);
    if (isTabPage(target)) {
      clear();
      setRoute(routeOf(target));
    } else {
      openPage(target);
    }
    onLocate(location);
  };

  const title =
    route.page !== null
      ? (navItemOf(route.page)?.label ?? '')
      : (TABS.find((tab) => tab.id === route.tab)?.label ?? '');

  const dark = theme.resolved === 'dark';
  const issues = issuesOf(compile);

  let content: ReactNode;
  if (route.page !== null) {
    const item = navItemOf(route.page);
    content = item === undefined ? null : renderPage(item, intents);
  } else if (route.tab === 'more') {
    content = <MoreList onOpen={openPage} />;
  } else {
    const item = navItemOf(route.tab);
    content = item === undefined ? null : renderPage(item, intents);
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-line bg-canvas pt-safe">
        <div className="flex h-12 items-center gap-1 px-2">
          {route.page !== null && (
            <button
              type="button"
              aria-label="返回"
              className={ICON_BUTTON_TALL}
              onClick={() => {
                back();
              }}
            >
              <ArrowLeft aria-hidden size={20} />
            </button>
          )}
          <h1 className="min-w-0 flex-1 truncate px-2 text-base font-semibold tracking-tight">
            {title}
          </h1>
          <button
            type="button"
            className={ICON_BUTTON_TALL}
            aria-label={dark ? '切换到浅色' : '切换到深色'}
            onClick={() => {
              theme.setPreference(dark ? 'light' : 'dark');
            }}
          >
            {dark ? <Sun aria-hidden size={20} /> : <Moon aria-hidden size={20} />}
          </button>
        </div>
      </header>

      {/* 唯一的纵向滚动容器：页面里的长列表都在这里面滚（relative 让 sr-only 跟着它走） */}
      <div className="relative min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6">
        {issues !== null && (
          <IssueBanner
            issues={issues}
            onOpen={() => {
              setIssuesOpen(true);
            }}
          />
        )}
        {/* 直接挂在滚动容器下（不套一层 div）：日志页要 h-full 吃满内容区的高度。
            key 让同一页的重复跳转也能重新挂载（代理页的「打开某个组」） */}
        <Fragment key={`${route.page ?? route.tab}:${String(proxyEpoch)}`}>{content}</Fragment>
      </div>

      <nav aria-label="主导航" className="shrink-0 border-t border-line bg-sidebar pb-safe">
        <div className="flex">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = route.tab === id;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  selectTab(id);
                }}
                className={[
                  'flex h-14 flex-1 flex-col items-center justify-center gap-1 outline-none',
                  'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                  active ? 'text-accent-text' : 'text-fg-muted',
                ].join(' ')}
              >
                <Icon aria-hidden size={20} strokeWidth={active ? 2.2 : 1.8} />
                <span className="text-xs">{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {issuesOpen && issues !== null && (
        <Modal
          title="配置状态"
          busy={false}
          onClose={() => {
            setIssuesOpen(false);
          }}
        >
          <div className="flex flex-col gap-2 text-sm">
            <p>
              {issues.failed ? '没有应用，内核继续使用上一份配置' : '配置已生效，有几条提醒'}
            </p>
            <ul className="flex flex-col gap-1.5">
              {issues.items.map((issue, index) => (
                <li
                  key={`${issue.message}-${String(index)}`}
                  className="flex items-start gap-2 rounded-lg bg-surface-2 p-2 text-xs"
                >
                  <span className="min-w-0 flex-1 break-words select-text">{issue.message}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setIssuesOpen(false);
                      locate(issue.location);
                    }}
                    className="flex shrink-0 items-center gap-1 rounded-md bg-surface px-2 py-1 text-accent-text outline-none hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <LocateFixed aria-hidden size={13} />
                    定位
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </Modal>
      )}
    </div>
  );
}

interface Issues {
  failed: boolean;
  items: readonly Issue[];
}

/** 编译问题：失败看 issues，成功时看 warnings；没有就整块不显示 */
function issuesOf(compile: CompileStatus | null): Issues | null {
  if (compile === null || compile.pending) return null;
  const failed = compile.state !== 'ok';
  const items = failed ? compile.issues : compile.warnings;
  return items.length === 0 ? null : { failed, items };
}

/** 内容区顶部的一条横幅：数量 + 第一条摘要，点开是底部弹层里的完整列表 */
function IssueBanner({
  issues,
  onOpen,
}: {
  issues: Issues;
  onOpen: () => void;
}) {
  const Icon = issues.failed ? CircleAlert : TriangleAlert;
  const first = issues.items[0];
  return (
    <button
      type="button"
      onClick={onOpen}
      className={[
        'mb-3 flex w-full items-center gap-2 rounded-lg bg-surface px-3 py-2 text-left',
        'shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
      ].join(' ')}
    >
      <Icon
        aria-hidden
        size={16}
        className={['shrink-0', issues.failed ? 'text-danger' : 'text-warn'].join(' ')}
      />
      <span className="min-w-0 flex-1">
        <span className={['block text-xs font-medium', issues.failed ? 'text-danger' : 'text-warn'].join(' ')}>
          {issues.failed
            ? `配置有 ${String(issues.items.length)} 个问题，未应用`
            : `配置已生效 · ${String(issues.items.length)} 条提醒`}
        </span>
        {first !== undefined && (
          <span className="mt-0.5 block truncate text-xs text-fg-muted">{first.message}</span>
        )}
      </span>
      <ChevronRight aria-hidden size={16} className="shrink-0 text-fg-muted" />
    </button>
  );
}

/** 「更多」：订阅、统计、日志、设置、调试，一行一个入口 */
function MoreList({ onOpen }: { onOpen: (page: PageId) => void }) {
  return (
    <ul aria-label="更多页面" className="flex flex-col rounded-xl bg-surface shadow-sm">
      {MORE_PAGES.map((page) => {
        const item = navItemOf(page);
        if (item === undefined) return null;
        const Icon = item.icon;
        return (
          <li key={page}>
            <button
              type="button"
              onClick={() => {
                onOpen(page);
              }}
              className={[
                'flex min-h-12 w-full items-center gap-3 border-b border-line px-4 py-3 text-left',
                'last:border-b-0 outline-none focus-visible:ring-2 focus-visible:ring-accent',
                'hover:bg-surface-2 motion-safe:transition-colors',
              ].join(' ')}
            >
              <Icon aria-hidden size={18} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 flex-1 text-sm">{item.label}</span>
              <ChevronRight aria-hidden size={16} className="shrink-0 text-fg-muted" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
