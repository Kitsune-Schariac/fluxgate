import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeAllConnections,
  closeConnection,
  onConnections,
  startConnectionsFeed,
  stopConnectionsFeed,
  type ConnectionView,
} from '../lib/ipc';
import { ConnectionsPage } from './ConnectionsPage';

// 这里的页面只给手机用，桌面的在 src/desktop
vi.mock('../lib/platform', () => ({ IS_ANDROID: true }));

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  onConnections: vi.fn(),
  startConnectionsFeed: vi.fn(() => Promise.resolve()),
  stopConnectionsFeed: vi.fn(() => Promise.resolve()),
  closeConnection: vi.fn(() => Promise.resolve()),
  closeAllConnections: vi.fn(() => Promise.resolve()),
}));

const conn = (id: string, host: string, extra: Partial<ConnectionView> = {}): ConnectionView => ({
  id,
  host,
  process: 'curl.exe',
  rule: 'Match',
  chains: ['DIRECT'],
  network: 'tcp',
  upload: 1024,
  download: 2048,
  uploadSpeed: 0,
  downloadSpeed: 512,
  start: new Date(Date.now() - 65_000).toISOString(),
  ...extra,
});

let push: (list: ConnectionView[]) => void = () => undefined;

beforeEach(() => {
  vi.mocked(onConnections).mockImplementation((handler) => {
    push = handler;
    return Promise.resolve(() => undefined);
  });
});

async function renderWith(list: ConnectionView[]) {
  render(<ConnectionsPage />);
  await vi.waitFor(() => {
    expect(startConnectionsFeed).toHaveBeenCalled();
  });
  act(() => {
    push(list);
  });
}

describe('ConnectionsPage', () => {
  it('starts the feed on mount and stops it on unmount', async () => {
    const { unmount } = render(<ConnectionsPage />);
    await vi.waitFor(() => {
      expect(startConnectionsFeed).toHaveBeenCalled();
    });
    unmount();
    expect(stopConnectionsFeed).toHaveBeenCalled();
  });

  it('lists connections and filters them by search', async () => {
    const user = userEvent.setup();
    await renderWith([
      conn('1', 'a.example.com'),
      conn('2', 'b.test', { process: 'Chrome.exe', chains: ['香港 01', '智能组'] }),
    ]);

    expect(screen.getByText('活动连接（2）')).toBeDefined();
    expect(screen.getByRole('button', { name: /b\.test.*智能组 → 香港 01/ })).toBeDefined();

    await user.type(screen.getByRole('searchbox', { name: '搜索连接' }), 'chrome');
    expect(screen.getByText('活动连接（1 / 2）')).toBeDefined();
    expect(screen.queryByText('a.example.com')).toBeNull();
    expect(screen.getByText('b.test')).toBeDefined();
  });

  it('closes a single connection by id', async () => {
    const user = userEvent.setup();
    await renderWith([conn('abc-1', 'a.example.com'), conn('abc-2', '')]);

    await user.click(screen.getByRole('button', { name: /^未知/ }));
    const sheet = screen.getByRole('dialog', { name: '未知' });
    await user.click(within(sheet).getByRole('button', { name: '断开' }));

    expect(closeConnection).toHaveBeenCalledWith('abc-2');
  });

  it('asks for confirmation before closing everything', async () => {
    const user = userEvent.setup();
    await renderWith([conn('1', 'a.example.com')]);

    await user.click(screen.getByRole('button', { name: '断开全部' }));
    const dialog = screen.getByRole('dialog', { name: '断开全部连接' });
    expect(closeAllConnections).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '断开全部' }));
    expect(closeAllConnections).toHaveBeenCalledOnce();
  });

  it('shows an empty state when there are no connections', async () => {
    await renderWith([]);
    expect(screen.getByText('当前没有活动连接')).toBeDefined();
    expect(screen.getByRole('button', { name: '断开全部' }).hasAttribute('disabled')).toBe(true);
  });

  it('starts a rule for a connection and opens its group', async () => {
    const user = userEvent.setup();
    const onAddRule = vi.fn();
    const onOpenGroup = vi.fn();
    render(<ConnectionsPage onAddRule={onAddRule} onOpenGroup={onOpenGroup} />);
    await vi.waitFor(() => {
      expect(startConnectionsFeed).toHaveBeenCalled();
    });
    act(() => {
      push([
        conn('2', 'b.test', { chains: ['香港 01', '智能组'] }),
        conn('3', 'c.test', { chains: ['DIRECT'] }),
      ]);
    });

    await user.click(screen.getByRole('button', { name: /^b\.test/ }));
    await user.click(screen.getByRole('button', { name: '为它加规则' }));
    expect(onAddRule).toHaveBeenCalledWith({ host: 'b.test', group: '智能组' });
    await user.click(screen.getByRole('button', { name: /^c\.test/ }));
    await user.click(screen.getByRole('button', { name: '为它加规则' }));
    expect(onAddRule).toHaveBeenLastCalledWith({ host: 'c.test', group: null });

    await user.click(screen.getByRole('button', { name: /^b\.test/ }));
    await user.click(screen.getByRole('button', { name: '打开所在组' }));
    expect(onOpenGroup).toHaveBeenCalledWith('智能组');
  });
});
