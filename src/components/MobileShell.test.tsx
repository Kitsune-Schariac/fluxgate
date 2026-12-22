import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ThemeController } from '../hooks/useTheme';
import type { CompileStatus, Issue } from '../lib/ipc';
import { useBackStack } from '../hooks/useBackStack';
import type { NavItem } from '../navigation';
import { useMobileNav } from './MobileNav';
import { MobileShell, type PageIntents } from './MobileShell';

// 手机外壳只在 Android 上渲染；桌面布局的回归靠 App.test.tsx
vi.mock('../lib/platform', () => ({ IS_ANDROID: true }));

const theme: ThemeController = {
  preference: 'light',
  resolved: 'light',
  setPreference: vi.fn(),
  accent: { kind: 'preset', id: 'blue' },
  setAccent: vi.fn(),
};

const OK: CompileStatus = {
  state: 'ok',
  issues: [],
  warnings: [],
  appliedAt: 1_700_000_000,
  pending: false,
};

function renderShell({
  page = 'home' as const,
  compile = OK,
  onLocate = vi.fn(),
  vetoLeave = false,
  hasUpdate = false,
}: {
  page?: 'home' | 'settings';
  compile?: CompileStatus;
  onLocate?: (location: Issue['location']) => void;
  vetoLeave?: boolean;
  hasUpdate?: boolean;
} = {}) {
  const openGroup = vi.fn();
  const addRule = vi.fn();
  const view = render(
    <MobileShell
      page={page}
      theme={theme}
      compile={compile}
      hasUpdate={hasUpdate}
      onLocate={onLocate}
      renderPage={(item: NavItem, intents) => (
        <div>
          <p>{item.label} 页面</p>
          <p>当前组：{intents.openGroup ?? '无'}</p>
          {item.id === 'settings' && (
            <button
              type="button"
              onClick={() => {
                intents.onOpenPage('per-app');
              }}
            >
              打开分应用
            </button>
          )}
          {item.id === 'proxy' && <TwoLevelPage />}
          {item.id === 'per-app' && (
            <GuardedPage onBeforeLeave={intents.onBeforeLeave} veto={vetoLeave} />
          )}
          <button
            type="button"
            onClick={() => {
              intents.onOpenGroup('节点选择');
              openGroup();
            }}
          >
            打开组
          </button>
          <button
            type="button"
            onClick={() => {
              intents.onAddRule({ host: 'a.example', group: null });
              addRule();
            }}
          >
            加规则
          </button>
        </div>
      )}
    />,
  );
  return { ...view, openGroup, addRule, onLocate };
}

// jsdom 的 history.back() 是异步遍历：换成同步派发 popstate，返回流程才可断言
function spySyncBack() {
  return vi.spyOn(window.history, 'back').mockImplementation(() => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (let i = 0; i < 5; i += 1) window.dispatchEvent(new PopStateEvent('popstate'));
});

