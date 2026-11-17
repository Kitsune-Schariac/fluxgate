import { describe, expect, it } from 'vitest';

import { compareByLatency, latencyText, latencyTier } from './latency';

describe('latency', () => {
  it('tiers delays and treats failures as bad', () => {
    expect(latencyTier(undefined)).toBe('unknown');
    expect(latencyTier(null)).toBe('bad');
    expect(latencyTier(60)).toBe('ok');
    expect(latencyTier(120)).toBe('warn');
    expect(latencyTier(249)).toBe('warn');
    expect(latencyTier(250)).toBe('bad');
  });

  it('formats delays', () => {
    expect(latencyText(undefined)).toBe('—');
    expect(latencyText(null)).toBe('超时');
    expect(latencyText(62)).toBe('62 ms');
  });

  it('sorts fastest first, then timeouts, then untested', () => {
    const delays = { a: 200, b: 50, c: null, e: 50 };
    const names = ['d', 'c', 'a', 'e', 'b'];
    expect(names.sort((x, y) => compareByLatency(delays, x, y))).toEqual(['b', 'e', 'a', 'c', 'd']);
  });
});
