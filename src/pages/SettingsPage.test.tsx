import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ThemeController } from '../hooks/useTheme';
import { getCoreStatus, updateCoreSettings, type CoreStatus } from '../lib/ipc';
import { SettingsPage } from './SettingsPage';

const status: CoreStatus = {
  backend: 'user',
  core: { state: 'running', pid: 4242 },
  settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 17890, systemProxy: false },
  tunAvailable: false,
  error: null,
};

const theme: ThemeController = { preference: 'system', resolved: 'light', setPreference: vi.fn() };

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getCoreStatus: vi.fn(),
  onCoreStatus: vi.fn(() => Promise.resolve(() => undefined)),
  updateCoreSettings: vi.fn(),
  getOrchestration: vi.fn(() =>
    Promise.resolve({
      groups: [],
      providers: [],
      rules: [],
      settings: {
        routingMode: 'custom',
        managedSubscriptionId: null,
        finalTarget: 'DIRECT',
        ipv6: false,
        dnsMode: 'fake-ip',
        overrideYaml: '',
        probeUrl: 'https://www.gstatic.com/generate_204',
        findProcess: true,
      },
    }),
  ),
  listNodes: vi.fn(() => Promise.resolve([])),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(() =>
    Promise.resolve({ state: 'ok', issues: [], warnings: [], appliedAt: null, pending: false }),
  ),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
}));

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(() => Promise.resolve(false)),
  enable: vi.fn(() => Promise.resolve()),
  disable: vi.fn(() => Promise.resolve()),
}));

/** 端口输入框和它所在表单里的「保存」按钮（页面上还有别的保存按钮） */
async function portForm() {
  const input = await screen.findByRole('spinbutton', { name: '混合端口' });
  const form = input.closest('form');
  if (form === null) throw new Error('port input is not inside a form');
  return { input, save: within(form).getByRole('button', { name: '保存' }) };
}

describe('SettingsPage mixed port', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(updateCoreSettings).mockReset();
  });

  it('saves a new port and shows what the backend applied', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCoreSettings).mockResolvedValue({
      ...status,
      settings: { ...status.settings, mixedPort: 17891 },
    });
    render(<SettingsPage summary="s" theme={theme} focus={null} onLocate={vi.fn()} />);

    const { input, save } = await portForm();
    expect(input).toHaveProperty('value', '17890');
    // 没改动时不能保存
    expect(save).toHaveProperty('disabled', true);

    await user.clear(input);
    await user.type(input, '17891');
    await user.click(save);

    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ mixedPort: 17891 });
    const after = await portForm();
    expect(after.input).toHaveProperty('value', '17891');
    expect(after.save).toHaveProperty('disabled', true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows why a port was rejected', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCoreSettings).mockRejectedValue('端口 17892 已被其他程序占用，请换一个');
    render(<SettingsPage summary="s" theme={theme} focus={null} onLocate={vi.fn()} />);

    const { input, save } = await portForm();
    await user.clear(input);
    await user.type(input, '17892');
    await user.click(save);

    expect((await screen.findByRole('alert')).textContent).toContain('端口 17892 已被其他程序占用');
    // 草稿留着方便改，按钮可以再点
    expect(input).toHaveProperty('value', '17892');
    expect(save).toHaveProperty('disabled', false);
  });

  it('does not submit a port outside the allowed range', async () => {
    const user = userEvent.setup();
    render(<SettingsPage summary="s" theme={theme} focus={null} onLocate={vi.fn()} />);

    const { input, save } = await portForm();
    await user.clear(input);
    await user.type(input, '80');
    await user.click(save);

    expect(vi.mocked(updateCoreSettings)).not.toHaveBeenCalled();
  });
});
