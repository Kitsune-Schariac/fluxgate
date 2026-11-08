import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addRemoteSubscription,
  deleteSubscription,
  listNodes,
  listSubscriptions,
  type Node,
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
  updating: false,
};

const nodes: Node[] = [
  { id: 10, name: '🇯🇵 日本 01', type: 'vmess', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 11, name: '新加坡 IPLC', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  listSubscriptions: vi.fn(),
  listNodes: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  addRemoteSubscription: vi.fn(),
  deleteSubscription: vi.fn(() => Promise.resolve()),
}));

describe('SubscriptionsPage', () => {
  beforeEach(() => {
    vi.mocked(listSubscriptions).mockResolvedValue([airport]);
    vi.mocked(listNodes).mockResolvedValue(nodes);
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
});
