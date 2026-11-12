import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyDefaultTemplate,
  createQuickRule,
  createRule,
  getCompileStatus,
  getOrchestration,
  listNodes,
  listSubscriptions,
  moveRule,
  type Node,
  type Orchestration,
  type Subscription,
} from '../lib/ipc';
import { RulesPage } from './RulesPage';

const model: Orchestration = {
  groups: [{ id: 2, name: '代理', definition: { kind: 'manual', members: ['DIRECT'], pool: null } }],
  providers: [
    {
      id: 5,
      name: '广告',
      url: 'https://example.com/ads.yaml',
      behavior: 'domain',
      format: 'yaml',
      intervalSec: 86400,
      via: null,
    },
  ],
  rules: [
    { id: 1, ruleType: 'RULE-SET', payload: '5', target: 'REJECT', noResolve: false, enabled: true },
    { id: 2, ruleType: 'DOMAIN-SUFFIX', payload: 'google.com', target: 'group:2', noResolve: false, enabled: true },
  ],
  settings: {
    routingMode: 'custom',
    managedSubscriptionId: null,
    finalTarget: 'group:2',
    ipv6: false,
    dnsMode: 'fake-ip',
    overrideYaml: '',
    probeUrl: 'https://www.gstatic.com/generate_204',
    findProcess: true,
  },
};

// 日本两个节点、美国一个：快速规则默认选节点最多的地区
const nodes: Node[] = [
  { id: 1, name: '日本 01', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '日本 02', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 3, name: '美国 01', type: 'ss', region: 'US', subscriptionId: 1, subscriptionName: '机场A' },
];
const subscriptions = [{ id: 1, name: '机场A', enabled: true }] as Subscription[];

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getOrchestration: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  createRule: vi.fn(),
  createQuickRule: vi.fn(),
  applyDefaultTemplate: vi.fn(),
  moveRule: vi.fn(() => Promise.resolve()),
}));

