import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createQuickRule,
  createRule,
  deleteRule,
  getCompileStatus,
  getRouting,
  listNodes,
  listSubscriptions,
  moveRule,
  moveRuleTo,
  updateRule,
  type Node,
  type OverrideRule,
  type Routing,
  type Subscription,
} from '../lib/ipc';
import { ToastProvider } from '../components/Toast';
import { useRouting } from '../hooks/useRouting';
import { RulesPage as Page } from './RulesPage';

const providers: Routing['providers'] = [
  {
    name: '广告',
    type: 'http',
    behavior: 'domain',
    format: 'yaml',
    url: 'https://example.com/ads.yaml',
    intervalSec: 86400,
  },
];

const overrideRules: OverrideRule[] = [
  {
    id: 1,
    ruleType: 'RULE-SET',
    payload: '广告',
    target: { kind: 'reject' },
    noResolve: false,
    enabled: true,
    invalid: null,
  },
  {
    id: 2,
    ruleType: 'DOMAIN-SUFFIX',
    payload: 'google.com',
    target: { kind: 'group', name: '代理' },
    noResolve: false,
    enabled: true,
    invalid: null,
  },
  {
    id: 3,
    ruleType: 'DOMAIN',
    payload: 'gone.example.com',
    target: { kind: 'node', id: 99, name: '已删除节点' },
    noResolve: false,
    enabled: true,
    invalid: '第 3 条规则（DOMAIN）指向的节点「已删除节点」不存在，目标可能已被删除',
  },
];

const routing: Routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
  groups: [
    {
      name: '代理',
      type: 'select',
      members: [{ name: '日本 01', kind: 'node' }],
      dynamic: false,
      takenOver: false,
      smartId: null,
    },
  ],
  smartGroups: [],
  providers,
  baseRules: [
    'DOMAIN-SUFFIX,google.com,代理',
    'DOMAIN-SUFFIX,ads.com,REJECT',
    'AND,((DOMAIN,a.com),(NETWORK,tcp)),代理',
  ],
  overrideRules,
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

const nodes: Node[] = [
  { id: 1, name: '日本 01', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

// 路由数据由 App 顶层传入；测试里用真实的 hook 接上被 mock 的 ipc
function RulesPage(props: Omit<ComponentProps<typeof Page>, 'routing' | 'onOpenGroup'>) {
  return <Page {...props} routing={useRouting()} onOpenGroup={vi.fn()} />;
}

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getRouting: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(() => Promise.resolve()),
  moveRule: vi.fn(() => Promise.resolve()),
  moveRuleTo: vi.fn(() => Promise.resolve()),
  createQuickRule: vi.fn(),
}));

