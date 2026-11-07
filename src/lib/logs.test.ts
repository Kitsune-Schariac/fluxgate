import { describe, expect, it } from 'vitest';

import { appendCapped, atLeast, formatTime } from './logs';

describe('logs', () => {
  it('keeps only the newest entries', () => {
    expect(appendCapped([1, 2, 3], [4, 5], 4)).toEqual([2, 3, 4, 5]);
    expect(appendCapped([], [1, 2], 5)).toEqual([1, 2]);
    expect(appendCapped([1], [2, 3, 4, 5, 6], 2)).toEqual([5, 6]);
    expect(appendCapped([1, 2], [3], 0)).toEqual([]);
  });

  it('does not mutate the input', () => {
    const list = [1, 2];
    const items = [3];
    appendCapped(list, items, 10);
    expect(list).toEqual([1, 2]);
    expect(items).toEqual([3]);
  });

  it('filters by minimum level and shows unknown levels', () => {
    const entry = (level: string) => ({ level, message: '', time: 0 });
    expect(atLeast(entry('error'), 'warning')).toBe(true);
    expect(atLeast(entry('info'), 'warning')).toBe(false);
    expect(atLeast(entry('debug'), 'debug')).toBe(true);
    expect(atLeast(entry('fatal'), 'error')).toBe(true);
  });

  it('formats local time as HH:MM:SS', () => {
    const t = new Date(2026, 10, 8, 9, 5, 3).getTime();
    expect(formatTime(t)).toBe('09:05:03');
  });
});
