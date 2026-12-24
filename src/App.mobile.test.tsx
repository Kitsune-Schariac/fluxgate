import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import {
  getCompileStatus,
  onVpnError,
  updateCoreSettings,
  vpnConnect,
  vpnDisconnect,
  vpnPrepare,
  vpnStatus,
  type CoreStatus,
} from './lib/ipc';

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
  // Android 专属命令（U2）：首页 VPN 卡片、设置页 Android 分组和待导入都要用
  vpnStatus: vi.fn(() => Promise.resolve({ running: false, error: null })),
  vpnPrepare: vi.fn(() => Promise.resolve({ granted: true })),
  vpnConnect: vi.fn(() => Promise.resolve()),
  vpnDisconnect: vi.fn(() => Promise.resolve()),
  onVpnError: vi.fn(() => Promise.resolve(() => undefined)),
  notificationPermission: vi.fn(() => Promise.resolve({ state: 'granted' })),
  appListPermission: vi.fn(() => Promise.resolve({ state: 'not_required' })),
  batteryOptimization: vi.fn(() => Promise.resolve({ ignoring: true })),
  requestNotificationPermission: vi.fn(() => Promise.resolve({ state: 'granted' })),
  requestAppListPermission: vi.fn(() => Promise.resolve({ state: 'granted' })),
  requestIgnoreBatteryOptimization: vi.fn(() => Promise.resolve()),
  takePendingImport: vi.fn(() => Promise.resolve({ text: null, error: null })),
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

beforeEach(() => {
  // 每个用例从「未连接」开始：useVpn 会轮询这个状态
  vi.mocked(vpnStatus).mockResolvedValue({ running: false, error: null });
  vi.mocked(vpnPrepare).mockResolvedValue({ granted: true });
  vi.mocked(vpnConnect).mockResolvedValue(undefined);
  vi.mocked(vpnDisconnect).mockResolvedValue(undefined);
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

    expect(screen.getByRole('heading', { level: 1, name: 'FluxGate' })).toBeDefined();
    expect(screen.queryByRole('navigation', { name: '主导航' })?.tagName).toBe('NAV');
    expect(screen.queryByRole('contentinfo', { name: '状态栏' })).toBeNull();
    expect(screen.queryByRole('button', { name: '打开命令面板' })).toBeNull();

    const vpn = await screen.findByRole('switch', { name: 'VPN' });
    expect(vpn.getAttribute('aria-checked')).toBe('false');
  });

  it('connects through the VPN service and asks for authorization first', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('switch', { name: 'VPN' }));

    expect(vi.mocked(vpnPrepare)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(vpnConnect)).toHaveBeenCalledTimes(1);
    // 不再走内核的 TUN 开关（U1 的占位做法）
    expect(vi.mocked(updateCoreSettings)).not.toHaveBeenCalled();
  });

  it('stays in the connecting state until the service is actually running', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('switch', { name: 'VPN' }));

    // 命令已经返回，服务还没起来：不能闪回「未连接」
    await waitFor(() => {
      expect(vi.mocked(vpnStatus).mock.calls.length).toBeGreaterThan(2);
    });
    expect(screen.getByText('连接中')).toBeDefined();
    expect(screen.queryByText('未连接')).toBeNull();
    // 开关先停到要去的那一侧，转着圈等
    const toggle = screen.getByRole('switch', { name: 'VPN' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-busy')).toBe('true');

    vi.mocked(vpnStatus).mockResolvedValue({ running: true, error: null });
    expect(await screen.findByText('已连接')).toBeDefined();
    expect(toggle.getAttribute('aria-busy')).toBeNull();
  });

  it('does not start the service when VPN authorization is refused', async () => {
    const user = userEvent.setup();
    vi.mocked(vpnPrepare).mockResolvedValueOnce({ granted: false });
    render(<App />);

    await user.click(await screen.findByRole('switch', { name: 'VPN' }));

    expect(vi.mocked(vpnConnect)).not.toHaveBeenCalled();
    // 卡片内错误和 toast 都会提示（两处都是 alert）
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((el) => el.textContent.includes('VPN 授权'))).toBe(true);
  });

  it('shows the running state and disconnects through the service', async () => {
    const user = userEvent.setup();
    vi.mocked(vpnStatus).mockResolvedValue({ running: true, error: null });
    render(<App />);

    const toggle = await screen.findByRole('switch', { name: 'VPN' });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    });
    expect(screen.getByText('已连接')).toBeDefined();

    await user.click(toggle);
    expect(vi.mocked(vpnDisconnect)).toHaveBeenCalledTimes(1);
  });

  it('surfaces errors reported by the VPN service', async () => {
    let handler: ((message: string) => void) | null = null;
    vi.mocked(onVpnError).mockImplementation((callback) => {
      handler = callback;
      return Promise.resolve(() => undefined);
    });
    render(<App />);

    await waitFor(() => {
      expect(handler).not.toBeNull();
    });
    act(() => {
      handler?.('VPN 授权已被系统撤销，请重新连接');
    });
    expect(await screen.findByText('VPN 授权已被系统撤销，请重新连接')).toBeDefined();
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

  it('shows the Android group and keeps desktop-only settings out', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('button', { name: '设置' }));

    // Android 分组：VPN 授权、通知、读取应用列表、电池优化、分应用入口（design §5）
    expect(await screen.findByText('分应用代理')).toBeDefined();
    expect(await screen.findByText('通知权限')).toBeDefined();
    expect(await screen.findByText('读取应用列表')).toBeDefined();
    expect(await screen.findByText('电池优化')).toBeDefined();
    expect(await screen.findByText('已允许')).toBeDefined();
    // 配置迁移在 Android 上有系统文档选择器入口
    expect(await screen.findByText('配置迁移')).toBeDefined();
    expect(screen.getByRole('button', { name: /导出/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /导入/ })).toBeDefined();

    // 桌面专属项都不该出现
    expect(screen.queryByText('开机自启')).toBeNull();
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
