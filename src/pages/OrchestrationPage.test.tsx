import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getCompileStatus,
  getGroupSelections,
  getRouting,
  getSmartGroupStatus,
  listNodes,
  selectGroupMember,
  type CompileStatus,
  type Node,
  type Routing,
} from '../lib/ipc';
import { OrchestrationPage } from './OrchestrationPage';

const nodes: Node[] = [
  { id: 1, name: '日本 东京 01', type: 'vmess', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const routing: Routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A' },
  groups: [
    {
      name: '节点选择',
      type: 'select',
      members: [
        { name: '自动选择', kind: 'group' },
        { name: '日本 东京 01', kind: 'node' },
        { name: '新加坡 01', kind: 'node' },
        { name: 'DIRECT', kind: 'builtin' },
      ],
      dynamic: false,
      takenOver: false,
    },
    {
      name: '自动选择',
      type: 'url-test',
      members: [
        { name: '日本 东京 01', kind: 'node' },
        { name: '新加坡 01', kind: 'node' },
      ],
      dynamic: false,
      takenOver: true,
    },
    {
      name: '落地',
      type: 'load-balance',
      members: [{ name: '日本 东京 01', kind: 'node' }],
      dynamic: false,
      takenOver: false,
    },
    { name: '动态组', type: 'url-test', members: [], dynamic: true, takenOver: false },
  ],
  providers: [],
  baseRules: ['MATCH,节点选择'],
  overrideRules: [],
  settings: {
    mainSubscriptionId: 1,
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
      select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
    },
  },
};

const okStatus: CompileStatus = { state: 'ok', issues: [], warnings: [], appliedAt: 1, pending: false };

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getRouting: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  getGroupSelections: vi.fn(),
  selectGroupMember: vi.fn(() => Promise.resolve()),
  getSmartGroupStatus: vi.fn(() =>
    Promise.resolve({ state: 'inactive', current: null, lastDecisionAt: null, error: null, nodes: [] }),
  ),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  onEngineGroupUpdated: vi.fn(() => Promise.resolve(() => undefined)),
}));

describe('OrchestrationPage', () => {
  beforeEach(() => {
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(listNodes).mockResolvedValue(nodes);
    vi.mocked(getCompileStatus).mockResolvedValue(okStatus);
    vi.mocked(getGroupSelections).mockResolvedValue({
      节点选择: '日本 东京 01',
      落地: '日本 东京 01',
    });
    vi.mocked(selectGroupMember).mockReset();
    vi.mocked(selectGroupMember).mockResolvedValue(undefined);
    vi.mocked(getSmartGroupStatus).mockClear();
  });

  it('shows where the base comes from and marks taken-over groups', async () => {
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    expect(await screen.findByText(/底来自机场「机场A」/)).toBeTruthy();
    const list = screen.getByRole('list', { name: '代理组列表' });
    expect(within(list).getByText(/url-test · 2 个成员/)).toBeTruthy();
    expect(within(list).getByText('智能')).toBeTruthy();
  });

  it('switches the member of a select group', async () => {
    const user = userEvent.setup();
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /节点选择/ }));
    const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
    expect(within(choices).getByRole('radio', { name: /日本 东京 01/ }).getAttribute('aria-checked')).toBe(
      'true',
    );

    await user.click(within(choices).getByRole('radio', { name: /新加坡 01/ }));
    expect(vi.mocked(selectGroupMember)).toHaveBeenCalledWith('节点选择', '新加坡 01');
  });

  it('shows why switching failed instead of changing the selection', async () => {
    const user = userEvent.setup();
    vi.mocked(selectGroupMember).mockRejectedValue('内核未运行，无法切换');
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /节点选择/ }));
    const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
    await user.click(within(choices).getByRole('radio', { name: /新加坡 01/ }));

    expect((await screen.findByRole('alert')).textContent).toContain('内核未运行，无法切换');
  });

  it('shows members read-only for groups the engine does not manage', async () => {
    const user = userEvent.setup();
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /落地/ }));
    const members = await screen.findByRole('list', { name: '落地 的成员' });
    expect(within(members).getByText('日本 东京 01')).toBeTruthy();
    expect(within(members).getByText('当前')).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '落地 的成员' })).toBeNull();
  });

  it('reuses the smart runtime panel for taken-over groups', async () => {
    const user = userEvent.setup();
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /自动选择/ }));
    expect(screen.getByText('由 FluxGate 引擎接管')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: '运行状态' })).toBeTruthy();
    expect(vi.mocked(getSmartGroupStatus)).toHaveBeenCalledWith('自动选择');
  });

  it('explains groups whose members are expanded by the kernel', async () => {
    const user = userEvent.setup();
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /动态组/ }));
    expect(screen.getByText(/成员由内核按 use \/ include-all\* 动态展开/)).toBeTruthy();
    expect(screen.getByText('成员由内核展开，这里没有固定成员。')).toBeTruthy();
  });

  it('does not offer switching before the config reached the kernel', async () => {
    const user = userEvent.setup();
    vi.mocked(getGroupSelections).mockResolvedValue({});
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: /节点选择/ }));
    expect(await screen.findByText('内核未运行，或配置还没有下发，暂时不能切换。')).toBeTruthy();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('describes a template base', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'template', subscriptionId: 1, subscriptionName: '机场A' },
    });
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);
    expect(await screen.findByText(/底由默认模板生成/)).toBeTruthy();
  });

  it('explains an empty base when no subscription is enabled', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'none', subscriptionId: null, subscriptionName: null },
      groups: [],
      baseRules: [],
    });
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);
    expect(await screen.findByText(/还没有启用任何订阅/)).toBeTruthy();
    expect(screen.getByText('当前配置里没有代理组。')).toBeTruthy();
  });

  it('shows a read error', async () => {
    vi.mocked(getRouting).mockRejectedValue('数据库损坏');
    render(<OrchestrationPage summary="s" onLocate={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('数据库损坏');
  });
});
