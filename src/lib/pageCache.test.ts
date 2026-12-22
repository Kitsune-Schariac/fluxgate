import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ IS_ANDROID: true }));
vi.mock('./platform', () => platform);

import { clearPageCache, readPageCache, writePageCache } from './pageCache';

describe('pageCache', () => {
  beforeEach(() => {
    platform.IS_ANDROID = true;
    clearPageCache();
  });

  it('returns the last value written on the phone', () => {
    expect(readPageCache('routing')).toBeUndefined();
    writePageCache('routing', { status: 'ready' });
    expect(readPageCache('routing')).toEqual({ status: 'ready' });
  });

  it('stays empty on desktop', () => {
    platform.IS_ANDROID = false;
    writePageCache('routing', { status: 'ready' });
    expect(readPageCache('routing')).toBeUndefined();
  });
});
