import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startConnectionsFeed, stopConnectionsFeed } from '../lib/ipc';
import { useConnections } from './useConnections';

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  onConnections: vi.fn(() => Promise.resolve(() => undefined)),
  startConnectionsFeed: vi.fn(() => Promise.resolve()),
  stopConnectionsFeed: vi.fn(() => Promise.resolve()),
}));

let hidden = false;
const setHidden = (next: boolean) => {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('useConnections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops the feed while the page is hidden and resumes when it is back', async () => {
    const { unmount } = renderHook(() => useConnections());
    await act(async () => {
      await Promise.resolve();
    });
    expect(startConnectionsFeed).toHaveBeenCalledTimes(1);

    setHidden(true);
    expect(stopConnectionsFeed).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(startConnectionsFeed).toHaveBeenCalledTimes(2);

    unmount();
    expect(stopConnectionsFeed).toHaveBeenCalledTimes(2);
    setHidden(true);
    setHidden(false);
    expect(startConnectionsFeed).toHaveBeenCalledTimes(2);
  });
});
