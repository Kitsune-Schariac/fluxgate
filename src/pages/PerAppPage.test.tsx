import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '../components/Toast';
import {
  appListPermission,
  listApps,
  perAppGet,
  perAppSet,
  requestAppListPermission,
  vpnStatus,
  type AndroidApp,
  type PerAppConfig,
} from '../lib/ipc';
import { PerAppPage } from './PerAppPage';

type LeaveGuard = (proceed: () => void) => boolean;

const APPS: AndroidApp[] = [
  { package: 'com.tencent.mm', label: '微信', system: false },
  { package: 'com.android.chrome', label: 'Chrome', system: false },
  { package: 'com.android.settings', label: '系统设置', system: true },
  { package: 'com.example.alpha', label: 'Alpha', system: false },
];

const BASE: PerAppConfig = { mode: 'allow', allow: [], deny: [] };

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  perAppGet: vi.fn(() => Promise.resolve(BASE)),
  perAppSet: vi.fn((config: PerAppConfig) => Promise.resolve(config)),
  listApps: vi.fn(() => Promise.resolve(APPS)),
  appIcon: vi.fn(() => Promise.resolve(null)),
  appListPermission: vi.fn(() => Promise.resolve({ state: 'not_required' })),
  requestAppListPermission: vi.fn(() => Promise.resolve({ state: 'granted' })),
  vpnStatus: vi.fn(() => Promise.resolve({ running: false, error: null })),
}));

function renderPage(props: { onBeforeLeave?: Parameters<typeof PerAppPage>[0]['onBeforeLeave'] } = {}) {
  return render(
    <ToastProvider>
      <PerAppPage {...props} />
    </ToastProvider>,
  );
}

async function checkbox(label: string) {
  return screen.findByRole('checkbox', { name: new RegExp(label) });
}

beforeEach(() => {
  vi.mocked(perAppGet).mockResolvedValue(BASE);
  vi.mocked(perAppSet).mockImplementation((config) => Promise.resolve(config));
  vi.mocked(listApps).mockResolvedValue(APPS);
  vi.mocked(appListPermission).mockResolvedValue({ state: 'not_required' });
  vi.mocked(requestAppListPermission).mockResolvedValue({ state: 'granted' });
  vi.mocked(vpnStatus).mockResolvedValue({ running: false, error: null });
  // jsdom 没有布局：给滚动容器一个高度，虚拟滚动才会渲染可见行
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
});

describe('PerAppPage', () => {
  it('disables saving an empty allow list and says why', async () => {
    renderPage();

    const save = await screen.findByRole('button', { name: '保存' });
    expect(save).toHaveProperty('disabled', true);
    expect(await screen.findByText('至少选一个应用')).toBeDefined();
  });

  it('saves the selected apps in the allow list', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await checkbox('微信'));
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toHaveProperty('disabled', false);
    await user.click(save);

    await waitFor(() => {
      expect(vi.mocked(perAppSet)).toHaveBeenCalledWith({
        mode: 'allow',
        allow: ['com.tencent.mm'],
        deny: [],
      });
    });
  });

  it('keeps both lists when switching modes', async () => {
    const user = userEvent.setup();
    vi.mocked(perAppGet).mockResolvedValue({
      mode: 'allow',
      allow: ['com.tencent.mm'],
      deny: ['com.android.chrome'],
    });
    renderPage();

    // 白名单里的微信已勾选；切到黑名单，Chrome 的勾选还在
    expect((await checkbox('微信')).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('radio', { name: '绕过选中' }));
    expect((await checkbox('Chrome')).getAttribute('aria-checked')).toBe('true');
    expect((await checkbox('微信')).getAttribute('aria-checked')).toBe('false');

    await user.click(screen.getByRole('radio', { name: '仅选中' }));
    expect((await checkbox('微信')).getAttribute('aria-checked')).toBe('true');
  });

  it('filters by label or package and hides system apps by default', async () => {
    const user = userEvent.setup();
    renderPage();

    expect(await checkbox('微信')).toBeDefined();
    expect(screen.queryByRole('checkbox', { name: /系统设置/ })).toBeNull();

    await user.type(screen.getByRole('searchbox', { name: '搜索应用' }), 'chrome');
    expect(await checkbox('Chrome')).toBeDefined();
    expect(screen.queryByRole('checkbox', { name: /微信/ })).toBeNull();

    await user.click(screen.getByRole('switch', { name: '显示系统应用' }));
    await user.clear(screen.getByRole('searchbox', { name: '搜索应用' }));
    expect(await checkbox('系统设置')).toBeDefined();
  });

  it('asks for the app list permission and reloads after granting it', async () => {
    const user = userEvent.setup();
    vi.mocked(appListPermission).mockResolvedValue({ state: 'denied' });
    renderPage();

    expect(await screen.findByText('需要先允许读取应用列表')).toBeDefined();
    expect(vi.mocked(listApps)).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '允许读取应用列表' }));
    await waitFor(() => {
      expect(vi.mocked(listApps)).toHaveBeenCalledTimes(1);
    });
    expect(await checkbox('微信')).toBeDefined();
  });

  it('confirms before rebuilding a running VPN', async () => {
    const user = userEvent.setup();
    vi.mocked(vpnStatus).mockResolvedValue({ running: true, error: null });
    renderPage();

    await user.click(await checkbox('微信'));
    await user.click(screen.getByRole('button', { name: '保存' }));

    const dialog = await screen.findByRole('dialog', { name: '保存分应用设置' });
    expect(within(dialog).getByText(/短暂断网/)).toBeDefined();
    expect(vi.mocked(perAppSet)).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '保存并重建' }));
    await waitFor(() => {
      expect(vi.mocked(perAppSet)).toHaveBeenCalledTimes(1);
    });
  });

  it('asks before leaving with unsaved changes', async () => {
    const user = userEvent.setup();
    const onBeforeLeave = vi.fn<(guard: LeaveGuard | null) => void>();
    const proceed = vi.fn();
    renderPage({ onBeforeLeave });

    await user.click(await checkbox('微信'));
    // 外壳注册的是「离开检查」；有改动时它返回 false 并弹确认
    const guard = onBeforeLeave.mock.calls.at(-1)?.[0];
    expect(guard).toBeDefined();
    expect(guard?.(proceed)).toBe(false);
    expect(proceed).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog', { name: '放弃修改？' });
    await user.click(within(dialog).getByRole('button', { name: '放弃修改' }));
    expect(proceed).toHaveBeenCalledTimes(1);
  });

  it('leaves without asking when nothing changed', () => {
    const onBeforeLeave = vi.fn<(guard: LeaveGuard | null) => void>();
    const proceed = vi.fn();
    renderPage({ onBeforeLeave });

    const guard = onBeforeLeave.mock.calls.at(-1)?.[0];
    expect(guard?.(proceed)).toBe(true);
    expect(proceed).not.toHaveBeenCalled();
  });
});
