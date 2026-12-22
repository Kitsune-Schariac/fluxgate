import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import type { CoreStatus, GroupView, Node, Routing } from '../lib/ipc';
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
}));

vi.mock('../components/TimeSeriesChart', () => ({
  TimeSeriesChart: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));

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
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });

    expect(within(exit).getByText('东京 01')).toBeDefined();
    expect(within(exit).getByText('62 ms')).toBeDefined();
    expect(await within(exit).findByText('JP')).toBeDefined();

    await user.click(within(exit).getByRole('button', { name: '测速' }));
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
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });

    expect(within(exit).getByText('新加坡 02')).toBeDefined();
    expect(within(exit).getByText('经由 自动选择')).toBeDefined();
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
      />,
    );
    expect(screen.getByText('未命中规则的流量不走代理。')).toBeDefined();
  });

  it('says the core is not running instead of showing a node', () => {
    render(
      <HomePage
        core={coreOf({ ...running, core: { state: 'stopped' } })}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={mainOf(matchExit, null)}
        onOpenGroup={vi.fn()}
      />,
    );
    const exit = screen.getByRole('region', { name: '当前出口' });
    expect(within(exit).getByText('内核未运行')).toBeDefined();
  });

  it('pins another group and warns about a pin that disappeared', async () => {
    const user = userEvent.setup();
    const main = mainOf({ ...matchExit, pinBroken: true }, '东京 01', { pinned: '已删除' });
    render(
      <HomePage
        core={coreOf(running)}
        traffic={traffic}
        routing={routing}
        delays={delaysOf()}
        main={main}
        onOpenGroup={vi.fn()}
      />,
    );

    expect(screen.getByText('钉选的组「已删除」不在当前配置里，暂时改用 MATCH 指向的组')).toBeDefined();
    await user.selectOptions(screen.getByRole('combobox', { name: '主出口' }), '流媒体');
    expect(main.pin).toHaveBeenCalledWith('流媒体');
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
      />,
    );
    const common = screen.getByRole('region', { name: '常用代理组' });

    expect(within(common).queryByText('节点选择')).toBeNull();
    await user.click(within(common).getByRole('button', { name: /流媒体/ }));
    expect(onOpenGroup).toHaveBeenCalledWith('流媒体');
  });
});
