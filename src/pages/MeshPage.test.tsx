import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import {
  getMesh,
  onMeshStatus,
  saveMesh,
  type CoreStatus,
  type MeshSettings,
  type MeshStatus,
} from '../lib/ipc';
import { MeshPage } from './MeshPage';

vi.mock('../lib/ipc', async (original) => ({
  ...(await original<typeof import('../lib/ipc')>()),
  getMesh: vi.fn(),
  saveMesh: vi.fn(),
  onMeshStatus: vi.fn(),
}));

const settings: MeshSettings = {
  enabled: true,
  server: 'tcp://a.example:1',
  networkName: 'home',
  networkSecret: 'test-secret',
  virtualIp: '10.144.77.3/24',
  allowAccess: false,
};

const updateCore = vi.fn();
const core = (tun: boolean, systemProxy = false): CoreStatusController => ({
  status: {
    backend: 'service',
    core: { state: 'running', pid: 1 },
    settings: { mode: 'rule', tun, allowLan: false, mixedPort: 7890, systemProxy },
    tunAvailable: true,
    error: null,
  } satisfies CoreStatus,
  busy: false,
  actionError: null,
  update: updateCore,
  restart: vi.fn(),
});

let push: (status: MeshStatus) => void;

async function open(over: Partial<MeshSettings> = {}, status: MeshStatus = { state: 'connected' }, tun = true, systemProxy = false) {
  vi.mocked(getMesh).mockResolvedValue({ settings: { ...settings, ...over }, status });
  render(<MeshPage core={core(tun, systemProxy)} />);
  await screen.findByRole('status');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(onMeshStatus).mockImplementation((handler) => {
    push = handler;
    return Promise.resolve(() => undefined);
  });
  vi.mocked(saveMesh).mockImplementation((next) =>
    Promise.resolve({ settings: next, status: { state: 'connecting' } }),
  );
});

describe('MeshPage', () => {
  it('follows the status the backend reports, including falling back', async () => {
    await open();
    expect(screen.getByRole('status').textContent).toBe('已连接');
    expect(screen.getByText('10.144.77.3')).toBeDefined();
    act(() => {
      push({ state: 'failed', reason: '服务器拒绝连接' });
    });
    expect(screen.getByRole('status').textContent).toBe('连接失败');
    expect(screen.getByRole('alert').textContent).toBe('服务器拒绝连接');
  });

  it('hides the secret until asked', async () => {
    const user = userEvent.setup();
    await open();
    const secret = screen.getByLabelText('网络密钥');
    expect(secret.getAttribute('type')).toBe('password');
    await user.click(screen.getByRole('button', { name: '显示网络密钥' }));
    expect(secret.getAttribute('type')).toBe('text');
  });

  it('saves the filled-in form when turned on, and shows why it could not', async () => {
    const user = userEvent.setup();
    await open({ enabled: false, server: '' }, { state: 'disabled' });
    vi.mocked(saveMesh).mockRejectedValueOnce(new Error('请填写服务器地址'));
    await user.click(screen.getByRole('switch', { name: '组网' }));
    expect((await screen.findByRole('alert')).textContent).toBe('请填写服务器地址');
    expect(screen.getByRole('switch', { name: '组网' }).getAttribute('aria-checked')).toBe('false');

    await user.type(screen.getByLabelText('服务器'), 'tcp://b.example:2');
    await user.click(screen.getByRole('switch', { name: '组网' }));
    expect(saveMesh).toHaveBeenLastCalledWith({ ...settings, server: 'tcp://b.example:2' });
    expect(screen.getByRole('switch', { name: '组网' }).getAttribute('aria-checked')).toBe('true');
  });

  it('fills in an address for a device that has none, and saves it when turned on', async () => {
    const user = userEvent.setup();
    await open({ enabled: false, virtualIp: '' }, { state: 'disabled' });
    const ip = screen.getByLabelText<HTMLInputElement>('本机虚拟 IP（每台设备不能相同）').value;
    expect(ip).toMatch(/^100\.100\.77\.\d+$/);
    const host = Number(ip.split('.')[3]);
    expect(host).toBeGreaterThanOrEqual(10);
    expect(host).toBeLessThanOrEqual(254);
    // 只是预填，不算改过
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true);
    await user.click(screen.getByRole('switch', { name: '组网' }));
    expect(saveMesh).toHaveBeenLastCalledWith({ ...settings, virtualIp: ip });
  });

  it('switches off and changes access without saving a half-edited form', async () => {
    const user = userEvent.setup();
    await open();
    await user.type(screen.getByLabelText('服务器'), 'x');
    await user.click(screen.getByRole('switch', { name: '允许被其他设备访问' }));
    expect(saveMesh).toHaveBeenLastCalledWith({ ...settings, allowAccess: true });
    await user.click(screen.getByRole('switch', { name: '组网' }));
    expect(saveMesh).toHaveBeenLastCalledWith({ ...settings, allowAccess: true, enabled: false });
    expect(screen.getByLabelText<HTMLInputElement>('服务器').value).toBe('tcp://a.example:1x');
  });

  it('explains access through the system proxy for shared addresses', async () => {
    await open({ virtualIp: '100.100.77.12/24' }, { state: 'connected' }, false, true);
    expect(screen.getByText(/跟随系统代理的应用可访问/)).toBeDefined();
  });

  it('suggests enabling the system proxy for shared addresses when both switches are off', async () => {
    await open({ virtualIp: '100.64.1.2/24' }, { state: 'connected' }, false);
    expect(screen.getByText(/开启系统代理后/)).toBeDefined();
  });

  it('offers TUN only while it is off', async () => {
    const user = userEvent.setup();
    await open({}, { state: 'connected' }, false, true);
    expect(screen.getByText(/系统代理会绕过此网段/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: '打开 TUN' }));
    expect(updateCore).toHaveBeenCalledWith({ tun: true });
  });
});
