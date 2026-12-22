import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getTrafficTop, getTrafficTrend, listSubscriptions, type Subscription } from '../lib/ipc';
import { StatsPage } from './StatsPage';

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getTrafficTrend: vi.fn(),
  getTrafficTop: vi.fn(),
  listSubscriptions: vi.fn(),
  listNodes: vi.fn(() => Promise.resolve([])),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
}));

const MB = 1024 * 1024;

const airport: Subscription = {
  id: 1,
  name: '机场A',
  kind: 'remote',
  url: 'https://sub.example.com',
  userAgent: 'clash.meta',
  viaProxy: false,
  intervalMin: 1440,
  enabled: true,
  updatedAt: null,
  attemptedAt: null,
  lastError: null,
  upload: 10 * 1024 ** 3,
  download: 30 * 1024 ** 3,
  total: 100 * 1024 ** 3,
  expireAt: null,
  skipped: 0,
  filtered: 0,
  nodeCount: 0,
  hasConfig: false,
  updating: false,
};

beforeEach(() => {
  vi.mocked(getTrafficTrend).mockResolvedValue([
    { at: Math.floor(Date.now() / 1000) - 60, upload: MB, download: 9 * MB },
  ]);
  vi.mocked(getTrafficTop).mockResolvedValue({
    items: [
      { key: 'mirrors.aliyun.com', upload: 0, download: 6 * MB },
      { key: '', upload: 0, download: MB },
    ],
    total: { upload: MB, download: 9 * MB },
    unattributed: { upload: MB, download: 2 * MB },
  });
  vi.mocked(listSubscriptions).mockResolvedValue([airport]);
});

describe('StatsPage', () => {
  it('shows totals, ranking with the unattributed row and subscription usage', async () => {
    render(<StatsPage />);

    expect(await screen.findByText('mirrors.aliyun.com')).toBeDefined();
    expect(screen.getByText('未归属（短连接）')).toBeDefined();
    expect(screen.getByText('未知')).toBeDefined();
    // 趋势合计：下载 9 MB、上传 1 MB、合计 10 MB
    expect(screen.getByRole('group', { name: '流量趋势，下载 9 MB，上传 1 MB' })).toBeDefined();
    expect(await screen.findByText('剩 60 GB / 100 GB')).toBeDefined();
    expect(screen.getByRole('meter', { name: '机场A 已用流量' }).getAttribute('aria-valuenow')).toBe('40');
  });

  it('draws one bar per hour today and one per day for 30 days', async () => {
    const user = userEvent.setup();
    render(<StatsPage />);
    await user.click(await screen.findByRole('radio', { name: '今天' }));
    await vi.waitFor(() => {
      expect(screen.getAllByRole('img')).toHaveLength(24);
    });

    await user.click(screen.getByRole('radio', { name: '30 天' }));
    await vi.waitFor(() => {
      expect(screen.getAllByRole('img')).toHaveLength(30);
    });
    const [from, to, granularity] = vi.mocked(getTrafficTrend).mock.lastCall ?? [];
    expect(granularity).toBe('hour');
    // 30 个本地日（夏令时那天可能差 1 小时）
    expect(Math.round(((to ?? 0) - (from ?? 0)) / 86_400)).toBe(30);
  });

  it('is a single tab stop and moves between bars with arrow keys', async () => {
    const user = userEvent.setup();
    render(<StatsPage />);
    const bars = await screen.findAllByRole('img');
    expect(bars.filter((b) => b.tabIndex === 0)).toHaveLength(1);

    bars[0]?.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(bars[1]);
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(bars[0]);
  });

  it('switches the ranking dimension', async () => {
    const user = userEvent.setup();
    render(<StatsPage />);
    await screen.findByText('mirrors.aliyun.com');

    await user.click(screen.getByRole('radio', { name: '进程' }));

    expect(vi.mocked(getTrafficTop).mock.lastCall?.[2]).toBe('process');
    expect(await screen.findByText(/打开「识别进程」/)).toBeDefined();
  });

  it('says so when there is no traffic yet', async () => {
    vi.mocked(getTrafficTop).mockResolvedValue({
      items: [],
      total: { upload: 0, download: 0 },
      unattributed: { upload: 0, download: 0 },
    });
    render(<StatsPage />);
    expect(await screen.findByText('这段时间还没有流量')).toBeDefined();
  });
});
