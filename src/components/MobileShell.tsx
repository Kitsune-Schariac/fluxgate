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
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import { Flip } from '../desktop/Flip';
import { useBackStack } from '../hooks/useBackStack';
import { useImeBottom } from '../hooks/useImeBottom';
import { useLeaveGuard, type LeaveGuard } from '../hooks/useLeaveGuard';
import { usePaneNav } from '../hooks/usePaneNav';
import type { ThemeController } from '../hooks/useTheme';
import type { CompileStatus, Issue } from '../lib/ipc';
import type { PaneDirection } from '../lib/paneTransition';
import { pageOfIssue, type RulePrefill } from '../lib/routing';
import { ICON_BUTTON_TALL } from '../lib/styles';
import { NAV_ITEMS_ANDROID, type NavItem, type PageId } from '../navigation';
import { MobileNavContext, type MobileNav } from './MobileNav';
import { Modal } from './Modal';

/**
 * 二级页面的「离开前检查」：返回 / 切标签前由外壳调用。
 * 返回 true 表示可以直接走；返回 false 表示页面自己弹了确认，之后会调用 `proceed`。
 */
export type { LeaveGuard } from '../hooks/useLeaveGuard';

/** 手机外壳从 App 拿到的「打开某个组 / 为它加规则」意图：外壳自己换成标签 + 二级页 */
export interface PageIntents {
  openGroup: string | null;
  rulePrefill: RulePrefill | null;
  onOpenGroup: (name: string) => void;
  onAddRule: (prefill: RulePrefill) => void;
  /** 压入一个二级页（设置 → 分应用代理） */
  onOpenPage: (page: PageId) => void;
  /** 二级页注册 / 注销离开检查；传 null 注销 */
  onBeforeLeave: (guard: LeaveGuard | null) => void;
}

interface MobileShellProps {
  /** 上次停留的页面（lib/prefs）：首屏落在对应的标签或二级页 */
  page: PageId;
  theme: ThemeController;
  compile: CompileStatus | null;
  /** 有新版本：「更多」标签和里面的「设置」显示标记 */
  hasUpdate: boolean;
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

/** 一层界面：哪个标签 + 压在上面的二级页（空表示标签自己的页面） */
interface Route {
  tab: MobileTab;
  pages: readonly PageId[];
}

const TAB_PAGES: readonly PageId[] = ['home', 'proxy', 'rules', 'conn'];

function isTabPage(page: PageId): boolean {
  return TAB_PAGES.includes(page);
}

function routeOf(page: PageId): Route {
  // 手机的链式入口在代理页里：上次停在链式页（桌面遗留或链式问题定位过）就回到代理页
  const target = mobilePageOf(page);
  return isTabPage(target)
    ? { tab: target as MobileTab, pages: [] }
    : { tab: 'more', pages: [target] };
}

/** 手机没有独立的链式代理页：桌面才会单开一页（navigation.ts 的 NAV_ITEMS_ANDROID 去掉了它） */
function mobilePageOf(page: PageId): PageId {
  return page === 'chain' ? 'proxy' : page;
}

function navItemOf(page: PageId): NavItem | undefined {
  return NAV_ITEMS_ANDROID.find((item) => item.id === page);
}

/** 打开弹层里的输入框聚焦时，等键盘高度写进页面再把输入框滚到中间（design §4） */
function useKeepFocusAboveKeyboard() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!['INPUT', 'TEXTAREA'].includes(target.tagName)) return;
      // 键盘弹出和内容区加内边距都在这一帧之后，等它们落地再滚
      window.setTimeout(() => {
        if (target.isConnected) target.scrollIntoView({ block: 'center' });
      }, 250);
    };
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('focusin', onFocus);
    };
  }, []);
}

/**
 * Android 外壳：顶栏 + 唯一的滚动内容区 + 底部标签栏（design §2）。
 * 二级页用栈表示（更多 → 设置 → 分应用代理）；标签切换会重置栈，和主流应用一致。
 * 桌面外壳仍然在 App.tsx 里，两边共用同一份页面组件。
 */
