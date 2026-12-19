import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { takePendingImport } from '../lib/ipc';
import { pendingErrorText, usePendingImport } from './usePendingImport';

vi.mock('../lib/platform', () => ({ IS_ANDROID: true }));

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  takePendingImport: vi.fn(() => Promise.resolve({ text: null, error: null })),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usePendingImport', () => {
  it('takes the pending config once on mount', async () => {
    vi.mocked(takePendingImport).mockResolvedValueOnce({ text: '{"format":"fluxgate-config"}', error: null });
    const { result } = renderHook(() => usePendingImport());

    await waitFor(() => {
      expect(result.current.pending?.text).toBe('{"format":"fluxgate-config"}');
    });
    expect(vi.mocked(takePendingImport)).toHaveBeenCalledTimes(1);
  });

  it('does not keep a pending result after it was handled', async () => {
    vi.mocked(takePendingImport).mockResolvedValueOnce({ text: '{}', error: null });
    const { result } = renderHook(() => usePendingImport());

    await waitFor(() => {
      expect(result.current.pending).not.toBeNull();
    });
    act(() => {
      result.current.clear();
    });
    expect(result.current.pending).toBeNull();
  });

  it('pulls again when the app comes back to the foreground', async () => {
    vi.mocked(takePendingImport)
      .mockResolvedValueOnce({ text: null, error: null })
      .mockResolvedValueOnce({ text: '{}', error: null });
    const { result } = renderHook(() => usePendingImport());

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(result.current.pending?.text).toBe('{}');
    });
    expect(vi.mocked(takePendingImport)).toHaveBeenCalledTimes(2);
  });

  it('exposes the read error instead of a text', async () => {
    vi.mocked(takePendingImport).mockResolvedValueOnce({
      text: null,
      error: '文件超过 16 MiB，不像是 FluxGate 配置',
    });
    const { result } = renderHook(() => usePendingImport());

    await waitFor(() => {
      expect(pendingErrorText(result.current.pending)).toBe('文件超过 16 MiB，不像是 FluxGate 配置');
    });
    expect(result.current.pending?.text).toBeNull();
  });

  it('ignores an empty reply', async () => {
    const { result } = renderHook(() => usePendingImport());
    await waitFor(() => {
      expect(vi.mocked(takePendingImport)).toHaveBeenCalled();
    });
    expect(result.current.pending).toBeNull();
    expect(pendingErrorText(null)).toBeNull();
  });
});
