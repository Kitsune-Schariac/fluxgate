import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import {
  clearNodeFront,
  getRouting,
  listNodes,
  listSubscriptions,
  onSubscriptionsChanged,
  setNodeFront,
  type ChainView,
  type Issue,
  type Node,
  type Routing,
  type Subscription,
} from '../lib/ipc';
import { useRouting } from '../hooks/useRouting';
import { ChainPage as Page } from './ChainPage';

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getRouting: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  onSubscriptionsChanged: vi.fn(),
  clearNodeFront: vi.fn(() => Promise.resolve()),
  setNodeFront: vi.fn(() => Promise.resolve()),
}));

const nodes: Node[] = [
  { id: 1, name: '香港 HKT 01', type: 'vless', region: 'HK', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '东京 IEPL 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 3, name: '美国 洛杉矶 03', type: 'hysteria2', region: 'US', subscriptionId: 2, subscriptionName: '机场B' },
  { id: 4, name: '新加坡 02', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const routing: Omit<Routing, 'chains'> = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
  groups: [
    { name: '自动选择', type: 'select', members: [], dynamic: false, takenOver: false, smartId: null },
    { name: '美国出口', type: 'select', members: [], dynamic: false, takenOver: true, smartId: 7 },
  ],
  smartGroups: [],
  providers: [],
  baseRules: ['MATCH,自动选择'],
  overrideRules: [],
  settings: {
    mainSubscriptionId: null,
    ipv6: false,
    dnsMode: 'fake-ip',
    overrideYaml: '',
    probeUrl: 'https://www.gstatic.com/generate_204',
    findProcess: true,
    outboundInterface: null,
    engine: {
      takeover: true,
      score: 'fail_rate_1h * 1000 + latency_p50',
      intervalSec: 60,
      timeoutMs: 5000,
      select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
    },
  },
};

function chain(patch: Partial<ChainView> & Pick<ChainView, 'nodeId' | 'nodeName'>): ChainView {
  return {
    nodeMissing: false,
    target: null,
    subscriptionFront: null,
    front: null,
    blocked: null,
    excludedFrom: [],
    directInFront: false,
    ...patch,
  };
}

const active = chain({
  nodeId: 3,
  nodeName: '美国 洛杉矶 03',
  target: { kind: 'node', id: 1, name: '香港 HKT 01' },
  front: '香港 HKT 01',
});

const sharedFront = chain({
  nodeId: 2,
  nodeName: '东京 IEPL 01',
  target: { kind: 'node', id: 1, name: '香港 HKT 01' },
  subscriptionFront: '香港 HKT 01',
  front: '香港 HKT 01',
});

const multiHop = chain({
  nodeId: 3,
  nodeName: '美国 洛杉矶 03',
  target: { kind: 'node', id: 2, name: '东京 IEPL 01' },
  front: '东京 IEPL 01',
});

const secondHop = chain({
  nodeId: 2,
  nodeName: '东京 IEPL 01',
  target: { kind: 'node', id: 1, name: '香港 HKT 01' },
  front: '香港 HKT 01',
});

const blocked = chain({
  nodeId: 4,
  nodeName: '新加坡 02',
  target: { kind: 'group', name: '已经删掉的组' },
  blocked: '前置代理组「已经删掉的组」不存在',
});

const fromSubscription = chain({
  nodeId: 2,
  nodeName: '东京 IEPL 01',
  subscriptionFront: '香港 HKT 01',
  front: '香港 HKT 01',
});

const smartFront = chain({
  nodeId: 3,
  nodeName: '美国 洛杉矶 03',
  target: { kind: 'smart', id: 7, name: '日本智能' },
  front: '日本智能',
});

function delaysOf(): DelaysController {
  return { delays: {}, testing: new Set(), test: vi.fn(() => Promise.resolve()) };
}

function mainOf(selections: Record<string, string>): MainExitController {
  return {
    exit: null,
    current: null,
    globalMembers: [],
    selections,
    pinned: null,
    pin: vi.fn(),
    select: vi.fn(() => Promise.resolve()),
    selectIn: vi.fn(() => Promise.resolve()),
  };
}

// 路由数据由 App 顶层传入；测试里用真实的 hook 接上被 mock 的 ipc
function ChainPage(props: Omit<ComponentProps<typeof Page>, 'routing'>) {
  return <Page {...props} routing={useRouting()} />;
}

function renderPage(
  chains: ChainView[],
  focus: Issue['location'] | null = null,
  selections: Record<string, string> = {},
) {
  vi.mocked(getRouting).mockResolvedValue({ ...routing, chains });
  const delays = delaysOf();
  const main = mainOf(selections);
  const view = render(<ChainPage focus={focus} delays={delays} main={main} />);
  return { ...view, delays, main };
}

describe('ChainPage', () => {
  beforeEach(() => {
    vi.mocked(getRouting).mockReset();
    vi.mocked(clearNodeFront).mockClear();
    vi.mocked(setNodeFront).mockClear();
    vi.mocked(listNodes).mockResolvedValue(nodes);
    vi.mocked(listSubscriptions).mockResolvedValue([
      { id: 1, enabled: true },
      { id: 2, enabled: true },
    ] as unknown as Subscription[]);
    vi.mocked(onSubscriptionsChanged).mockResolvedValue(() => undefined);
  });

  it('groups landings that share the same front into one row', async () => {
    renderPage([active, sharedFront]);

    expect(await screen.findByText('美国 洛杉矶 03')).toBeTruthy();
    // 两个落地共用同一个中转：中转卡片只画一次
    expect(screen.getAllByText('香港 HKT 01')).toHaveLength(1);
    expect(screen.getByText('东京 IEPL 01')).toBeTruthy();
    expect(screen.getAllByRole('list', { name: '链式代理列表' })).toHaveLength(1);
  });

  it('expands a multi-hop path in front of the landing', async () => {
    renderPage([multiHop, secondHop]);

    const landing = await screen.findByText('美国 洛杉矶 03');
    const flowRow = landing.closest('li')?.parentElement?.closest('li');
    expect(flowRow).not.toBeNull();
    const row = within(flowRow as HTMLElement);
    expect(row.getByText('东京 IEPL 01')).toBeTruthy();
    expect(row.getByText('香港 HKT 01')).toBeTruthy();
  });

  it('shows why a chain is blocked', async () => {
    renderPage([blocked]);

    expect(await screen.findByText('前置代理组「已经删掉的组」不存在')).toBeTruthy();
    expect(screen.getByText('自己设置，已拦截')).toBeTruthy();
    expect(screen.getByText('已经删掉的组')).toBeTruthy();
  });

  it('marks where a subscription front comes from', async () => {
    renderPage([fromSubscription, sharedFront]);

    expect(await screen.findByText('订阅自带')).toBeTruthy();
    expect(screen.getByText('订阅自带', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('自己设置，覆盖订阅自带的「香港 HKT 01」')).toBeTruthy();
  });

  it('clears a user front and reloads the routing', async () => {
    const user = userEvent.setup();
    renderPage([active]);
    expect(await screen.findByText('美国 洛杉矶 03')).toBeTruthy();
    const before = vi.mocked(getRouting).mock.calls.length;

    await user.click(screen.getByRole('button', { name: '清除「美国 洛杉矶 03」的链式代理设置' }));

    expect(vi.mocked(clearNodeFront)).toHaveBeenCalledWith(3);
    await vi.waitFor(() => {
      expect(vi.mocked(getRouting).mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('opens the dialog with the existing front when editing', async () => {
    const user = userEvent.setup();
    renderPage([active]);
    expect(await screen.findByText('美国 洛杉矶 03')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '修改「美国 洛杉矶 03」的链式代理' }));

    const dialog = screen.getByRole('dialog', { name: '修改链式代理' });
    expect(within(dialog).getByText('美国 洛杉矶 03')).toBeTruthy();
    expect(within(dialog).getByText(/当前：/).textContent).toContain('香港 HKT 01');
  });

  it('adds a chain from the toolbar', async () => {
    const user = userEvent.setup();
    renderPage([]);

    expect(await screen.findByText(/还没有链式代理/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '新增链式代理' }));
    expect(screen.getByRole('dialog', { name: '新增链式代理' })).toBeTruthy();
  });

  it('highlights the landing a compile issue points at', async () => {
    renderPage([active, sharedFront], { kind: 'chain', id: 3 });

    const landed = (await screen.findByText('美国 洛杉矶 03')).closest('.landing');
    expect(landed?.getAttribute('aria-current')).toBe('true');
    const other = screen.getByText('东京 IEPL 01').closest('.landing');
    expect(other?.getAttribute('aria-current')).toBeNull();
  });

  it('scrolls to the landing again when the same issue is located twice', async () => {
    // jsdom 没有 scrollIntoView，补一个桩来数调用次数
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    try {
      vi.mocked(getRouting).mockResolvedValue({ ...routing, chains: [active, sharedFront] });
      const delays = delaysOf();
      const main = mainOf({});
      const view = render(
        <ChainPage focus={{ kind: 'chain', id: 3 }} delays={delays} main={main} />,
      );
      await screen.findByText('美国 洛杉矶 03');
      await vi.waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
      });

      // 同一个落地再点一次「定位」：App 每次给新的 location 对象，页面要重新滚一次
      view.rerender(<ChainPage focus={{ kind: 'chain', id: 3 }} delays={delays} main={main} />);
      await vi.waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledTimes(2);
      });
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('tests every active landing and node hop', async () => {
    const user = userEvent.setup();
    const { delays } = renderPage([multiHop, secondHop, blocked]);
    expect(await screen.findByText('美国 洛杉矶 03')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '测速' }));

    expect(vi.mocked(delays.test)).toHaveBeenCalledWith([
      '美国 洛杉矶 03',
      '香港 HKT 01',
      '东京 IEPL 01',
    ]);
  });

  it('shows the current member of a smart group in the middle', async () => {
    renderPage([smartFront], null, { 日本智能: '东京 IEPL 01' });

    expect(await screen.findByText('现在走 东京 IEPL 01')).toBeTruthy();
    expect(screen.getByText('日本智能')).toBeTruthy();
  });
});
