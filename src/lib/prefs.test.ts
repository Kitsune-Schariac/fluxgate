import { afterEach, describe, expect, it, vi } from 'vitest';

import { readLastPage, writeLastPage } from './prefs';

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
