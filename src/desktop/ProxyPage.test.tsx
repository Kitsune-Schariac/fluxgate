import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createSmartGroup,
  deleteSmartGroup,
  getCompileStatus,
  getGroupSelections,
  getRouting,
  getSmartGroupStatus,
  listNodes,
  listSubscriptions,
  selectGroupMember,
  testDelays,
  updateSmartGroup,
  type CompileStatus,
  type Issue,
  type Node,
  type Routing,
  type SmartGroupView,
  type Subscription,
} from '../lib/ipc';
import { useDelays } from '../hooks/useDelays';
import { useMainExit } from '../hooks/useMainExit';
import { useRouting } from '../hooks/useRouting';
import { ProxyPage } from './ProxyPage';

// 延迟和当前选择由 App 顶层传入；测试里用真实的 hook 接上被 mock 的 ipc
function Harness({
  focus = null,
  exitRouting = null,
}: {
  focus?: Issue['location'] | null;
  exitRouting?: Routing | null;
}) {
  const delays = useDelays(true);
  const main = useMainExit({ routing: exitRouting, mode: 'rule', coreRunning: true, appliedAt: 1 });
  return <ProxyPage focus={focus} openGroup={null} mode="rule" routing={useRouting()} delays={delays} main={main} />;
}

const nodes: Node[] = [
  { id: 1, name: '日本 东京 01', type: 'vmess', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const routing: Routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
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
      smartId: null,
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
      smartId: null,
    },
    {
      name: '落地',
      type: 'load-balance',
      members: [{ name: '日本 东京 01', kind: 'node' }],
      dynamic: false,
      takenOver: false,
      smartId: null,
    },
    { name: '动态组', type: 'url-test', members: [], dynamic: true, takenOver: false, smartId: null },
  ],
  smartGroups: [],
  providers: [],
  baseRules: ['MATCH,节点选择'],
  overrideRules: [],
  chains: [],
  settings: {
    mainSubscriptionId: 1,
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

/** 两个进了配置的智能组（一个有节点、一个池为空）和一个因重名没进配置的 */
const usPool: SmartGroupView = {
  id: 7,
  name: '美国稳定',
  pool: { kind: 'region', code: 'JP' },
  probeUrl: 'https://ai.example/probe',
  failoverOnly: true,
  poolSize: 1,
  inConfig: true,
  issue: null,
};
const emptyPool: SmartGroupView = {
  id: 8,
  name: '手选',
  pool: { kind: 'nodes', nodes: [{ id: 99, name: '已经不在的节点' }] },
  probeUrl: null,
  failoverOnly: false,
  poolSize: 0,
  inConfig: true,
  issue: '智能组「手选」的节点池是空的，走它的流量会被拦截',
};
const clashing: SmartGroupView = {
  id: 9,
  name: '落地',
  pool: { kind: 'region', code: 'SG' },
  probeUrl: null,
  failoverOnly: false,
  poolSize: 0,
  inConfig: false,
  issue: '智能组「落地」与底里的代理组重名，没有加入配置',
};
const withSmart: Routing = {
  ...routing,
  groups: [
    ...routing.groups,
    {
      name: '美国稳定',
      type: 'select',
      members: [{ name: '日本 东京 01', kind: 'node' }],
      dynamic: false,
      takenOver: true,
      smartId: 7,
    },
    {
      name: '手选',
      type: 'select',
      members: [{ name: 'REJECT', kind: 'builtin' }],
      dynamic: false,
      takenOver: false,
      smartId: 8,
    },
  ],
  smartGroups: [usPool, emptyPool, clashing],
  overrideRules: [
    {
      id: 1,
      ruleType: 'DOMAIN',
      payload: 'openai.com',
      target: { kind: 'smart', id: 7, name: '美国稳定' },
      noResolve: false,
      enabled: true,
      invalid: null,
    },
  ],
};

const okStatus: CompileStatus = { state: 'ok', issues: [], warnings: [], appliedAt: 1, pending: false };

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getRouting: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  createSmartGroup: vi.fn(),
  updateSmartGroup: vi.fn(),
  deleteSmartGroup: vi.fn(() => Promise.resolve()),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  getGroupSelections: vi.fn(),
  selectGroupMember: vi.fn(() => Promise.resolve()),
  getSmartGroupStatus: vi.fn(() =>
    Promise.resolve({ state: 'inactive', current: null, lastDecisionAt: null, error: null, nodes: [] }),
  ),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  getDelays: vi.fn(() => Promise.resolve({ '日本 东京 01': 180, '新加坡 01': 45 })),
  onDelayResult: vi.fn(() => Promise.resolve(() => undefined)),
  testDelays: vi.fn(() => Promise.resolve()),
  onEngineGroupUpdated: vi.fn(() => Promise.resolve(() => undefined)),
}));

