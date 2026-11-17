import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { updateCoreSettings, type CoreStatus } from './lib/ipc';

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

describe('App shell', () => {
  it('starts on the overview page and shows info from the backend', async () => {
    render(<App />);

    expect(screen.getByRole('heading', { level: 1, name: '概览' })).toBeDefined();
    expect(await screen.findByText('v0.1.0')).toBeDefined();
    expect(screen.getByText('v1')).toBeDefined();
  });

  it('navigates between pages from the sidebar', async () => {
    const user = userEvent.setup();
    render(<App />);
    const nav = screen.getByRole('navigation', { name: '主导航' });

    for (const label of ['订阅', '代理组', '规则', '连接', '统计', '日志', '设置']) {
      const button = within(nav).getByRole('button', { name: label });
      await user.click(button);
      expect(screen.getByRole('heading', { level: 1, name: label })).toBeDefined();
      expect(button.getAttribute('aria-current')).toBe('page');
    }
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
  });

  it('shows degraded mode and disables TUN with a reason', async () => {
    render(<App />);

    expect(await screen.findByText('降级模式（未安装服务，以当前用户权限运行）')).toBeDefined();
    expect(screen.getByText('PID 4242')).toBeDefined();
    const tun = screen.getByRole('switch', { name: 'TUN 模式' });
    expect((tun as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('未安装 FluxGate 服务，TUN 模式不可用')).toBeDefined();
  });

  it('sends only the changed setting and reflects the backend result', async () => {
    const user = userEvent.setup();
    render(<App />);
    const proxy = await screen.findByRole('switch', { name: '系统代理' });

    await user.click(proxy);

    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ systemProxy: true });
    expect(screen.getByRole('switch', { name: '系统代理' }).getAttribute('aria-checked')).toBe('true');
  });
});