describe('MobileShell', () => {
  it('starts on the tab of the page it was opened with', () => {
    renderShell({ page: 'settings' });
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeDefined();
    expect(screen.getByRole('button', { name: '返回' })).toBeDefined();
  });

  it('switches tabs from the bottom bar', async () => {
    const user = userEvent.setup();
    renderShell();
    expect(screen.getByRole('heading', { level: 1, name: '首页' })).toBeDefined();

    await user.click(screen.getByRole('button', { name: '代理' }));
    expect(screen.getByRole('heading', { level: 1, name: '代理' })).toBeDefined();
    expect(screen.getByText('代理 页面')).toBeDefined();

    await user.click(screen.getByRole('button', { name: '规则' }));
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });

  it('marks the way to settings when an update is available', async () => {
    const user = userEvent.setup();
    renderShell({ hasUpdate: true });
    await user.click(screen.getByRole('button', { name: '更多，有新版本' }));
    expect(screen.getByRole('button', { name: '设置有新版本' })).toBeDefined();
  });

  it('opens the more list and a secondary page, then goes back to the list', async () => {
    const user = userEvent.setup();
    spySyncBack();
    renderShell();

    await user.click(screen.getByRole('button', { name: '更多' }));
    const list = screen.getByRole('list', { name: '更多页面' });
    expect(within(list).getByRole('button', { name: '订阅' })).toBeDefined();
    expect(within(list).getByRole('button', { name: '设置' })).toBeDefined();

    await user.click(within(list).getByRole('button', { name: '设置' }));
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeDefined();
    // 二级页用「更多」标签高亮
    expect(screen.getByRole('button', { name: '更多' }).getAttribute('aria-current')).toBe('page');

    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '更多' })).toBeDefined();
    expect(screen.getByRole('list', { name: '更多页面' })).toBeDefined();
  });

  it('pushes nested secondary pages and unwinds them one at a time', async () => {
    const user = userEvent.setup();
    spySyncBack();
    renderShell();

    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(
      within(screen.getByRole('list', { name: '更多页面' })).getByRole('button', { name: '设置' }),
    );
    await user.click(screen.getByRole('button', { name: '打开分应用' }));
    expect(screen.getByRole('heading', { level: 1, name: '分应用代理' })).toBeDefined();

    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeDefined();

    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '更多' })).toBeDefined();
  });

  it('lets a secondary page veto back until its confirmation proceeds', async () => {
    const user = userEvent.setup();
    spySyncBack();
    renderShell({ vetoLeave: true });

    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(
      within(screen.getByRole('list', { name: '更多页面' })).getByRole('button', { name: '设置' }),
    );
    await user.click(screen.getByRole('button', { name: '打开分应用' }));

    // 页面有未保存修改：返回被拦下，页面不动（退掉的历史已补回来）
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '分应用代理' })).toBeDefined();

    // 确认放弃后继续这次离开
    await user.click(screen.getByRole('button', { name: '继续离开' }));
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeDefined();
  });

  it('hands an open-group intent to the page and shows the group', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByRole('button', { name: '打开组' }));
    expect(screen.getByRole('heading', { level: 1, name: '代理' })).toBeDefined();
    expect(screen.getByText('当前组：节点选择')).toBeDefined();
  });

  it('jumps to the rules tab when a connection asks for a new rule', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByRole('button', { name: '加规则' }));
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });

  it('shows compile warnings as a banner and locates them from the sheet', async () => {
    const user = userEvent.setup();
    const onLocate = vi.fn();
    renderShell({
      compile: {
        ...OK,
        warnings: [
          { message: '第 3 条覆盖规则指向的节点不存在', location: { kind: 'rule', id: 3 } },
          { message: '智能组「出海」池子为空', location: { kind: 'group', id: 7 } },
        ],
      },
      onLocate,
    });

    await user.click(screen.getByRole('button', { name: /配置已生效 · 2 条提醒/ }));
    const sheet = screen.getByRole('dialog', { name: '配置状态' });
    expect(within(sheet).getByText('智能组「出海」池子为空')).toBeDefined();

    await user.click(within(sheet).getAllByRole('button', { name: '定位' })[0] as HTMLElement);
    expect(onLocate).toHaveBeenCalledWith({ kind: 'rule', id: 3 });
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });

  it('shows the second level of a page in the top bar and returns from it', async () => {
    const user = userEvent.setup();
    spySyncBack();
    renderShell();
    await user.click(screen.getByRole('button', { name: '代理' }));
    await user.click(screen.getByRole('button', { name: '进组' }));
    expect(screen.getByRole('heading', { level: 1, name: '节点选择' })).toBeDefined();

    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '代理' })).toBeDefined();
    expect(screen.queryByRole('button', { name: '返回' })).toBeNull();

    // 在第二级时再点一次当前标签，也是退回第一级
    await user.click(screen.getByRole('button', { name: '进组' }));
    await user.click(screen.getByRole('button', { name: '代理' }));
    expect(screen.getByRole('heading', { level: 1, name: '代理' })).toBeDefined();
  });

  it('starts the next level at the top and restores the scroll position on return', async () => {
    const user = userEvent.setup();
    spySyncBack();
    const { container } = renderShell();
    const pane = container.querySelector('.pane') as HTMLElement;

    pane.scrollTop = 600;
    await user.click(screen.getByRole('button', { name: '代理' }));
    expect(pane.scrollTop).toBe(0);

    pane.scrollTop = 110;
    await user.click(screen.getByRole('button', { name: '进组' }));
    expect(pane.scrollTop).toBe(0);
    pane.scrollTop = 300;
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(pane.scrollTop).toBe(110);

    await user.click(screen.getByRole('button', { name: '首页' }));
    expect(pane.scrollTop).toBe(600);
  });

  it('keeps the banner off when the compile result is clean', () => {
    renderShell();
    expect(screen.queryByRole('button', { name: /配置已生效/ })).toBeNull();
  });
});

/** 模拟自己管第二级的页面（代理页的组 → 成员） */
function TwoLevelPage() {
  const { go, setDetail } = useMobileNav();
  const { push } = useBackStack();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    setDetail(open ? '节点选择' : null);
    return () => {
      setDetail(null);
    };
  }, [open, setDetail]);
  return (
    <button
      type="button"
      onClick={() => {
        push(() => {
          go('pop', () => {
            setOpen(false);
          });
        });
        go('push', () => {
          setOpen(true);
        });
      }}
    >
      进组
    </button>
  );
}

/**
 * 模拟一个带未保存修改的二级页：注册「离开检查」永远先拦下来，
 * 测试里再点「继续离开」模拟用户在确认框里选了放弃修改。
 */
function GuardedPage({
  onBeforeLeave,
  veto,
}: {
  onBeforeLeave: PageIntents['onBeforeLeave'];
  veto: boolean;
}) {
  const proceedRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!veto) {
      onBeforeLeave(null);
      return;
    }
    onBeforeLeave((proceed) => {
      proceedRef.current = proceed;
      return false;
    });
    return () => {
      onBeforeLeave(null);
    };
  }, [onBeforeLeave, veto]);

  return (
    <div>
      <p>分应用代理页面</p>
      <button
        type="button"
        onClick={() => {
          proceedRef.current?.();
        }}
      >
        继续离开
      </button>
    </div>
  );
}
