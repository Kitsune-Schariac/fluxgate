import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { getCompileStatus, updateCoreSettings, type CoreStatus } from './lib/ipc';

// 降级模式：服务未安装，TUN 不可用
const userModeStatus: CoreStatus = {
  backend: 'user',
  core: { state: 'running', pid: 4242 },
  settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 17890, systemProxy: false },
  tunAvailable: false,
  error: null,
};

vi.mock('./lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/ipc')>()),
  getCoreStatus: vi.fn(() => Promise.resolve(userModeStatus)),
  onCoreStatus: vi.fn(() => Promise.resolve(() => undefined)),
  updateCoreSettings: vi.fn((patch: object) =>
    Promise.resolve({ ...userModeStatus, settings: { ...userModeStatus.settings, ...patch } }),
  ),
  onCoreLog: vi.fn(() => Promise.resolve(() => undefined)),
  startCoreLogs: vi.fn(() => Promise.resolve()),
  stopCoreLogs: vi.fn(() => Promise.resolve()),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  listNodes: vi.fn(() => Promise.resolve([])),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getRouting: vi.fn(() =>
    Promise.resolve({
      source: { kind: 'none', subscriptionId: null, subscriptionName: null, providesDns: false },
      groups: [],
      smartGroups: [],
      providers: [],
      baseRules: [],
      overrideRules: [],
      chains: [],
      settings: {
        mainSubscriptionId: null,
        ipv6: false,
        dnsMode: 'fake-ip',
        overrideYaml: '',
        probeUrl: 'https://www.gstatic.com/generate_204',
        findProcess: true,
        engine: {
          takeover: true,
          score: 'fail_rate_1h * 1000 + latency_p50',
          intervalSec: 60,
          timeoutMs: 5000,
          select: {
            cooldownSec: 300,
            minImprovePct: 20,
            failSwitchAfter: 3,
            disconnectOnFailover: true,
          },
        },
      },
    }),
  ),
  getCompileStatus: vi.fn(() =>
    Promise.resolve({ state: 'ok', issues: [], warnings: [], appliedAt: null, pending: false }),
  ),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  getGroupSelections: vi.fn(() => Promise.resolve({})),
  getDelays: vi.fn(() => Promise.resolve({})),
  onDelayResult: vi.fn(() => Promise.resolve(() => undefined)),
  getGlobalGroup: vi.fn(() => Promise.resolve(null)),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  onTraffic: vi.fn(() => Promise.resolve(() => undefined)),
  onMemory: vi.fn(() => Promise.resolve(() => undefined)),
  startRealtime: vi.fn(() => Promise.resolve()),
  stopRealtime: vi.fn(() => Promise.resolve()),
  onConnections: vi.fn(() => Promise.resolve(() => undefined)),
  startConnectionsFeed: vi.fn(() => Promise.resolve()),
  stopConnectionsFeed: vi.fn(() => Promise.resolve()),
  getTrafficTrend: vi.fn(() => Promise.resolve([])),
  getTrafficTop: vi.fn(() =>
    Promise.resolve({
      items: [],
      total: { upload: 0, download: 0 },
      unattributed: { upload: 0, download: 0 },
    }),
  ),
  getAppInfo: vi.fn(() =>
    Promise.resolve({
      version: '0.1.0',
      dataDir: 'C:\\Users\\u\\AppData\\Roaming\\FluxGate',
      dbPath: 'C:\\Users\\u\\AppData\\Roaming\\FluxGate\\fluxgate.db',
      schemaVersion: 1,
      platform: 'windows',
    }),
  ),
}));

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(() => Promise.resolve(false)),
  enable: vi.fn(() => Promise.resolve()),
  disable: vi.fn(() => Promise.resolve()),
}));

