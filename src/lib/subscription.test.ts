import { describe, expect, it } from 'vitest';

import {
  expireText,
  formatBytes,
  hostOf,
  intervalText,
  regionName,
  relativeTime,
  usageOf,
} from './subscription';

describe('subscription display helpers', () => {
  it('formats bytes with binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(100 * 1024 ** 3)).toBe('100 GB');
    expect(formatBytes(1.25 * 1024 ** 4)).toBe('1.3 TB');
  });

  it('computes usage only when userinfo is present', () => {
    expect(usageOf({ upload: null, download: null, total: null })).toBeNull();
    expect(usageOf({ upload: 10, download: 30, total: 100 })).toEqual({
      used: 40,
      total: 100,
      ratio: 0.4,
    });
    // 总量未知时没有比例；超用时比例封顶 1
    expect(usageOf({ upload: 1, download: null, total: null })?.ratio).toBeNull();
    expect(usageOf({ upload: 0, download: 300, total: 100 })?.ratio).toBe(1);
  });

  it('describes expiry relative to now', () => {
    const now = new Date(2026, 10, 8, 12).getTime() / 1000;
    const in53Days = new Date(2026, 11, 31, 12).getTime() / 1000;
    expect(expireText(in53Days, now)).toBe('2026-12-31 到期（剩 53 天）');
    expect(expireText(now + 3600, now)).toBe('2026-11-08 到期（不足 1 天）');
    expect(expireText(now - 1, now)).toBe('2026-11-08 已过期');
  });

  it('formats relative time', () => {
    expect(relativeTime(1000, 1030)).toBe('刚刚');
    expect(relativeTime(1000, 1000 + 5 * 60)).toBe('5 分钟前');
    expect(relativeTime(1000, 1000 + 3 * 3600)).toBe('3 小时前');
    expect(relativeTime(1000, 1000 + 2 * 86400)).toBe('2 天前');
    // 时钟回拨时不显示负数
    expect(relativeTime(2000, 1000)).toBe('刚刚');
  });

  it('describes update intervals', () => {
    expect(intervalText(0)).toBe('不自动更新');
    expect(intervalText(360)).toBe('每 6 小时');
    expect(intervalText(1440)).toBe('每 1 天');
    expect(intervalText(10080)).toBe('每周');
    expect(intervalText(90)).toBe('每 90 分钟');
  });

  it('names regions and falls back to the code', () => {
    expect(regionName('JP')).toBe('日本');
    expect(regionName('XX')).toBe('XX');
    expect(regionName(null)).toBe('未识别');
  });

  it('shows only the host of a subscription url', () => {
    expect(hostOf('https://sub.example.com:8443/api?token=SECRET')).toBe('sub.example.com:8443');
    expect(hostOf('not a url')).toBe('not a url');
  });
});
