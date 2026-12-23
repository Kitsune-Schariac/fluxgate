import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { ConnectionView, CoreStatus, GroupView, Node, Routing } from '../lib/ipc';
import type { MainExit } from '../lib/mainExit';
import { describeExit } from '../lib/exitView';
import { HomePage } from './HomePage';

let push: (list: ConnectionView[]) => void = () => undefined;

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  listNodes: vi.fn(() => Promise.resolve(nodes)),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getTrafficTrend: vi.fn(() => Promise.resolve([])),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  onConnections: vi.fn((handler: (list: ConnectionView[]) => void) => {
    push = handler;
    return Promise.resolve(() => undefined);
  }),
  startConnectionsFeed: vi.fn(() => Promise.resolve()),
  stopConnectionsFeed: vi.fn(() => Promise.resolve()),
}));

const nodes: Node[] = [
  { id: 1, name: '东京 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场' },
  { id: 2, name: '新加坡 02', type: 'trojan', region: 'SG', subscriptionId: 1, subscriptionName: '机场' },
];

function group(name: string, extra: Partial<GroupView> = {}): GroupView {
  return { name, type: 'select', members: [], dynamic: false, takenOver: false, smartId: null, ...extra };
}

const MEMBERS: GroupView['members'] = [
  { name: '自动选择', kind: 'group' },
  { name: '东京 01', kind: 'node' },
  { name: '新加坡 02', kind: 'node' },
];

const routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场', providesDns: false },
  groups: [group('节点选择', { members: MEMBERS }), group('自动选择', { type: 'url-test', takenOver: true }), group('流媒体')],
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

function renderHome(main: MainExitController, status: CoreStatus = running) {
  const props = { core: coreOf(status), delays: delaysOf(), main, onOpenGroup: vi.fn(), onGo: vi.fn() };
  render(
    <HomePage
      {...props}
      traffic={traffic}
      view={describeExit({
        main,
        routing,
        nodes,
        mode: status.settings.mode,
        running: status.core.state === 'running',
      })}
      routing={{ state: { status: 'ready', routing, nodes }, reload: vi.fn() }}
    />,
  );
  return props;
}

const conn = (extra: Partial<ConnectionView>): ConnectionView => ({
  id: 'c1',
  host: 'a.test',
  process: 'chrome.exe',
  rule: 'Match',
  chains: ['东京 01', '节点选择'],
  network: 'tcp',
  upload: 0,
  download: 0,
  uploadSpeed: 0,
  downloadSpeed: 1024,
  start: new Date().toISOString(),
  ...extra,
});

describe('HomePage', () => {
  it('shows the current exit node with its latency and tests it', async () => {
    const user = userEvent.setup();
    const { delays } = renderHome(mainOf(matchExit, '东京 01'));
    const exit = screen.getByRole('region', { name: '当前出口' });

    expect(within(exit).getByText('东京 01')).toBeDefined();
    expect(within(exit).getByText('62 ms')).toBeDefined();
    expect(within(exit).getByText('JP')).toBeDefined();

    await user.click(within(exit).getByRole('button', { name: '测速' }));
    expect(delays.test).toHaveBeenCalledWith(['东京 01']);
  });

  it('switches the exit node in place', async () => {
    const user = userEvent.setup();
    const main = mainOf(matchExit, '东京 01');
    renderHome(main);

    await user.click(screen.getByRole('button', { name: '换出口' }));
    const picker = screen.getByRole('dialog', { name: '切换出口' });
    await user.type(within(picker).getByRole('searchbox', { name: '搜索节点' }), '新加坡');
    const hits = within(picker).getAllByRole('radio');
    expect(hits).toHaveLength(1);
    await user.click(hits[0] as HTMLElement);

    expect(main.select).toHaveBeenCalledWith('新加坡 02');
    expect(screen.queryByRole('dialog', { name: '切换出口' })).toBeNull();
  });

  it('follows a nested group down to the actual node', () => {
    renderHome(mainOf(matchExit, '自动选择'));
    const exit = screen.getByRole('region', { name: '当前出口' });
    expect(within(exit).getByText('新加坡 02')).toBeDefined();
    expect(within(exit).getByText('140 ms')).toBeDefined();
  });

  it('says the core is not running and offers a restart', async () => {
    const user = userEvent.setup();
    const { core } = renderHome(mainOf(matchExit, null), { ...running, core: { state: 'stopped' } });
    expect(within(screen.getByRole('region', { name: '当前出口' })).getByText('内核未运行')).toBeDefined();
    await user.click(screen.getByRole('button', { name: '重启内核' }));
    expect(core.restart).toHaveBeenCalled();
  });

  it('pins another group and warns about a pin that disappeared', async () => {
    const user = userEvent.setup();
    const main = mainOf({ ...matchExit, pinBroken: true }, '东京 01', { pinned: '已删除' });
    renderHome(main);

    expect(screen.getByText(/「已删除」/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: '换出口' }));
    await user.selectOptions(screen.getByRole('combobox', { name: /主出口/ }), '流媒体');
    expect(main.pin).toHaveBeenCalledWith('流媒体');
  });

  it('lists the other groups as shortcuts into the proxy page', async () => {
    const user = userEvent.setup();
    const { onOpenGroup } = renderHome(mainOf(matchExit, '东京 01'));
    const common = screen.getByRole('region', { name: '常用代理组' });

    expect(within(common).queryByText('节点选择')).toBeNull();
    await user.click(within(common).getByRole('button', { name: /流媒体/ }));
    expect(onOpenGroup).toHaveBeenCalledWith('流媒体');
  });

  it('lists the apps using the network with their exit and links to all connections', async () => {
    const user = userEvent.setup();
    const { onOpenGroup, onGo } = renderHome(mainOf(matchExit, '东京 01'));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      push([conn({}), conn({ id: 'c2', process: 'steam.exe', chains: ['DIRECT'] })]);
    });
    const list = screen.getByRole('list', { name: '正在用网的程序' });
    expect(within(list).getByText('chrome')).toBeDefined();
    expect(within(list).getByText('东京 01')).toBeDefined();
    expect(within(list).getByText('steam')).toBeDefined();
    expect(within(list).getByText('直连')).toBeDefined();

    await user.click(within(list).getByRole('button', { name: '节点选择' }));
    expect(onOpenGroup).toHaveBeenCalledWith('节点选择');
    await user.click(screen.getByRole('button', { name: '全部 2 条连接' }));
    expect(onGo).toHaveBeenCalledWith('conn');
  });

  it('offers to turn on the system proxy when nothing is taken over', async () => {
    const user = userEvent.setup();
    const { core } = renderHome(mainOf(matchExit, '东京 01'), {
      ...running,
      settings: { ...running.settings, systemProxy: false },
    });
    expect(screen.getByText(/^打开后走这个出口/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: '打开系统代理' }));
    expect(core.update).toHaveBeenCalledWith({ systemProxy: true });
  });
});
