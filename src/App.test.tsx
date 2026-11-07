import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { App } from './App';

vi.mock('./lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/ipc')>()),
  getAppInfo: vi.fn(() =>
    Promise.resolve({
      version: '0.1.0',
      dataDir: 'C:\\Users\\u\\AppData\\Roaming\\FluxGate',
      dbPath: 'C:\\Users\\u\\AppData\\Roaming\\FluxGate\\fluxgate.db',
      schemaVersion: 1,
    }),
  ),
}));

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(() => Promise.resolve(false)),
  enable: vi.fn(() => Promise.resolve()),
  disable: vi.fn(() => Promise.resolve()),
}));

describe('App shell', () => {
  it('starts on the overview page and shows info from the backend', async () => {
    render(<App />);

    expect(screen.getByRole('heading', { level: 1, name: '概览' })).toBeDefined();
    expect(await screen.findByText('v0.1.0')).toBeDefined();
    expect(screen.getByText('v1')).toBeDefined();
  });

  it('navigates between pages from the sidebar', async () => {
    const user = userEvent.setup();
    render(<App />);
    const nav = screen.getByRole('navigation', { name: '主导航' });

    for (const label of ['订阅', '编排', '规则', '连接', '统计', '日志', '设置']) {
      const button = within(nav).getByRole('button', { name: label });
      await user.click(button);
      expect(screen.getByRole('heading', { level: 1, name: label })).toBeDefined();
      expect(button.getAttribute('aria-current')).toBe('page');
    }
  });

  it('switches theme from settings and persists the choice', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(document.documentElement.dataset.theme).toBe('light');

    const nav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(nav).getByRole('button', { name: '设置' }));
    await user.click(screen.getByRole('radio', { name: '深色' }));

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem('fluxgate.theme')).toBe('dark');
  });
});