describe('RulesPage', () => {
  beforeEach(() => {
    vi.mocked(getOrchestration).mockResolvedValue(model);
    vi.mocked(listNodes).mockResolvedValue([]);
    vi.mocked(listSubscriptions).mockResolvedValue([]);
    vi.mocked(applyDefaultTemplate).mockReset();
    vi.mocked(getCompileStatus).mockResolvedValue({
      state: 'ok',
      issues: [],
      warnings: [],
      appliedAt: null,
      pending: false,
    });
  });

  it('lists rules in order with resolved names', async () => {
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);
    const list = await screen.findByRole('list', { name: '规则列表' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]?.textContent).toContain('广告');
    expect(rows[0]?.textContent).toContain('拒绝');
    expect(rows[1]?.textContent).toContain('google.com');
    expect(rows[1]?.textContent).toContain('代理');
    expect(screen.getByLabelText('没有命中任何规则的流量走')).toHaveProperty('value', 'group:2');
  });

  it('moves a rule down', async () => {
    const user = userEvent.setup();
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: '下移第 1 条规则' }));
    expect(vi.mocked(moveRule)).toHaveBeenCalledWith(1, 1);
  });

  it('adds a rule from the dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(createRule).mockResolvedValue({
      id: 3,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: 'REJECT',
      noResolve: false,
      enabled: true,
    });
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '新增规则' }));
    const dialog = screen.getByRole('dialog', { name: '新增规则' });
    await user.type(within(dialog).getByLabelText('匹配内容'), 'example.com');
    await user.selectOptions(within(dialog).getByLabelText('命中后走'), 'REJECT');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(createRule)).toHaveBeenCalledWith({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: 'REJECT',
      noResolve: false,
      enabled: true,
    });
  });

  describe('quick rule', () => {
    beforeEach(() => {
      vi.mocked(listNodes).mockResolvedValue(nodes);
      vi.mocked(listSubscriptions).mockResolvedValue(subscriptions);
      vi.mocked(createQuickRule).mockReset();
      vi.mocked(createQuickRule).mockResolvedValue({
        id: 9,
        ruleType: 'DOMAIN-SUFFIX',
        payload: 'example.com',
        target: 'group:3',
        noResolve: false,
        enabled: true,
      });
    });

    it('turns a pasted url into a domain rule for the chosen region', async () => {
      const user = userEvent.setup();
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      await user.click(await screen.findByRole('button', { name: '快速规则' }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      const target = within(dialog).getByLabelText(/走哪里/);
      expect(target).toHaveProperty('value', 'region:JP');
      expect(within(target).getByRole('option', { name: '日本（2 个节点）' })).toBeTruthy();

      await user.type(within(dialog).getByLabelText(/域名或网址/), 'https://www.example.com/path');
      expect(within(dialog).getByText('将匹配 example.com 及其所有子域名')).toBeTruthy();
      await user.selectOptions(target, 'region:US');
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'DOMAIN-SUFFIX',
        payload: 'example.com',
        noResolve: false,
        target: 'region:US',
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('adds a service as a geosite rule', async () => {
      const user = userEvent.setup();
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      await user.click(await screen.findByRole('button', { name: '快速规则' }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      await user.click(within(dialog).getByRole('radio', { name: '服务' }));
      await user.selectOptions(within(dialog).getByLabelText('服务'), 'netflix');
      await user.selectOptions(within(dialog).getByLabelText(/走哪里/), 'group:2');
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(vi.mocked(createQuickRule)).toHaveBeenCalledWith({
        ruleType: 'GEOSITE',
        payload: 'netflix',
        noResolve: false,
        target: 'group:2',
      });
    });

    it('explains unreadable input without calling the backend', async () => {
      const user = userEvent.setup();
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      await user.click(await screen.findByRole('button', { name: '快速规则' }));
      const dialog = screen.getByRole('dialog', { name: '快速规则' });
      await user.type(within(dialog).getByLabelText(/域名或网址/), 'google');
      await user.click(within(dialog).getByRole('button', { name: '添加' }));

      expect(within(dialog).getByRole('alert').textContent).toContain('认不出域名');
      expect(vi.mocked(createQuickRule)).not.toHaveBeenCalled();
    });

    it('falls back to direct when no region is available', async () => {
      const user = userEvent.setup();
      vi.mocked(listNodes).mockResolvedValue([]);
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      await user.click(await screen.findByRole('button', { name: '快速规则' }));
      expect(screen.getByLabelText(/走哪里/)).toHaveProperty('value', 'DIRECT');
    });
  });

  describe('default template', () => {
    it('is offered only while there are no groups and no rules', async () => {
      const user = userEvent.setup();
      vi.mocked(getOrchestration).mockResolvedValue({ ...model, groups: [], rules: [] });
      vi.mocked(applyDefaultTemplate).mockResolvedValue({ groups: 5, rules: 5 });
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      const apply = await screen.findByRole('button', { name: '应用默认模板' });
      // 应用后回读到的编排不再为空
      vi.mocked(getOrchestration).mockResolvedValue(model);
      await user.click(apply);

      expect(vi.mocked(applyDefaultTemplate)).toHaveBeenCalledOnce();
      expect(await screen.findByRole('list', { name: '规则列表' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '应用默认模板' })).toBeNull();
    });

    it('is not offered when groups exist but rules do not', async () => {
      vi.mocked(getOrchestration).mockResolvedValue({ ...model, rules: [] });
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      expect(await screen.findByText(/还没有规则/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: '应用默认模板' })).toBeNull();
    });

    it('shows why the template could not be applied', async () => {
      const user = userEvent.setup();
      vi.mocked(getOrchestration).mockResolvedValue({ ...model, groups: [], rules: [] });
      vi.mocked(applyDefaultTemplate).mockRejectedValue('还没有可用的节点，请先添加并启用订阅');
      render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

      await user.click(await screen.findByRole('button', { name: '应用默认模板' }));
      expect((await screen.findByRole('alert')).textContent).toContain('请先添加并启用订阅');
    });
  });
});