describe('App shell', () => {
  it('starts on the home page and explains that everything is direct without a subscription', async () => {
    render(<App />);

    expect(screen.getByRole('heading', { level: 1, name: '首页' })).toBeDefined();
    expect(await screen.findByText('还没有启用任何订阅，所有流量都直连。')).toBeDefined();
  });

  it('shows app info under settings', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '设置' }));

    expect(await screen.findByText('0.1.0')).toBeDefined();
    expect(screen.getByText('数据库版本 1')).toBeDefined();
  });

  it('navigates between pages from the grouped sidebar', async () => {
    const user = userEvent.setup();
    render(<App />);
    const nav = screen.getByRole('navigation', { name: '主导航' });

    for (const label of ['代理', '链式代理', '连接', '规则', '订阅', '统计', '日志', '设置']) {
      const button = within(nav).getByRole('button', { name: label });
      await user.click(button);
      expect(screen.getByRole('heading', { level: 1, name: label })).toBeDefined();
      expect(button.getAttribute('aria-current')).toBe('page');
    }
  });

  it('reopens on the page it was last on', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    await user.click(screen.getByRole('button', { name: '规则' }));
    unmount();

    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });

  it('switches pages with Ctrl+number but not while typing', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.keyboard('{Control>}4{/Control}');
    expect(screen.getByRole('heading', { level: 1, name: '连接' })).toBeDefined();

    await user.click(screen.getByRole('searchbox', { name: '搜索连接' }));
    await user.keyboard('{Control>}7{/Control}');
    expect(screen.getByRole('heading', { level: 1, name: '连接' })).toBeDefined();
  });

  it('switches theme from settings and persists the choice', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(document.documentElement.dataset.theme).toBe('light');

    const nav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(nav).getByRole('button', { name: '设置' }));
    await user.click(screen.getByRole('radio', { name: '深色' }));

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem('fluxgate.theme')).toBe('dark');

    await user.click(screen.getByRole('button', { name: '切换到浅色' }));
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('shows degraded mode and disables TUN with a reason', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '设置' }));

    expect(await screen.findByText(/降级模式（未安装服务，以当前用户权限运行）/)).toBeDefined();
    const state = screen.getByRole('group', { name: '运行状态' });
    expect(within(state).getByText('内核运行中')).toBeDefined();
    const line = screen.getByRole('banner', { name: '线路' });
    const tun = within(line).getByRole('switch', { name: 'TUN 模式' });
    expect((tun as HTMLButtonElement).disabled).toBe(true);
    expect(within(line).getByText('未安装服务')).toBeDefined();
  });

  it('changes settings from the top line and reflects the backend result', async () => {
    const user = userEvent.setup();
    render(<App />);
    const bar = screen.getByRole('banner', { name: '线路' });
    const proxy = await within(bar).findByRole('switch', { name: '系统代理' });

    await user.click(proxy);
    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ systemProxy: true });
    expect(within(bar).getByRole('switch', { name: '系统代理' }).getAttribute('aria-checked')).toBe(
      'true',
    );

    await user.click(within(bar).getByRole('radio', { name: '全局' }));
    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ mode: 'global' });
  });

  it('explains in a toast why the backend rejected a change', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCoreSettings).mockRejectedValueOnce('端口 17890 已被其他程序占用');
    render(<App />);
    await user.click(await screen.findByRole('switch', { name: '系统代理' }));
    expect(await screen.findByText('端口 17890 已被其他程序占用')).toBeDefined();
  });

  it('locates a compile warning from the sidebar on another page', async () => {
    const user = userEvent.setup();
    vi.mocked(getCompileStatus).mockResolvedValueOnce({
      state: 'ok',
      issues: [],
      warnings: [{ message: '第 3 条覆盖规则指向的节点不存在', location: { kind: 'rule', id: 3 } }],
      appliedAt: 1_700_000_000,
      pending: false,
    });
    render(<App />);
    const bar = screen.getByRole('group', { name: '运行状态' });

    await user.click(await within(bar).findByRole('button', { name: '配置已生效，1 条提醒' }));
    await user.click(screen.getByRole('button', { name: '定位' }));

    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });

  it('opens the command palette with Ctrl+K, even from a text field', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '连接' }));
    await user.click(screen.getByRole('searchbox', { name: '搜索连接' }));

    await user.keyboard('{Control>}k{/Control}');
    const palette = screen.getByRole('dialog', { name: '命令面板' });
    await user.type(within(palette).getByRole('combobox'), '规则');
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });
});
