import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import { appListPermission, type ConnectionView, type CoreStatus, type GroupView, type Node, type Routing } from '../lib/ipc';
import type { MainExit } from '../lib/mainExit';
import { HomePage } from './HomePage';

// 这里的页面只给手机用，桌面的在 src/desktop
vi.mock('../lib/platform', () => ({ IS_ANDROID: true }));

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  listNodes: vi.fn(() => Promise.resolve(nodes)),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getTrafficTrend: vi.fn(() => Promise.resolve([])),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  onConnections: vi.fn((handler: (list: ConnectionView[]) => void) => {
    pushConnections = handler;
    return Promise.resolve(() => undefined);
  }),
  startConnectionsFeed: vi.fn(() => Promise.resolve()),
  stopConnectionsFeed: vi.fn(() => Promise.resolve()),
  vpnStatus: vi.fn(() => Promise.resolve({ running: true, error: null })),
  onVpnError: vi.fn(() => Promise.resolve(() => undefined)),
  appListPermission: vi.fn(() => Promise.resolve({ state: 'granted' })),
  listApps: vi.fn(() => Promise.resolve([{ package: 'org.telegram.messenger', label: 'Telegram', system: false }])),
  appIcon: vi.fn(() => Promise.resolve(null)),
}));

let pushConnections: (list: ConnectionView[]) => void = () => undefined;

function connection(process: string, exit = '东京 01'): ConnectionView {
  return {
    id: process, host: 'a.example', process, rule: 'MATCH', chains: [exit, '节点选择'], network: 'tcp',
    upload: 1, download: 9, uploadSpeed: 0, downloadSpeed: 2048, start: '2026-01-01T00:00:00Z',
  };
}

const nodes: Node[] = [
  { id: 1, name: '东京 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场' },
  { id: 2, name: '新加坡 02', type: 'trojan', region: 'SG', subscriptionId: 1, subscriptionName: '机场' },
];

function group(name: string, extra: Partial<GroupView> = {}): GroupView {
  return { name, type: 'select', members: [], dynamic: false, takenOver: false, smartId: null, ...extra };
}

const routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场', providesDns: false },
  groups: [group('节点选择'), group('自动选择', { type: 'url-test', takenOver: true }), group('流媒体')],
  smartGroups: [],
  providers: [],
  baseRules: ['MATCH,节点选择'],
  overrideRules: [],
} as unknown as Routing;

const running: CoreStatus = {
  backend: 'service',
  core: { state: 'running', pid: 1 },
  settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 7890, systemProxy: true },
  tunAvailable: true,
  error: null,
};

function coreOf(status: CoreStatus): CoreStatusController {
  return { status, busy: false, actionError: null, update: vi.fn(), restart: vi.fn() };
}

const traffic: RealtimeTraffic = { xs: [1], up: [1024], down: [2048], memory: null, error: null };

function mainOf(exit: MainExit, current: string | null, extra: Partial<MainExitController> = {}) {
  return {
    exit,
    current,
    globalMembers: [],
    selections: { 节点选择: current ?? '', 自动选择: '新加坡 02', 流媒体: '东京 01' },
    pinned: null,
    pin: vi.fn(),
    select: vi.fn(() => Promise.resolve()),
    selectIn: vi.fn(() => Promise.resolve()),
    ...extra,
  } satisfies MainExitController;
}

function delaysOf(): DelaysController {
  return { delays: { '东京 01': 62, '新加坡 02': 140 }, testing: new Set(), test: vi.fn(() => Promise.resolve()) };
}

const matchExit: MainExit = { kind: 'group', name: '节点选择', pinned: false, pinBroken: false };

describe('HomePage', () => {
  it('shows the current exit node with its latency and actions', async () => {
    const user = userEvent.setup();
    const delays = delaysOf();
    const onOpenGroup = vi.fn();
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delays}
        main={mainOf(matchExit, '东京 01')}
        onOpenGroup={onOpenGroup}
        onOpenPage={vi.fn()}
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });

    expect(within(exit).getByText('东京 01')).toBeDefined();
    expect(within(exit).getByText('62 ms')).toBeDefined();
    expect(await within(exit).findByText('JP')).toBeDefined();

    await user.click(within(exit).getByRole('button', { name: '测速，现在 62 ms' }));
    expect(delays.test).toHaveBeenCalledWith(['东京 01']);
    await user.click(within(exit).getByRole('button', { name: '换节点' }));
    expect(onOpenGroup).toHaveBeenCalledWith('节点选择');
  });

  it('follows a nested group down to the actual node', () => {
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, '自动选择')}
        onOpenGroup={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });

    expect(within(exit).getByText('新加坡 02')).toBeDefined();
    expect(within(exit).getByText(/节点选择 › 自动选择/)).toBeDefined();
    expect(within(exit).getByText('140 ms')).toBeDefined();
  });

  it('says traffic is direct when MATCH goes to DIRECT', () => {
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf({ kind: 'direct', pinBroken: false }, null)}
        onOpenGroup={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );
    expect(screen.getByText('没命中规则的流量走直连')).toBeDefined();
  });

  it('names the group it will use while the core is stopped', () => {
    render(
      <HomePage
        core={coreOf({ ...running, core: { state: 'stopped' } })}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, null)}
        onOpenGroup={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });
    expect(within(exit).getByText('连接后走这个出口')).toBeDefined();
    expect(within(exit).getByText('节点选择')).toBeDefined();
    expect(within(exit).queryByRole('button', { name: /测速/ })).toBeNull();
  });

  it('warns about a pinned group that disappeared', () => {
    const main = mainOf({ ...matchExit, pinBroken: true }, '东京 01', { pinned: '已删除' });
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={main}
        onOpenGroup={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );

    expect(screen.getByText('钉选的组「已删除」不在当前配置里，暂时改用兜底规则指向的组')).toBeDefined();
  });

  it('lists the apps using the network by their names and links to all connections', async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, '东京 01')}
        onOpenGroup={vi.fn()}
        onOpenPage={onOpenPage}
      />,
    );
    await screen.findByText('已连接');
    act(() => {
      pushConnections([connection('org.telegram.messenger'), connection('com.unknown.app', 'DIRECT')]);
    });

    const apps = screen.getByRole('list', { name: '正在用网的程序' });
    expect(await within(apps).findByText('Telegram')).toBeDefined();
    // 查不到名字的照常显示包名
    expect(within(apps).getByText('com.unknown.app')).toBeDefined();
    expect(within(apps).getByText('直连')).toBeDefined();
    await user.click(screen.getByRole('button', { name: '全部 2 条连接' }));
    expect(onOpenPage).toHaveBeenCalledWith('conn');
  });

  it('shows package names without the app list permission and does not ask for it', async () => {
    vi.mocked(appListPermission).mockResolvedValue({ state: 'denied' });
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, '东京 01')}
        onOpenGroup={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );
    await screen.findByText('已连接');
    act(() => {
      pushConnections([connection('com.spotify.music')]);
    });
    expect(await screen.findByText('com.spotify.music')).toBeDefined();
    expect(appListPermission).toHaveBeenCalled();
  });

  it('lists the other groups as shortcuts into the proxy page', async () => {
    const user = userEvent.setup();
    const onOpenGroup = vi.fn();
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, '东京 01')}
        onOpenGroup={onOpenGroup}
        onOpenPage={vi.fn()}
      />,
    );
    const common = screen.getByRole('region', { name: '常用代理组' });

    expect(within(common).queryByText('节点选择')).toBeNull();
    await user.click(within(common).getByRole('button', { name: /流媒体/ }));
    expect(onOpenGroup).toHaveBeenCalledWith('流媒体');
  });
});
