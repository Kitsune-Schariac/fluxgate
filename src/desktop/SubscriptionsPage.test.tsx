import { act, render, screen, within } from '@testing-library/react';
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
import { ToastProvider } from '../components/Toast';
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
  outboundInterface: null,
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
  chains: [],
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

  it('shows subscription status, usage and last error', async () => {
    render(<SubscriptionsPage />);

    expect(await screen.findByRole('heading', { name: '机场A' })).toBeDefined();
    // 只显示主机名，不铺开带 token 的完整链接
    const card = screen.getByRole('region', { name: '订阅 机场A' });
    expect(card.textContent).toContain('sub.example.com');
    expect(screen.queryByText(/SECRET/)).toBeNull();
    expect(card.textContent).toContain('2 个节点，跳过 3 条，过滤 2 条信息节点，5 分钟前更新');
    expect(card.textContent).toContain('90GB');
    expect(card.textContent).toContain('已用 10 GB / 100 GB');
    expect(screen.getByRole('meter', { name: '已用流量' }).getAttribute('aria-valuenow')).toBe('10');
    expect(screen.getByRole('alert').textContent).toContain('服务器返回 HTTP 403');
  });

  it('adds a remote subscription and keeps the dialog open on failure', async () => {
    const user = userEvent.setup();
    vi.mocked(addRemoteSubscription)
      .mockRejectedValueOnce('订阅里没有可用节点（跳过 4 条，过滤 0 条）')
      .mockResolvedValueOnce(airport);
    render(<SubscriptionsPage />);
    await screen.findByRole('heading', { name: '机场A' });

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
    render(<SubscriptionsPage />);
    await screen.findByRole('heading', { name: '机场A' });

    await user.click(screen.getByRole('button', { name: '删除 机场A' }));
    const dialog = screen.getByRole('dialog', { name: '删除订阅' });
    expect(dialog.textContent).toContain('2 个节点会一起删除');
    expect(deleteSubscription).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(deleteSubscription).toHaveBeenCalledWith(1);
  });

  it('puts the effective main subscription on top and the rest below', async () => {
    vi.mocked(listSubscriptions).mockResolvedValue([airport, second]);
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { kind: 'airport', subscriptionId: 2, subscriptionName: '机场B', providesDns: false },
    });
    render(<SubscriptionsPage />);

    const main = await screen.findByRole('region', { name: '订阅 机场B' });
    expect(within(main).getByText('主订阅')).toBeTruthy();
    expect(within(main).getByText('代理组和规则由它提供', { exact: false })).toBeTruthy();
    expect(within(main).queryByRole('button', { name: '设为主订阅' })).toBeNull();

    const others = screen.getByRole('list', { name: '其他订阅' });
    expect(within(others).getByText('机场A')).toBeTruthy();
    expect(within(others).getByRole('button', { name: '设为主订阅' })).toBeTruthy();
  });

  it('sets another subscription as the main one and can undo it', async () => {
    const user = userEvent.setup();
    vi.mocked(listSubscriptions).mockResolvedValue([airport, second]);
    render(
      <ToastProvider>
        <SubscriptionsPage />
      </ToastProvider>,
    );

    const others = await screen.findByRole('list', { name: '其他订阅' });
    await user.click(await within(others).findByRole('button', { name: '设为主订阅' }));
    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      mainSubscriptionId: 2,
    });

    await user.click(await screen.findByRole('button', { name: '撤销' }));
    expect(vi.mocked(updateCompilerSettings)).toHaveBeenLastCalledWith({
      ...compilerSettings,
      mainSubscriptionId: 1,
    });
  });

  it('does not mention the main subscription when there is only one', async () => {
    render(<SubscriptionsPage />);
    await screen.findByRole('heading', { name: '机场A' });
    expect(screen.queryByText('主订阅')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为主订阅' })).toBeNull();
  });

  describe('pasting a link', () => {
    function paste(target: EventTarget, text: string) {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
      target.dispatchEvent(event);
    }

    it('opens the add dialog with the pasted link filled in', async () => {
      render(<SubscriptionsPage />);
      await screen.findByRole('heading', { name: '机场A' });

      act(() => {
        paste(document.body, '  https://new.example.com/sub?token=abc  ');
      });

      const dialog = await screen.findByRole('dialog', { name: '添加订阅' });
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: '订阅链接' }).value,
      ).toBe('https://new.example.com/sub?token=abc');
    });

    it('ignores text that is not a link and pastes into inputs as usual', async () => {
      const user = userEvent.setup();
      render(<SubscriptionsPage />);
      await screen.findByRole('heading', { name: '机场A' });

      act(() => {
        paste(document.body, 'just some text');
      });
      expect(screen.queryByRole('dialog')).toBeNull();

      await user.click(screen.getByRole('button', { name: '添加订阅' }));
      const input = screen.getByRole('textbox', { name: '订阅链接' });
      act(() => {
        paste(input, 'https://other.example.com/s');
      });
      // 已经有对话框开着：不会再开第二个，也不会把内容塞进去
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    });
  });
});
