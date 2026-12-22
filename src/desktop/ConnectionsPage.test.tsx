import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import {
  closeAllConnections,
  closeConnection,
  onConnections,
  startConnectionsFeed,
  stopConnectionsFeed,
  type ConnectionView,
} from '../lib/ipc';
import { ConnectionsPage } from './ConnectionsPage';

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

const core: CoreStatusController = {
  status: {
    backend: 'service',
    core: { state: 'running', pid: 1 },
    settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 7890, systemProxy: false },
    tunAvailable: true,
    error: null,
  },
  busy: false,
  actionError: null,
  update: vi.fn(),
  restart: vi.fn(),
};

let push: (list: ConnectionView[]) => void = () => undefined;

beforeEach(() => {
  vi.mocked(onConnections).mockImplementation((handler) => {
    push = handler;
    return Promise.resolve(() => undefined);
  });
});

async function renderWith(list: ConnectionView[]) {
  render(<ConnectionsPage core={core} onAddRule={vi.fn()} onOpenGroup={vi.fn()} />);
  await vi.waitFor(() => {
    expect(startConnectionsFeed).toHaveBeenCalled();
  });
  act(() => {
    push(list);
  });
}

describe('ConnectionsPage', () => {
  it('starts the feed on mount and stops it on unmount', async () => {
    const { unmount } = render(<ConnectionsPage core={core} onAddRule={vi.fn()} onOpenGroup={vi.fn()} />);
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

    expect(screen.getByText('2 条，按速率排')).toBeDefined();
    expect(screen.getByTitle('智能组 → 香港 01')).toBeDefined();

    await user.type(screen.getByRole('searchbox', { name: '搜索连接' }), 'chrome');
    expect(screen.getByText('1 / 2 条，按速率排')).toBeDefined();
    expect(screen.queryByText('a.example.com')).toBeNull();
    expect(screen.getByText('b.test')).toBeDefined();
  });

  it('closes a single connection by id', async () => {
    const user = userEvent.setup();
    await renderWith([conn('abc-1', 'a.example.com'), conn('abc-2', '')]);

    await user.click(screen.getByRole('button', { name: '断开 未知' }));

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

  it('offers to turn the system proxy on when nothing is taken over', async () => {
    const user = userEvent.setup();
    await renderWith([]);
    expect(screen.getByText('没有活动连接')).toBeDefined();
    expect(screen.getByRole('button', { name: '断开全部' }).hasAttribute('disabled')).toBe(true);

    await user.click(screen.getByRole('button', { name: '打开系统代理' }));
    expect(core.update).toHaveBeenCalledWith({ systemProxy: true });
  });

  it('sorts by speed but keeps the order still while a row is focused', async () => {
    const hosts = () => screen.getAllByText(/\.test$/).map((el) => el.textContent);
    await renderWith([
      conn('1', 'slow.test', { downloadSpeed: 10 }),
      conn('2', 'fast.test', { downloadSpeed: 900 }),
    ]);
    expect(hosts()).toEqual(['fast.test', 'slow.test']);

    const faster = [
      conn('1', 'slow.test', { downloadSpeed: 5000 }),
      conn('2', 'fast.test', { downloadSpeed: 900 }),
    ];
    act(() => {
      screen.getByRole('button', { name: '断开 slow.test' }).focus();
      push(faster);
    });
    expect(hosts()).toEqual(['fast.test', 'slow.test']);

    act(() => {
      screen.getByRole('button', { name: '断开 slow.test' }).blur();
    });
    expect(hosts()).toEqual(['slow.test', 'fast.test']);
  });

  it('only renders the rows in view', async () => {
    await renderWith(Array.from({ length: 500 }, (_, i) => conn(String(i), `h${String(i)}.test`)));
    expect(screen.getByText('500 条，按速率排')).toBeDefined();
    expect(screen.getAllByText(/\.test$/).length).toBeLessThan(60);
  });

  it('starts a rule for a connection and opens its group', async () => {
    const user = userEvent.setup();
    const onAddRule = vi.fn();
    const onOpenGroup = vi.fn();
    render(<ConnectionsPage core={core} onAddRule={onAddRule} onOpenGroup={onOpenGroup} />);
    await vi.waitFor(() => {
      expect(startConnectionsFeed).toHaveBeenCalled();
    });
    act(() => {
      push([
        conn('2', 'b.test', { chains: ['香港 01', '智能组'] }),
        conn('3', 'c.test', { chains: ['DIRECT'] }),
      ]);
    });

    await user.click(screen.getByRole('button', { name: '为 b.test 加规则' }));
    expect(onAddRule).toHaveBeenCalledWith({ host: 'b.test', group: '智能组' });
    await user.click(screen.getByRole('button', { name: '为 c.test 加规则' }));
    expect(onAddRule).toHaveBeenLastCalledWith({ host: 'c.test', group: null });

    await user.click(screen.getByRole('button', { name: '智能组' }));
    expect(onOpenGroup).toHaveBeenCalledWith('智能组');
  });
});
