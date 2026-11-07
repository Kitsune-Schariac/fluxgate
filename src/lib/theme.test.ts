import { afterEach, describe, expect, it, vi } from 'vitest';

import { parsePreference, readPreference, resolveTheme, writePreference } from './theme';

describe('theme', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to system for missing or unknown stored values', () => {
    expect(parsePreference(null)).toBe('system');
    expect(parsePreference('purple')).toBe('system');
    expect(parsePreference('dark')).toBe('dark');
  });

  it('resolves system preference from the OS and keeps explicit choices', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('round-trips the preference through storage', () => {
    writePreference('dark');
    expect(readPreference()).toBe('dark');
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });

    expect(() => {
      writePreference('light');
    }).not.toThrow();
    expect(readPreference()).toBe('system');
  });
});
