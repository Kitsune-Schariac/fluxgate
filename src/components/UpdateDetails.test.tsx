import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useUpdate } from '../hooks/useUpdate';
import {
  downloadUpdate,
  getUpdateStatus,
  installUpdate,
  onUpdateStatus,
  openReleasePage,
  type Release,
  type UpdateState,
  type UpdateStatus,
} from '../lib/ipc';
import { UpdateDetails } from './UpdateDetails';

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getUpdateStatus: vi.fn(),
  onUpdateStatus: vi.fn(),
  downloadUpdate: vi.fn(),
  installUpdate: vi.fn(),
  openReleasePage: vi.fn(),
}));

const release: Release = {
  version: '0.3.0',
  publishedAt: '2026-12-30T03:00:00Z',
  notes: '第一行\n第二行',
  asset: { url: '', size: 200 * 1024 * 1024, sha256: '' },
};
const status = (state: UpdateState): UpdateStatus => ({
  currentVersion: '0.2.0',
  autoCheck: true,
  lastCheckedAt: null,
  state,
});

let push: (next: UpdateStatus) => void;

function Harness() {
  return <UpdateDetails update={useUpdate()} />;
}

async function show(state: UpdateState) {
  vi.mocked(getUpdateStatus).mockResolvedValue(status(state));
  render(<Harness />);
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(onUpdateStatus).mockImplementation((handler) => {
    push = handler;
    return Promise.resolve(() => undefined);
  });
  vi.mocked(installUpdate).mockResolvedValue(undefined);
  vi.mocked(openReleasePage).mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('UpdateDetails', () => {
  it('没有新版本时什么都不显示', async () => {
    await show({ phase: 'upToDate' });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('点「立即更新」下载完接着安装', async () => {
    await show({ phase: 'available', release });
    vi.mocked(downloadUpdate).mockResolvedValue(status({ phase: 'ready', release }));
    await userEvent.click(screen.getByRole('button', { name: /立即更新/ }));
    expect(installUpdate).toHaveBeenCalledTimes(1);
  });

  it('下载完时窗口不在前台就停在「安装」，不弹系统确认', async () => {
    await show({ phase: 'available', release });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.mocked(downloadUpdate).mockImplementation(() => {
      const next = status({ phase: 'ready', release });
      push(next);
      return Promise.resolve(next);
    });
    await userEvent.click(screen.getByRole('button', { name: /立即更新/ }));
    expect(installUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '安装' }).hasAttribute('disabled')).toBe(false);
  });

  it('下载失败或被取消时不会去安装', async () => {
    await show({ phase: 'available', release });
    vi.mocked(downloadUpdate).mockResolvedValue(status({ phase: 'available', release }));
    await userEvent.click(screen.getByRole('button', { name: /立即更新/ }));
    expect(installUpdate).not.toHaveBeenCalled();
  });

  it('下载中显示进度，主按钮停用', async () => {
    await show({ phase: 'downloading', release, received: 50 * 1024 * 1024 });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');
    expect(screen.queryByText('50 MB / 200 MB')).not.toBeNull();
    expect(screen.getByRole('button', { name: '正在下载…' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '取消' }).hasAttribute('disabled')).toBe(false);
  });

  it('安装被拒绝时写明原因，并能打开下载页', async () => {
    await show({ phase: 'ready', release });
    vi.mocked(installUpdate).mockRejectedValue('需要先允许 FluxGate 安装未知应用');
    await userEvent.click(screen.getByRole('button', { name: '安装' }));
    expect((await screen.findByRole('alert')).textContent).toBe('需要先允许 FluxGate 安装未知应用');
    await userEvent.click(screen.getByRole('button', { name: '打开下载页' }));
    expect(openReleasePage).toHaveBeenCalledTimes(1);
  });

  it('检查失败时给出原因和下载页', async () => {
    await show({ phase: 'failed', message: '请求超时', release: null });
    expect(screen.getByRole('alert').textContent).toBe('检查更新失败：请求超时');
    expect(screen.getByRole('button', { name: '打开下载页' }).hasAttribute('disabled')).toBe(false);
  });
});