/** 两条链：一条生效、一条被拦截，用来验证成员列表里的行标记 */
const withChains: Routing = {
  ...routing,
  chains: [
    {
      nodeId: 2,
      nodeName: '新加坡 01',
      nodeMissing: false,
      target: { kind: 'node', id: 1, name: '日本 东京 01' },
      subscriptionFront: null,
      front: '日本 东京 01',
      blocked: null,
      excludedFrom: [],
      directInFront: false,
    },
    {
      nodeId: 1,
      nodeName: '日本 东京 01',
      nodeMissing: false,
      target: { kind: 'group', name: '已经删掉的组' },
      subscriptionFront: null,
      front: null,
      blocked: '前置代理组「已经删掉的组」不存在',
      excludedFrom: [],
      directInFront: false,
    },
  ],
};

describe('ProxyPage', () => {
  beforeEach(() => {
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(listNodes).mockResolvedValue(nodes);
    // 节点只留启用订阅的：智能组的对话框要从它们里面选
    vi.mocked(listSubscriptions).mockResolvedValue([{ id: 1, enabled: true } as Subscription]);
    vi.mocked(createSmartGroup).mockReset();
    vi.mocked(updateSmartGroup).mockReset();
    vi.mocked(deleteSmartGroup).mockClear();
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
    render(<Harness />);

    expect(await screen.findByText('来自「机场A」')).toBeTruthy();
    const list = screen.getByRole('list', { name: '代理组列表' });
    expect(within(list).getByText('智能')).toBeTruthy();
  });

  it('switches the member of a select group', async () => {
    const user = userEvent.setup();
    render(<Harness />);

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
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: /节点选择/ }));
    const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
    await user.click(within(choices).getByRole('radio', { name: /新加坡 01/ }));

    expect((await screen.findByRole('alert')).textContent).toContain('内核未运行，无法切换');
  });

  it('shows members read-only for groups the engine does not manage', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: /落地/ }));
    const members = await screen.findByRole('list', { name: '落地 的成员' });
    expect(within(members).getByText('日本 东京 01')).toBeTruthy();
    expect(within(members).getByText(/当前/)).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '落地 的成员' })).toBeNull();
  });

  it('reuses the smart runtime panel for taken-over groups', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: /自动选择/ }));
    expect(screen.getByText('引擎接管')).toBeTruthy();
    expect(await screen.findByRole('region', { name: '运行状态' })).toBeTruthy();
    expect(vi.mocked(getSmartGroupStatus)).toHaveBeenCalledWith('自动选择');
  });

  it('explains groups whose members are expanded by the kernel', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: /动态组/ }));
    expect(screen.getByText(/成员由内核按 use \/ include-all\* 动态展开/)).toBeTruthy();
    expect(screen.getByText('成员由内核展开，这里没有固定成员。')).toBeTruthy();
  });

  it('does not offer switching before the config reached the kernel', async () => {
    const user = userEvent.setup();
    vi.mocked(getGroupSelections).mockResolvedValue({});
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: /节点选择/ }));
    expect(await screen.findByText('内核未运行，或配置还没有下发，暂时不能切换。')).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: /的成员/ })).toBeNull();
  });

  it('describes a template base', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'template', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
    });
    render(<Harness />);
    expect(await screen.findByText('来自默认模板')).toBeTruthy();
  });

  it('explains an empty base when no subscription is enabled', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'none', subscriptionId: null, subscriptionName: null, providesDns: false },
      groups: [],
      baseRules: [],
    });
    render(<Harness />);
    expect(await screen.findByText('还没有启用订阅')).toBeTruthy();
    expect(screen.getByText('当前配置里没有代理组。')).toBeTruthy();
  });

  describe('smart groups', () => {
    it('creates a region pool and rereads the routing', async () => {
      const user = userEvent.setup();
      vi.mocked(createSmartGroup).mockResolvedValue({ ...usPool });
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: '新建智能组' }));
      const dialog = screen.getByRole('dialog', { name: '新建智能组' });
      await user.type(within(dialog).getByLabelText('名称'), '日本稳定');
      // 地区选项来自当前节点，带节点数
      const region = within(dialog).getByRole('combobox', { name: '地区' });
      expect(within(region).getByRole('option', { name: '日本（1 个节点）' })).toBeTruthy();
      await user.selectOptions(region, 'JP');
      await user.click(within(dialog).getByRole('switch', { name: '只在故障时切换' }));
      await user.click(within(dialog).getByRole('button', { name: '保存' }));

      expect(vi.mocked(createSmartGroup)).toHaveBeenCalledWith({
        name: '日本稳定',
        pool: { kind: 'region', code: 'JP' },
        probeUrl: null,
        failoverOnly: true,
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(vi.mocked(getRouting)).toHaveBeenCalledTimes(2);
    });

    it('creates a hand-picked pool and keeps the dialog open on a backend error', async () => {
      const user = userEvent.setup();
      vi.mocked(createSmartGroup).mockRejectedValue('已经有一个叫「手选」的智能组');
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: '新建智能组' }));
      const dialog = screen.getByRole('dialog', { name: '新建智能组' });
      await user.type(within(dialog).getByLabelText('名称'), '手选');
      await user.click(within(dialog).getByRole('radio', { name: '手选节点' }));
      await user.type(within(dialog).getByRole('searchbox', { name: '搜索节点' }), '新加坡');
      expect(within(dialog).queryByRole('checkbox', { name: '日本 东京 01' })).toBeNull();
      await user.click(within(dialog).getByRole('checkbox', { name: '新加坡 01' }));
      expect(within(dialog).getByText(/已选 1 个节点/)).toBeTruthy();
      await user.type(within(dialog).getByLabelText(/探测地址/), 'https://ai.example/probe');
      await user.click(within(dialog).getByRole('button', { name: '保存' }));

      expect(vi.mocked(createSmartGroup)).toHaveBeenCalledWith({
        name: '手选',
        pool: { kind: 'nodes', nodes: [{ id: 2, name: '新加坡 01' }] },
        probeUrl: 'https://ai.example/probe',
        failoverOnly: false,
      });
      expect((await within(dialog).findByRole('alert')).textContent).toContain('已经有一个叫「手选」的智能组');
      expect(screen.getByRole('dialog', { name: '新建智能组' })).toBeTruthy();
    });

    it('shows the definition and runtime of a smart group, without manual switching', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      vi.mocked(getGroupSelections).mockResolvedValue({ 美国稳定: '日本 东京 01' });
      render(<Harness />);

      const list = await screen.findByRole('list', { name: '代理组列表' });
      // 组列表直接显示当前选中的节点
      await user.click(await within(list).findByRole('button', { name: /美国稳定.*日本 东京 01/ }));

      expect(screen.getByRole('heading', { name: '美国稳定' })).toBeTruthy();
      expect(screen.getByText('日本的全部节点，当前可用 1 个')).toBeTruthy();
      expect(screen.getByText('https://ai.example/probe')).toBeTruthy();
      expect(screen.getByText('只在当前节点故障时切换')).toBeTruthy();
      expect(screen.getByText('引擎选节点')).toBeTruthy();
      expect(screen.queryByRole('radiogroup', { name: /的成员/ })).toBeNull();
      expect(await screen.findByRole('region', { name: '运行状态' })).toBeTruthy();
      expect(vi.mocked(getSmartGroupStatus)).toHaveBeenCalledWith('美国稳定');
    });

    it('edits a smart group and warns that renaming drops selections', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      vi.mocked(updateSmartGroup).mockResolvedValue({ ...usPool, name: '日本稳定' });
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /美国稳定/ }));
      await user.click(screen.getByRole('button', { name: '编辑' }));
      const dialog = screen.getByRole('dialog', { name: '编辑智能组' });
      const name = within(dialog).getByLabelText(/名称/);
      expect(within(dialog).queryByText(/需要重新选一次/)).toBeNull();
      await user.clear(name);
      await user.type(name, '日本稳定');
      expect(within(dialog).getByText(/需要重新选一次/)).toBeTruthy();
      await user.click(within(dialog).getByRole('button', { name: '保存' }));

      expect(vi.mocked(updateSmartGroup)).toHaveBeenCalledWith(7, {
        name: '日本稳定',
        pool: { kind: 'region', code: 'JP' },
        probeUrl: 'https://ai.example/probe',
        failoverOnly: true,
      });
    });

    it('explains an empty pool and does not offer switching to REJECT', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      vi.mocked(getGroupSelections).mockResolvedValue({ 手选: 'REJECT' });
      render(<Harness />);

      const list = await screen.findByRole('list', { name: '代理组列表' });
      expect(within(list).getByText('智能组，节点池为空')).toBeTruthy();
      await user.click(within(list).getByRole('button', { name: /手选/ }));

      expect(screen.getByRole('alert').textContent).toContain('节点池是空的，走它的流量会被拦截');
      expect(screen.queryByRole('radiogroup', { name: /的成员/ })).toBeNull();
      expect(screen.queryByRole('region', { name: '运行状态' })).toBeNull();
    });

    it('lists a smart group that clashes with a base group separately and lets it be fixed', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      render(<Harness />);

      const list = await screen.findByRole('list', { name: '代理组列表' });
      // 底里那个「落地」和撞名的智能组各占一行，互不顶替
      expect(within(list).getAllByRole('button', { name: /落地/ })).toHaveLength(2);
      await user.click(within(list).getByRole('button', { name: /落地.*未生效/ }));

      expect(screen.getByRole('alert').textContent).toContain('与底里的代理组重名');
      expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
      expect(screen.queryByRole('list', { name: '落地 的成员' })).toBeNull();
    });

    it('selects the smart group an issue points at', async () => {
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      render(<Harness focus={{ kind: 'group', id: 8 }} />);
      expect(await screen.findByRole('heading', { name: '手选' })).toBeTruthy();
    });

    it('confirms deletion and says how many rules will break', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withSmart);
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /美国稳定/ }));
      await user.click(screen.getByRole('button', { name: '删除' }));
      const dialog = screen.getByRole('dialog', { name: '删除智能组' });
      expect(dialog.textContent).toContain('有 1 条覆盖规则指向它');
      expect(vi.mocked(deleteSmartGroup)).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole('button', { name: '删除' }));

      expect(vi.mocked(deleteSmartGroup)).toHaveBeenCalledWith(7);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('still lists smart groups for editing when no subscription is enabled', async () => {
      vi.mocked(getRouting).mockResolvedValue({
        ...routing,
        source: { kind: 'none', subscriptionId: null, subscriptionName: null, providesDns: false },
        groups: [],
        baseRules: [],
        smartGroups: [{ ...usPool, inConfig: false }],
      });
      render(<Harness />);

      const list = await screen.findByRole('list', { name: '代理组列表' });
      expect(within(list).getByRole('button', { name: /美国稳定.*未生效/ })).toBeTruthy();
    });
  });

  it('shows a read error', async () => {
    vi.mocked(getRouting).mockRejectedValue('数据库损坏');
    render(<Harness />);
    expect((await screen.findByRole('alert')).textContent).toContain('数据库损坏');
  });

  describe('group list', () => {
    it('selects the first group by default', async () => {
      render(<Harness />);

      expect(await screen.findByRole('heading', { name: '节点选择' })).toBeTruthy();
      expect(await screen.findByRole('radiogroup', { name: '节点选择 的成员' })).toBeTruthy();
    });

    it('defaults to the group the home exit points at', async () => {
      const exitRouting: Routing = { ...routing, baseRules: ['MATCH,落地'] };
      vi.mocked(getRouting).mockResolvedValue(exitRouting);
      render(<Harness exitRouting={exitRouting} />);

      expect(await screen.findByRole('list', { name: '落地 的成员' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: '落地' })).toBeTruthy();
      expect(screen.getByText('主出口')).toBeTruthy();
    });

    it('switches a group by clicking a card', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
      await user.click(within(choices).getByRole('radio', { name: /新加坡 01/ }));

      expect(vi.mocked(selectGroupMember)).toHaveBeenCalledWith('节点选择', '新加坡 01');
    });
  });

  describe('members', () => {
    it('shows latency, filters by region name and sorts by latency', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /节点选择/ }));
      const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
      const radios = within(choices).getAllByRole('radio');
      expect(radios).toHaveLength(4);
      // 按延迟排：节点从低到高，组和内置出站排在前面（它们不多，混在一起找不到）
      await user.selectOptions(screen.getByRole('combobox', { name: '排序' }), '按延迟');
      const names = within(choices)
        .getAllByRole('radio')
        .map((r) => r.textContent);
      expect(names.findIndex((n) => n.includes('新加坡 01'))).toBeLessThan(
        names.findIndex((n) => n.includes('日本 东京 01')),
      );
      expect(within(choices).getByText('45 ms')).toBeTruthy();

      await user.type(screen.getByRole('searchbox', { name: '搜索节点' }), '日本');
      expect(within(choices).getAllByRole('radio')).toHaveLength(1);
    });

    it('filters by region and keeps the order still after picking a node', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      const choices = await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
      const order = () => within(choices).getAllByRole('radio').map((r) => r.textContent);
      // 正在用的东京排在更快的新加坡前面
      const before = order();
      expect(before.findIndex((n) => n.includes('日本 东京 01'))).toBeLessThan(
        before.findIndex((n) => n.includes('新加坡 01')),
      );
      vi.mocked(getGroupSelections).mockResolvedValue({ 节点选择: '新加坡 01', 落地: '日本 东京 01' });
      await user.click(within(choices).getByRole('radio', { name: /新加坡 01/ }));
      await waitFor(() => {
        expect(within(choices).getByRole('radio', { name: /新加坡 01/ }).getAttribute('aria-checked')).toBe('true');
      });
      expect(order()).toEqual(before);

      await user.click(screen.getByRole('button', { name: '新加坡 1' }));
      expect(within(choices).getAllByRole('radio')).toHaveLength(1);
      await user.click(screen.getByRole('button', { name: '全部 4' }));
      expect(within(choices).getAllByRole('radio')).toHaveLength(4);
    });

    it('tests the visible nodes of a group', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /节点选择/ }));
      await screen.findByRole('radiogroup', { name: '节点选择 的成员' });
      await user.click(screen.getByRole('button', { name: '测速' }));

      expect(vi.mocked(testDelays)).toHaveBeenCalledWith(['新加坡 01', '日本 东京 01']);
    });

    it('lists every node of the enabled subscriptions as a read-only library', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /全部节点/ }));
      const all = screen.getByRole('list', { name: '全部节点' });
      expect(within(all).getAllByRole('listitem')).toHaveLength(2);
      expect(within(all).getAllByText(/机场A/)).toHaveLength(2);
      expect(screen.queryByRole('radiogroup', { name: /的成员/ })).toBeNull();
    });

    it('marks chain members on the cards and has no chain entry on the proxy page', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue(withChains);
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /全部节点/ }));
      const all = screen.getByRole('list', { name: '全部节点' });
      expect(within(all).getByText(/经 日本 东京 01/)).toBeTruthy();
      expect(within(all).getByText(/链已拦截/)).toBeTruthy();

      // 链式代理已经独立成页：代理页里不再有伪组入口和面板
      expect(screen.queryByRole('button', { name: /链式代理/ })).toBeNull();
      expect(screen.queryByRole('region', { name: '链式代理' })).toBeNull();
    });

    it('pins a select group as the main exit', async () => {
      const user = userEvent.setup();
      render(<Harness />);

      await user.click(await screen.findByRole('button', { name: /节点选择/ }));
      await user.click(screen.getByRole('button', { name: '钉为主出口' }));

      expect(localStorage.getItem('fluxgate.mainGroup')).toBe('节点选择');
      expect(screen.getByRole('button', { name: '取消主出口' })).toBeTruthy();
    });
  });
});
