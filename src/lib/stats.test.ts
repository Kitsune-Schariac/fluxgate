import { describe, expect, it } from 'vitest';

import type { ConnectionView } from './ipc';
import {
  axisStep,
  barStarts,
  bucketStarts,
  bucketize,
  chainText,
  filterConnections,
  formatAxisTime,
  formatDuration,
  formatPointTime,
  formatSpeed,
  granularityOf,
  keyText,
  rangeOf,
} from './stats';

// 用本地时间构造，测试与运行机器的时区无关
const local = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min);
const secs = (date: Date) => Math.floor(date.getTime() / 1000);

describe('rangeOf', () => {
  it('starts at local midnight and ends at the next midnight', () => {
    const now = local(2026, 11, 9, 15, 30);
    expect(rangeOf('today', now)).toEqual({
      from: secs(local(2026, 11, 9)),
      to: secs(local(2026, 11, 10)),
    });
    expect(rangeOf('7d', now).from).toBe(secs(local(2026, 11, 3)));
    expect(rangeOf('90d', now).from).toBe(secs(local(2026, 8, 12)));
  });

  it('crosses month and year boundaries', () => {
    expect(rangeOf('30d', local(2026, 1, 5, 8)).from).toBe(secs(local(2025, 12, 7)));
  });

  it('picks minute data only for today', () => {
    expect(granularityOf('today')).toBe('minute');
    expect(granularityOf('7d')).toBe('hour');
  });
});

describe('bucketStarts', () => {
  it('uses 5-minute buckets for today up to the current bucket', () => {
    const now = local(2026, 11, 9, 0, 12);
    const starts = bucketStarts('today', rangeOf('today', now), now);
    expect(starts).toEqual([0, 5, 10].map((m) => secs(local(2026, 11, 9, 0, m))));
  });

  it('uses hourly buckets for 7 days', () => {
    const now = local(2026, 11, 9, 2, 30);
    const starts = bucketStarts('7d', rangeOf('7d', now), now);
    expect(starts).toHaveLength(6 * 24 + 3);
    expect(starts[0]).toBe(secs(local(2026, 11, 3)));
  });

  it('uses one bucket per local day for 30 days', () => {
    const now = local(2026, 11, 9, 10);
    const starts = bucketStarts('30d', rangeOf('30d', now), now);
    expect(starts).toHaveLength(30);
    expect(starts.at(-1)).toBe(secs(local(2026, 11, 9)));
  });
});

describe('bucketize', () => {
  it('sums points into their bucket and fills empty buckets with zero', () => {
    const starts = [100, 200, 300];
    const series = bucketize(
      [
        { at: 50, upload: 9, download: 9 },
        { at: 100, upload: 1, download: 10 },
        { at: 160, upload: 2, download: 20 },
        { at: 350, upload: 3, download: 30 },
      ],
      starts,
    );
    expect(series).toEqual({ xs: [100, 200, 300], up: [3, 0, 3], down: [30, 0, 30] });
  });

  it('handles no buckets', () => {
    expect(bucketize([{ at: 1, upload: 1, download: 1 }], [])).toEqual({
      xs: [],
      up: [],
      down: [],
    });
  });
});

describe('formatting', () => {
  it('formats speed and duration', () => {
    expect(formatSpeed(1536)).toBe('1.5 KB/s');
    const start = '2026-11-09T10:00:00+08:00';
    const base = Date.parse(start);
    expect(formatDuration(start, base + 12_000)).toBe('12 秒');
    expect(formatDuration(start, base + 185_000)).toBe('3 分 5 秒');
    expect(formatDuration(start, base + (2 * 3600 + 180) * 1000)).toBe('2 小时 3 分');
    expect(formatDuration(start, base + 26 * 3600 * 1000)).toBe('1 天 2 小时');
    expect(formatDuration('not a date', base)).toBe('—');
    expect(formatDuration(start, base - 5000)).toBe('0 秒');
  });

  it('formats chart times in local 24-hour form', () => {
    const t = secs(local(2026, 11, 9, 18, 4)) + 5;
    expect(formatAxisTime(t, 86_400)).toBe('11/9');
    expect(formatAxisTime(t, 3600)).toBe('18:04');
    expect(formatAxisTime(t, 5)).toBe('18:04:05');
    expect(formatPointTime(t)).toBe('11/9 18:04');
  });

  it('shows empty keys as unknown and chains outer-first', () => {
    expect(keyText('')).toBe('未知');
    expect(keyText('a.com')).toBe('a.com');
    expect(chainText(['节点A', '智能组'])).toBe('智能组 → 节点A');
  });
});

describe('filterConnections', () => {
  const conn = (id: string, host: string, start: string, extra: Partial<ConnectionView> = {}) => ({
    id,
    host,
    process: 'curl.exe',
    rule: 'Match',
    chains: ['DIRECT'],
    network: 'tcp',
    upload: 0,
    download: 0,
    uploadSpeed: 0,
    downloadSpeed: 0,
    start,
    ...extra,
  });
  const list = [
    conn('1', 'a.example.com', '2026-11-09T10:00:00+08:00'),
    conn('2', 'b.test', '2026-11-09T10:05:00+08:00', { chains: ['香港 01', '智能组'] }),
    conn('3', '', '2026-11-09T09:00:00+08:00', { process: 'Chrome.exe' }),
  ];

  it('returns everything newest first for an empty query', () => {
    expect(filterConnections(list, '  ').map((c) => c.id)).toEqual(['2', '1', '3']);
  });

  it('matches host, process and chains case-insensitively', () => {
    expect(filterConnections(list, 'EXAMPLE').map((c) => c.id)).toEqual(['1']);
    expect(filterConnections(list, 'chrome').map((c) => c.id)).toEqual(['3']);
    expect(filterConnections(list, '香港').map((c) => c.id)).toEqual(['2']);
    expect(filterConnections(list, 'nothing')).toEqual([]);
  });
});

describe('barStarts', () => {
  const now = local(2026, 11, 9, 15, 30);

  it('always gives a full day of hours and whole days or weeks for longer ranges', () => {
    expect(barStarts('today', rangeOf('today', now))).toHaveLength(24);
    expect(barStarts('7d', rangeOf('7d', now))).toHaveLength(7);
    expect(barStarts('30d', rangeOf('30d', now))).toHaveLength(30);
    expect(barStarts('90d', rangeOf('90d', now))).toHaveLength(13);
  });

  it('starts every daily bar at local midnight', () => {
    const starts = barStarts('7d', rangeOf('7d', now));
    expect(starts[0]).toBe(secs(local(2026, 11, 3)));
    expect(starts.at(-1)).toBe(secs(local(2026, 11, 9)));
  });
});

describe('axisStep', () => {
  it('keeps the axis within four steps of round binary sizes', () => {
    const GB = 1024 ** 3;
    expect(axisStep(0)).toBe(1);
    expect(axisStep(3.7 * GB)).toBe(GB);
    expect(axisStep(9 * GB)).toBe(5 * GB);
    // 500 不够分成四格时进到下一个单位，而不是写 1000
    expect(axisStep(2001 * GB)).toBe(1024 * GB);
  });
});
