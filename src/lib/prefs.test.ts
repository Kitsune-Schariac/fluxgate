import { afterEach, describe, expect, it, vi } from 'vitest';

import { readLastPage, readMainGroup, writeLastPage, writeMainGroup } from './prefs';

describe('prefs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('remembers the last page and ignores unknown values', () => {
    expect(readLastPage()).toBe('home');
    writeLastPage('rules');
    expect(readLastPage()).toBe('rules');
    localStorage.setItem('fluxgate.lastPage', 'overview');
    expect(readLastPage()).toBe('home');
  });

  it('pins and unpins the main group', () => {
    expect(readMainGroup()).toBeNull();
    writeMainGroup('流媒体');
    expect(readMainGroup()).toBe('流媒体');
    writeMainGroup(null);
    expect(readMainGroup()).toBeNull();
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    expect(() => {
      writeLastPage('stats');
    }).not.toThrow();
    expect(readLastPage()).toBe('home');
  });
});