export function MobileShell({
  page,
  theme,
  compile,
  hasUpdate,
  onLocate,
  renderPage,
}: MobileShellProps) {
  const { push, back, clear } = useBackStack();
  const ime = useImeBottom();
  const [route, setRoute] = useState<Route>(() => routeOf(page));
  // 这些是一次性的跳转意图：只在打开的那一刻传给页面，切走标签就清掉，免得下次进来又自动选中
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [rulePrefill, setRulePrefill] = useState<RulePrefill | null>(null);
  // 同一个组连点两次也要再进二级页：换 key 让代理页重新挂载
  const [proxyEpoch, setProxyEpoch] = useState(0);
  const [issuesOpen, setIssuesOpen] = useState(false);
  // 页面自己的第二级（代理页的组 → 成员）的标题，显示在顶栏
  const [detail, setDetail] = useState<string | null>(null);
  // 当前二级页注册的「离开前检查」；页面卸载时自己注销
  const guard = useLeaveGuard();

  useKeepFocusAboveKeyboard();

  const registerGuard = guard.register;

  const allowLeave = useCallback(
    (proceed: () => void): boolean => guard.allow(proceed),
    [guard],
  );

  const reset = useCallback(() => {
    clear();
    setOpenGroup(null);
    setRulePrefill(null);
  }, [clear]);

  const pageKey = route.pages.at(-1) ?? route.tab;
  const viewKey = detail === null ? pageKey : `${pageKey}/${detail}`;
  const { paneRef, ghostRef, titleRef, headingRef, go, onPress, scrollToTop } = usePaneNav(viewKey);
  const nav = useMemo<MobileNav>(() => ({ go, setDetail }), [go]);

  const selectTab = (tab: MobileTab) => {
    // 再点一次当前标签：在下一级就退回来，已经在第一级就回到顶部
    if (tab === route.tab && route.pages.length === 0) {
      if (detail !== null) back();
      else scrollToTop();
      return;
    }
    const indexOf = (id: MobileTab) => TABS.findIndex((item) => item.id === id);
    const direction: PaneDirection =
      tab === route.tab ? 'pop' : indexOf(tab) > indexOf(route.tab) ? 'right' : 'left';
    const apply = () => {
      go(direction, () => {
        guard.register(null);
        reset();
        setRoute({ tab, pages: [] });
      });
    };
    if (!allowLeave(apply)) return;
    apply();
  };

  const openPage = (target: PageId) => {
    // 关闭二级页要回到打开它的地方：把当前这一层记在 popstate 回调里
    const parent = route;
    const pop = () => {
      const proceed = () => {
        go('pop', () => {
          guard.register(null);
          setRoute(parent);
        });
      };
      // 有未保存修改：先把退掉的历史补回来，确认框关掉之前页面不能丢
      if (!allowLeave(proceed)) {
        push(pop);
        return;
      }
      proceed();
    };
    push(pop);
    go('push', () => {
      setRoute((current) => ({ tab: current.tab, pages: [...current.pages, target] }));
    });
  };

  const intents: PageIntents = {
    openGroup,
    rulePrefill,
    onOpenPage: openPage,
    onBeforeLeave: registerGuard,
    onOpenGroup: (name) => {
      go('push', () => {
        guard.register(null);
        reset();
        setOpenGroup(name);
        setProxyEpoch((n) => n + 1);
        setRoute({ tab: 'proxy', pages: [] });
      });
    },
    onAddRule: (prefill) => {
      go('left', () => {
        guard.register(null);
        reset();
        setRulePrefill(prefill);
        setRoute({ tab: 'rules', pages: [] });
        // 预填的输入行在页首，不停在上次看的位置
      }, true);
    },
  };

  const locate = (location: Issue['location']) => {
    // 链式问题在手机上落到代理页的链式面板（桌面跳到单独的链式代理页）
    const target = mobilePageOf(pageOfIssue(location.kind));
    if (isTabPage(target)) {
      const next = routeOf(target);
      const indexOf = (id: MobileTab) => TABS.findIndex((item) => item.id === id);
      go(indexOf(next.tab) >= indexOf(route.tab) ? 'right' : 'left', () => {
        guard.register(null);
        reset();
        setRoute(next);
        onLocate(location);
      });
    } else {
      openPage(target);
      onLocate(location);
    }
  };

  const currentPage = route.pages.at(-1) ?? null;
  const title =
    detail ??
    (currentPage !== null
      ? (navItemOf(currentPage)?.label ?? '')
      : (TABS.find((tab) => tab.id === route.tab)?.label ?? ''));
  const canGoBack = currentPage !== null || detail !== null;

  const dark = theme.resolved === 'dark';
  const issues = issuesOf(compile);

  let content: ReactNode;
  if (currentPage !== null) {
    const item = navItemOf(currentPage);
    content = item === undefined ? null : renderPage(item, intents);
  } else if (route.tab === 'more') {
    content = <MoreList hasUpdate={hasUpdate} onOpen={openPage} />;
  } else {
    const item = navItemOf(route.tab);
    content = item === undefined ? null : renderPage(item, intents);
  }

  return (
    <MobileNavContext value={nav}>
      <div className="flex h-full flex-col overflow-hidden">
        <header className="shrink-0 border-b border-line bg-canvas pt-safe">
          <div className="flex h-12 items-center gap-1 px-2">
            {canGoBack && (
              <button
                type="button"
                aria-label="返回"
                className={[ICON_BUTTON_TALL, 'fade-in'].join(' ')}
                onClick={() => {
                  back();
                }}
              >
                <ArrowLeft aria-hidden size={20} />
              </button>
            )}
            <h1
              ref={headingRef}
              tabIndex={-1}
              className="flex min-w-0 flex-1 px-2 text-base font-semibold tracking-tight outline-none"
            >
              <span ref={titleRef} className="truncate">
                {title}
              </span>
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

        {/* 唯一的纵向滚动容器：页面里的长列表都在这里面滚（relative 让 sr-only 跟着它走）。
            键盘弹出时底部让出键盘高度，输入框才有地方滚上来 */}
        <div className="relative isolate min-h-0 flex-1 overflow-hidden">
          {/* 切页时旧画面放在这一层，由 lib/paneTransition 填充和清空 */}
          <div ref={ghostRef} aria-hidden inert className="pointer-events-none absolute inset-0" />
          <div
            ref={paneRef}
            className="pane relative z-1 h-full overflow-y-auto overscroll-contain bg-canvas px-4 pt-3 pb-6"
            style={ime > 0 ? { paddingBottom: ime + 24 } : undefined}
            onClickCapture={onPress}
          >
            {/* 二级页不放：日志和分应用代理要吃满一屏，横幅会把底部的保存按钮挤出去 */}
            {issues !== null && !canGoBack && (
              <IssueBanner
                issues={issues}
                onOpen={() => {
                  setIssuesOpen(true);
                }}
              />
            )}
            {/* 直接挂在滚动容器下（不套一层 div）：日志页要 h-full 吃满内容区的高度。
                key 让同一页的重复跳转也能重新挂载（代理页的「打开某个组」） */}
            <Fragment key={`${currentPage ?? route.tab}:${String(proxyEpoch)}`}>{content}</Fragment>
          </div>
        </div>

        {/* 键盘弹出时收起标签栏：adjustResize 下 WebView 不缩，标签栏会刚好压在键盘上 */}
        {ime === 0 && (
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
                      'flex h-14 flex-1 flex-col items-center justify-center gap-0.5 outline-none',
                      'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                      active ? 'text-accent-text' : 'text-fg-muted',
                    ].join(' ')}
                  >
                    <span className="relative isolate flex h-7 w-14 items-center justify-center">
                      {active && (
                        <Flip
                          id="mobile-tab"
                          duration={400}
                          stretch
                          className="absolute inset-0 -z-1 rounded-full bg-accent-soft"
                        />
                      )}
                      <Icon aria-hidden size={20} strokeWidth={active ? 2.2 : 1.8} />
                      {id === 'more' && hasUpdate && (
                        <span
                          aria-hidden
                          className="absolute top-0.5 right-3 size-2 rounded-full bg-accent-text"
                        />
                      )}
                    </span>
                    <span className="text-xs">
                      {label}
                      {id === 'more' && hasUpdate && <span className="sr-only">，有新版本</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}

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
    </MobileNavContext>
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
function IssueBanner({ issues, onOpen }: { issues: Issues; onOpen: () => void }) {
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
        <span
          className={[
            'block text-xs font-medium',
            issues.failed ? 'text-danger' : 'text-warn',
          ].join(' ')}
        >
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
function MoreList({
  hasUpdate,
  onOpen,
}: {
  hasUpdate: boolean;
  onOpen: (page: PageId) => void;
}) {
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
              <span className="flex min-w-0 flex-1 text-sm">
                <span data-nav-title>{item.label}</span>
              </span>
              {page === 'settings' && hasUpdate && (
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-fg-muted">
                  <span aria-hidden className="size-2 rounded-full bg-accent-text" />
                  有新版本
                </span>
              )}
              <ChevronRight aria-hidden size={16} className="shrink-0 text-fg-muted" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
