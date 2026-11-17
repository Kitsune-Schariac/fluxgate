import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addRemoteSubscription,
  deleteSubscription,
  getRouting,
  listNodes,
  listSubscriptions,
  updateCompilerSettings,
  type CompilerSettings,
  type Node,
  type Routing,
  type Subscription,
} from '../lib/ipc';
import { SubscriptionsPage } from './SubscriptionsPage';

const airport: Subscription = {
  id: 1,
  name: '机场A',
  kind: 'remote',
  url: 'https://sub.example.com/api?token=SECRET',
  userAgent: 'clash.meta',
  viaProxy: false,
  intervalMin: 1440,
  enabled: true,
  updatedAt: Math.floor(Date.now() / 1000) - 300,
  attemptedAt: Math.floor(Date.now() / 1000) - 60,
  lastError: '服务器返回 HTTP 403',
  upload: 1024 ** 3,
  download: 9 * 1024 ** 3,
  total: 100 * 1024 ** 3,
  expireAt: null,
  skipped: 3,
  filtered: 2,
  nodeCount: 2,
  hasConfig: false,
  updating: false,
};

const second: Subscription = {
  ...airport,
  id: 2,
  name: '机场B',
  url: 'https://other.example.com/sub',
  lastError: null,
  hasConfig: true,
};

const nodes: Node[] = [
  { id: 10, name: '🇯🇵 日本 01', type: 'vmess', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 11, name: '新加坡 IPLC', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const compilerSettings: CompilerSettings = {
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
    select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
  },
};

const routing: Routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
  groups: [],
  smartGroups: [],
  providers: [],
  baseRules: [],
  overrideRules: [],
  settings: compilerSettings,
};

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  listSubscriptions: vi.fn(),
  listNodes: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getRouting: vi.fn(),
  updateCompilerSettings: vi.fn(),
  addRemoteSubscription: vi.fn(),
  deleteSubscription: vi.fn(() => Promise.resolve()),
}));

describe('SubscriptionsPage', () => {
  beforeEach(() => {
    vi.mocked(listSubscriptions).mockResolvedValue([airport]);
    vi.mocked(listNodes).mockResolvedValue(nodes);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(updateCompilerSettings).mockReset();
    vi.mocked(updateCompilerSettings).mockImplementation((next) => Promise.resolve(next));
  });

  it('shows subscription status, usage, last error and nodes', async () => {
    render(<SubscriptionsPage summary="s" />);

    expect(await screen.findByText('机场A', { selector: 'span' })).toBeDefined();
    // 只显示主机名，不铺开带 token 的完整链接
    expect(screen.getByText('sub.example.com')).toBeDefined();
    expect(screen.queryByText(/SECRET/)).toBeNull();
    expect(screen.getByText(/2 个节点 · 跳过 3 条 · 过滤 2 条信息节点 · 更新于 5 分钟前/)).toBeDefined();
    expect(screen.getByText('已用 10 GB / 100 GB')).toBeDefined();
    expect(screen.getByRole('meter', { name: '已用流量' }).getAttribute('aria-valuenow')).toBe('10');
    expect(screen.getByRole('alert').textContent).toContain('服务器返回 HTTP 403');

    const table = screen.getByRole('table');
    expect(within(table).getByText('日本')).toBeDefined();
    expect(within(table).getByText('新加坡')).toBeDefined();
  });

  it('filters nodes by region and name', async () => {
    const user = userEvent.setup();
    render(<SubscriptionsPage summary="s" />);
    await screen.findByRole('table');

    await user.selectOptions(screen.getByRole('combobox', { name: '按地区筛选' }), 'SG');
    expect(within(screen.getByRole('table')).queryByText('🇯🇵 日本 01')).toBeNull();
    expect(screen.getByText('1 / 2 个')).toBeDefined();

    await user.selectOptions(screen.getByRole('combobox', { name: '按地区筛选' }), 'all');
    await user.type(screen.getByRole('searchbox', { name: '搜索节点名称' }), '日本');
    expect(within(screen.getByRole('table')).queryByText('新加坡 IPLC')).toBeNull();
  });

  it('adds a remote subscription and keeps the dialog open on failure', async () => {
    const user = userEvent.setup();
    vi.mocked(addRemoteSubscription)
      .mockRejectedValueOnce('订阅里没有可用节点（跳过 4 条，过滤 0 条）')
      .mockResolvedValueOnce(airport);
    render(<SubscriptionsPage summary="s" />);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '添加订阅' }));
    const dialog = screen.getByRole('dialog', { name: '添加订阅' });
    await user.type(within(dialog).getByRole('textbox', { name: '订阅链接' }), 'https://new.example.com/s');
    await user.click(within(dialog).getByRole('button', { name: '添加' }));

    expect(addRemoteSubscription).toHaveBeenCalledWith({
      url: 'https://new.example.com/s',
      name: undefined,
      userAgent: undefined,
      viaProxy: false,
      intervalMin: 1440,
    });
    expect((await within(dialog).findByRole('alert')).textContent).toContain('没有可用节点');

    await user.click(within(dialog).getByRole('button', { name: '添加' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('confirms before deleting', async () => {
    const user = userEvent.setup();
    render(<SubscriptionsPage summary="s" />);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '删除 机场A' }));
    const dialog = screen.getByRole('dialog', { name: '删除订阅' });
    expect(dialog.textContent).toContain('2 个节点会一起删除');
    expect(deleteSubscription).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(deleteSubscription).toHaveBeenCalledWith(1);
  });

  it('marks the effective main subscription only when there are several', async () => {
    vi.mocked(listSubscriptions).mockResolvedValue([airport, second]);
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'airport', subscriptionId: 2, subscriptionName: '机场B', providesDns: false },
    });
    render(<SubscriptionsPage summary="s" />);

    const rows = await screen.findAllByRole('listitem');
    const subscriptions = screen.getByRole('list');
    await within(subscriptions).findByText('主订阅');
    expect(within(rows[0] as HTMLElement).queryByText('主订阅')).toBeNull();
    expect(within(rows[1] as HTMLElement).getByText('主订阅')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByRole('button', { name: '设为主订阅' })).toBeTruthy();
    expect(within(rows[1] as HTMLElement).queryByRole('button', { name: '设为主订阅' })).toBeNull();
  });

  it('sets another subscription as the main one', async () => {
    const user = userEvent.setup();
    vi.mocked(listSubscriptions).mockResolvedValue([airport, second]);
    render(<SubscriptionsPage summary="s" />);

    const subscriptions = await screen.findByRole('list');
    await within(subscriptions).findByText('主订阅');
    await user.click(screen.getByRole('button', { name: '设为主订阅' }));

    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      mainSubscriptionId: 2,
    });
  });

  it('does not mention the main subscription when there is only one', async () => {
    render(<SubscriptionsPage summary="s" />);
    await screen.findByRole('table');
    expect(screen.queryByText('主订阅')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为主订阅' })).toBeNull();
  });
});
