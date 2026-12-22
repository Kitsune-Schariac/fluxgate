import { describe, expect, it } from 'vitest';

import type { Release, UpdateState, UpdateStatus } from './ipc';
import { pendingRelease, updateSummary } from './update';

const release: Release = {
  version: '0.3.0',
  publishedAt: '2026-12-30T03:00:00Z',
  notes: '',
  asset: { url: '', size: 1, sha256: '' },
};
const now = new Date(2026, 11, 22, 20, 0, 0);
const checkedAt = new Date(2026, 11, 22, 9, 5, 0).getTime() / 1000;
const status = (state: UpdateState, lastCheckedAt: number | null = checkedAt): UpdateStatus => ({
  currentVersion: '0.2.0',
  autoCheck: true,
  lastCheckedAt,
  state,
});

describe('pendingRelease', () => {
  it('只有真的查到新版本才算有更新', () => {
    expect(pendingRelease(null)).toBeNull();
    expect(pendingRelease(status({ phase: 'upToDate' }))).toBeNull();
    expect(pendingRelease(status({ phase: 'failed', message: '请求超时', release: null }))).toBeNull();
    expect(pendingRelease(status({ phase: 'failed', message: '请求超时', release }))).toBe(release);
    expect(pendingRelease(status({ phase: 'downloading', release, received: 0 }))).toBe(release);
  });
});

describe('updateSummary', () => {
  it('没检查过、检查过、已是最新、有新版本各有说法', () => {
    expect(updateSummary(status({ phase: 'idle' }, null), now)).toBe('还没有检查过');
    expect(updateSummary(status({ phase: 'idle' }), now)).toBe('上次检查：09:05:00');
    expect(updateSummary(status({ phase: 'upToDate' }), now)).toBe('已是最新版本，上次检查：09:05:00');
    expect(updateSummary(status({ phase: 'available', release }), now)).toBe('有新版本 0.3.0');
  });
});