describe('RulesPage', () => {
  beforeEach(() => {
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(listNodes).mockResolvedValue(nodes);
    vi.mocked(listSubscriptions).mockResolvedValue([{ id: 1, enabled: true } as Subscription]);
    vi.mocked(getCompileStatus).mockResolvedValue({
      state: 'ok',
      issues: [],
      warnings: [],
      appliedAt: null,
      pending: false,
    });
    vi.mocked(createRule).mockResolvedValue({
      id: 9,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: { kind: 'node', id: 1, name: '日本 01' },
      noResolve: false,
      enabled: true,
    });
    vi.mocked(updateRule).mockResolvedValue({
      id: 2,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'google.com',
      target: { kind: 'group', name: '代理' },
      noResolve: false,
      enabled: false,
    });
    vi.mocked(deleteRule).mockResolvedValue(undefined);
    vi.mocked(moveRule).mockResolvedValue(undefined);
    vi.mocked(createQuickRule).mockResolvedValue({
      id: 10,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: { kind: 'group', name: '代理' },
      noResolve: false,
      enabled: true,
    });
  });

  it('lists override rules with resolved targets and invalidation reasons', async () => {
    render(<RulesPage focus={null} />);
    const list = await screen.findByRole('list', { name: '我的规则' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]?.textContent).toContain('广告');
    expect(rows[0]?.textContent).toContain('拒绝');
    expect(rows[1]?.textContent).toContain('google.com');
    expect(rows[1]?.textContent).toContain('代理');
    expect(rows[2]?.textContent).toContain('已删除节点');
    expect(rows[2]?.textContent).toContain('指向的节点「已删除节点」不存在');
  });

  it('moves a rule with Alt+arrow keys on its handle', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);
    const handle = await screen.findByRole('button', { name: '调整第 1 条规则的顺序' });
    handle.focus();
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(vi.mocked(moveRule)).toHaveBeenCalledWith(1, 1);

    // 已经在最上面：Alt+↑ 不发请求
    vi.mocked(moveRule).mockClear();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(vi.mocked(moveRule)).not.toHaveBeenCalled();
  });

  it('highlights the rule an issue points at', async () => {
    render(<RulesPage focus={{ kind: 'rule', id: 2 }} />);
    const list = await screen.findByRole('list', { name: '我的规则' });
    const located = within(list)
      .getAllByRole('listitem')
      .filter((li) => li.className.includes('located'));
    expect(located).toHaveLength(1);
    expect(located[0]?.textContent).toContain('google.com');
  });

  it('toggles a rule through updateRule with the same fields', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);
    await user.click(await screen.findByRole('switch', { name: '启用第 2 条规则' }));
    expect(vi.mocked(updateRule)).toHaveBeenCalledWith(2, {
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'google.com',
      target: { kind: 'group', name: '代理' },
      noResolve: false,
      enabled: false,
    });
  });

  it('adds a rule that targets a specific node', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);

    await user.click(await screen.findByRole('button', { name: '完整规则' }));
    const dialog = screen.getByRole('dialog', { name: '新增规则' });
    await user.type(within(dialog).getByLabelText('匹配内容'), 'example.com');
    await user.type(within(dialog).getByRole('searchbox', { name: '搜索目标' }), '日本');
    await user.click(within(dialog).getByRole('option', { name: '日本 01' }));
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(createRule)).toHaveBeenCalledWith({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: { kind: 'node', id: 1, name: '日本 01' },
      noResolve: false,
      enabled: true,
    });
  });

  it('offers smart groups as targets and saves them by id', async () => {
    const user = userEvent.setup();
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      groups: [
        ...routing.groups,
        {
          name: '美国稳定',
          type: 'select',
          members: [{ name: '日本 01', kind: 'node' }],
          dynamic: false,
          takenOver: true,
          smartId: 7,
        },
      ],
    });
    render(<RulesPage focus={null} />);

    await user.click(await screen.findByRole('button', { name: '完整规则' }));
    const dialog = screen.getByRole('dialog', { name: '新增规则' });
    await user.type(within(dialog).getByLabelText('匹配内容'), 'openai.com');
    // 智能组单独成区，不混在底的代理组里
    const smart = within(dialog).getByRole('group', { name: '智能组' });
    expect(within(within(dialog).getByRole('group', { name: '代理组' })).queryByText('美国稳定')).toBeNull();
    await user.click(within(smart).getByRole('option', { name: '美国稳定' }));
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(createRule)).toHaveBeenCalledWith({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'openai.com',
      target: { kind: 'smart', id: 7, name: '美国稳定' },
      noResolve: false,
      enabled: true,
    });
  });

  it('edits a rule without losing its group target', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);

    await user.click(await screen.findByRole('button', { name: '编辑第 2 条规则' }));
    const dialog = screen.getByRole('dialog', { name: '编辑规则' });
    expect(within(dialog).getByText(/当前：/).textContent).toContain('代理');
    await user.clear(within(dialog).getByLabelText('匹配内容'));
    await user.type(within(dialog).getByLabelText('匹配内容'), 'mail.google.com');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(updateRule)).toHaveBeenCalledWith(2, {
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'mail.google.com',
      target: { kind: 'group', name: '代理' },
      noResolve: false,
      enabled: true,
    });
  });

  it('deletes a rule right away and puts it back in place on undo', async () => {
    const user = userEvent.setup();
    vi.mocked(createRule).mockResolvedValue({ ...overrideRules[1], id: 42 } as OverrideRule);
    render(
      <ToastProvider>
        <RulesPage focus={null} />
      </ToastProvider>,
    );

    await user.click(await screen.findByRole('button', { name: '删除第 2 条规则' }));
    expect(vi.mocked(deleteRule)).toHaveBeenCalledWith(2);
    await user.click(await screen.findByRole('button', { name: '撤销' }));

    expect(vi.mocked(createRule)).toHaveBeenCalledWith({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'google.com',
      target: { kind: 'group', name: '代理' },
      noResolve: false,
      enabled: true,
    });
    await vi.waitFor(() => {
      expect(vi.mocked(moveRuleTo)).toHaveBeenCalledWith(42, 1);
    });
  });

  it('shows the airport rules read-only, with search and whole composite lines', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);

    await user.click(await screen.findByRole('radio', { name: '机场规则 3' }));
    const list = screen.getByRole('list', { name: '机场规则' });
    expect(within(list).getByText('AND,((DOMAIN,a.com),(NETWORK,tcp)),代理')).toBeTruthy();
    expect(within(list).getAllByText('DOMAIN-SUFFIX')).toHaveLength(2);

    await user.type(screen.getByRole('searchbox', { name: '搜索机场规则' }), 'ADS');
    expect(screen.queryByText(/google\.com/)).toBeNull();
    const hit = screen.getByRole('list', { name: '机场规则' });
    // 序号是它在原列表里的位置，也就是匹配顺序
    expect(within(hit).getByRole('listitem').textContent).toMatch(/^2.*ads\.com/);

    await user.type(screen.getByRole('searchbox', { name: '搜索机场规则' }), 'nothing-matches');
    expect(screen.getByText('没有匹配的规则。')).toBeTruthy();
  });

  it('windows long base rule lists', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      baseRules: Array.from(
        { length: 2000 },
        (_, i) => `DOMAIN-SUFFIX,site${String(i)}.example.com,DIRECT`,
      ),
    });
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);

    await user.click(await screen.findByRole('radio', { name: '机场规则 2,000' }));
    const list = screen.getByRole('list', { name: '机场规则' });
    const rows = within(list).getAllByRole('listitem');
    // 只渲染可视范围附近的行，不会把 2000 条全塞进 DOM
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it('lists rule sets read-only', async () => {
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);
    await user.click(await screen.findByRole('radio', { name: /^规则集/ }));
    const list = screen.getByRole('list', { name: '规则集' });
    expect(within(list).getByText('广告')).toBeTruthy();
    expect(within(list).getByText('http，domain，yaml')).toBeTruthy();
    expect(within(list).getByText('https://example.com/ads.yaml')).toBeTruthy();
  });

  it('labels the base by its source and explains an empty base', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'template', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
      baseRules: [],
      providers: [],
    });
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);
    await user.click(await screen.findByRole('radio', { name: '默认规则 0' }));
    expect(screen.getByText('这份配置里没有规则。')).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: '规则集 0' }));
    expect(screen.getByText(/这份配置里没有规则集/)).toBeTruthy();
  });

  it('says when no subscription is enabled', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'none', subscriptionId: null, subscriptionName: null, providesDns: false },
      groups: [],
      providers: [],
      baseRules: [],
      overrideRules: [],
    });
    const user = userEvent.setup();
    render(<RulesPage focus={null} />);
    await user.click(await screen.findByRole('radio', { name: '底规则 0' }));
    expect(screen.getByText(/还没有启用任何订阅，当前配置全部直连/)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: '规则集 0' }));
    expect(screen.getByText('还没有启用任何订阅，暂时没有规则集。')).toBeTruthy();
  });

  describe('quick rule dialog', () => {
    it('gives focus back to its button when cancelled', async () => {
      const user = userEvent.setup();
      render(<RulesPage focus={null} />);
      const opener = await screen.findByRole('button', { name: /按服务添加/ });
      await user.click(opener);
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      await user.click(within(dialog).getByRole('button', { name: '取消' }));

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(opener);
    });

    it('targets the first group by default and can point at a node', async () => {
      const user = userEvent.setup();
      render(<RulesPage focus={null} />);

      await user.click(await screen.findByRole('button', { name: /按服务添加/ }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      expect(within(dialog).getByText(/当前：/).textContent).toContain('代理');

      await user.click(within(dialog).getByRole('radio', { name: '域名' }));
      await user.type(within(dialog).getByLabelText(/域名或网址/), 'https://www.example.com/path');
      await user.type(within(dialog).getByRole('searchbox', { name: '搜索目标' }), '新加坡');
      await user.click(within(dialog).getByRole('option', { name: '新加坡 01' }));
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'DOMAIN-SUFFIX',
        payload: 'example.com',
        noResolve: false,
        target: { kind: 'node', id: 2, name: '新加坡 01' },
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('adds a service as a geosite rule for a group', async () => {
      const user = userEvent.setup();
      render(<RulesPage focus={null} />);

      await user.click(await screen.findByRole('button', { name: /按服务添加/ }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      // 从「按服务添加」进来，直接停在服务上
      await user.selectOptions(within(dialog).getByLabelText('服务'), 'netflix');
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'GEOSITE',
        payload: 'netflix',
        noResolve: false,
        target: { kind: 'group', name: '代理' },
      });
    });

    it('explains unreadable input without calling the backend', async () => {
      const user = userEvent.setup();
      vi.mocked(createQuickRule).mockClear();
      render(<RulesPage focus={null} />);

      await user.click(await screen.findByRole('button', { name: /按服务添加/ }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      await user.click(within(dialog).getByRole('radio', { name: '域名' }));
      await user.type(within(dialog).getByLabelText(/域名或网址/), 'google');
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(within(dialog).getByRole('alert').textContent).toContain('认不出域名');
      expect(vi.mocked(createQuickRule)).not.toHaveBeenCalled();
    });

    it('falls back to direct when the base has no group', async () => {
      const user = userEvent.setup();
      vi.mocked(getRouting).mockResolvedValue({ ...routing, groups: [] });
      render(<RulesPage focus={null} />);

      await user.click(await screen.findByRole('button', { name: /按服务添加/ }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      expect(within(dialog).getByText(/当前：/).textContent).toContain('直连');
    });
  });

  describe('inline quick add', () => {
    it('adds a domain to the first group from one line', async () => {
      const user = userEvent.setup();
      vi.mocked(createQuickRule).mockClear();
      render(<RulesPage focus={null} />);

      const input = await screen.findByRole('textbox', { name: '匹配内容' });
      await user.type(input, 'https://www.example.com/path');
      expect(screen.getByText('将添加为：域名后缀 example.com，排在第一条')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: '添加规则' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'DOMAIN-SUFFIX',
        payload: 'example.com',
        noResolve: false,
        target: { kind: 'group', name: '代理' },
      });
    });

    it('can send it straight to direct', async () => {
      const user = userEvent.setup();
      vi.mocked(createQuickRule).mockClear();
      render(<RulesPage focus={null} />);

      await user.type(await screen.findByRole('textbox', { name: '匹配内容' }), '10.0.0.1');
      await user.selectOptions(screen.getByRole('combobox', { name: '出口' }), 'direct');
      await user.click(screen.getByRole('button', { name: '添加规则' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'IP-CIDR',
        payload: '10.0.0.1/32',
        noResolve: true,
        target: { kind: 'direct' },
      });
    });

    it('explains unreadable input without calling the backend', async () => {
      const user = userEvent.setup();
      vi.mocked(createQuickRule).mockClear();
      render(<RulesPage focus={null} />);

      await user.type(await screen.findByRole('textbox', { name: '匹配内容' }), 'google');
      await user.click(screen.getByRole('button', { name: '添加规则' }));

      expect(screen.getByRole('alert').textContent).toContain('认不出域名');
      expect(vi.mocked(createQuickRule)).not.toHaveBeenCalled();
    });

    it('starts from what the connections page passed over', async () => {
      render(<RulesPage focus={null} prefill={{ host: 'chatgpt.com', group: '代理' }} />);

      const input = await screen.findByRole<HTMLInputElement>('textbox', { name: '匹配内容' });
      expect(input.value).toBe('chatgpt.com');
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '出口' }).value).toBe('group:代理');
    });
  });
});
