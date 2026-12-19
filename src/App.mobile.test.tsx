import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { getCompileStatus, updateCoreSettings, type CoreStatus } from './lib/ipc';

// 平台判断是模块级常量：这个文件整体按 Android 跑，桌面布局的回归在 App.test.tsx
vi.mock('./lib/platform', () => ({ IS_ANDROID: true }));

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
    }),
  ),
}));

// uPlot 要画 canvas，jsdom 里没有
vi.mock('./components/TimeSeriesChart', () => ({
  TimeSeriesChart: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(() => Promise.resolve(false)),
  enable: vi.fn(() => Promise.resolve()),
  disable: vi.fn(() => Promise.resolve()),
}));

afterEach(() => {
  vi.restoreAllMocks();
  for (let i = 0; i < 5; i += 1) window.dispatchEvent(new PopStateEvent('popstate'));
});

// jsdom 的 history.back() 是异步遍历：换成同步派发 popstate，返回流程才可断言
function spySyncBack() {
  return vi.spyOn(window.history, 'back').mockImplementation(() => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}

describe('App shell on Android', () => {
  it('renders the bottom tabs instead of the desktop sidebar and status bar', async () => {
    render(<App />);

    expect(screen.getByRole('heading', { level: 1, name: '首页' })).toBeDefined();
    expect(screen.queryByRole('navigation', { name: '主导航' })?.tagName).toBe('NAV');
    expect(screen.queryByRole('contentinfo', { name: '状态栏' })).toBeNull();
    expect(screen.queryByRole('button', { name: '打开命令面板' })).toBeNull();

    const vpn = await screen.findByRole('switch', { name: 'VPN' });
    expect(vpn.getAttribute('aria-checked')).toBe('false');
  });

  it('keeps the VPN switch bound to the core settings', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('switch', { name: 'VPN' }));
    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ tun: true });
  });

  it('reaches the settings page from the more tab and goes back', async () => {
    const user = userEvent.setup();
    spySyncBack();
    render(<App />);

    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeDefined();
    expect(await screen.findByText('v0.1.0')).toBeDefined();

    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { level: 1, name: '更多' })).toBeDefined();
  });

  it('leaves desktop-only settings out on Android', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('button', { name: '设置' }));

    // 开机自启、配置迁移、TUN 出站网卡、服务 / 降级模式都不该出现
    expect(await screen.findByText('局域网共享')).toBeDefined();
    expect(screen.queryByText('开机自启')).toBeNull();
    expect(screen.queryByText('配置迁移')).toBeNull();
    expect(screen.queryByText('TUN 出站网卡')).toBeNull();
    expect(screen.queryByText('运行方式')).toBeNull();
  });

  it('shows compile issues in a banner and locates them', async () => {
    const user = userEvent.setup();
    vi.mocked(getCompileStatus).mockResolvedValueOnce({
      state: 'ok',
      issues: [],
      warnings: [{ message: '第 3 条覆盖规则指向的节点不存在', location: { kind: 'rule', id: 3 } }],
      appliedAt: 1_700_000_000,
      pending: false,
    });
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /配置已生效 · 1 条提醒/ }));
    await user.click(screen.getByRole('button', { name: '定位' }));
    expect(screen.getByRole('heading', { level: 1, name: '规则' })).toBeDefined();
  });
});
