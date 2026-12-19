import { describe, expect, it } from 'vitest';

import type { AndroidApp, PerAppConfig } from './ipc';
import {
  PER_APP_ROW_HEIGHT,
  canSave,
  filterApps,
  isDirty,
  saveDisabledReason,
  selectedOf,
  sortApps,
  togglePackage,
  visibleRange,
} from './perApp';

function app(pkg: string, label: string, system = false): AndroidApp {
  return { package: pkg, label, system };
}

const APPS: AndroidApp[] = [
  app('com.tencent.mm', '微信', false),
  app('com.android.chrome', 'Chrome', false),
  app('com.android.settings', '设置', true),
  app('com.example.alpha', 'Alpha', false),
];

function config(patch: Partial<PerAppConfig> = {}): PerAppConfig {
  return { mode: 'allow', allow: [], deny: [], ...patch };
}

describe('togglePackage', () => {
  it('adds a missing package without touching the input', () => {
    const list = ['a'];
    expect(togglePackage(list, 'b')).toEqual(['a', 'b']);
    expect(list).toEqual(['a']);
  });

  it('removes an existing package', () => {
    expect(togglePackage(['a', 'b'], 'a')).toEqual(['b']);
  });
});

describe('selectedOf / canSave', () => {
  it('reads the list of the current mode only', () => {
    expect([...selectedOf(config({ mode: 'allow', allow: ['a'], deny: ['b'] }))]).toEqual(['a']);
    expect([...selectedOf(config({ mode: 'deny', allow: ['a'], deny: ['b'] }))]).toEqual(['b']);
    expect(selectedOf(config({ mode: 'off', allow: ['a'], deny: ['b'] })).size).toBe(0);
  });

  it('blocks saving only an empty allow list', () => {
    expect(canSave(config({ mode: 'allow', allow: [] }))).toBe(false);
    expect(canSave(config({ mode: 'allow', allow: ['a'] }))).toBe(true);
    expect(canSave(config({ mode: 'deny', deny: [] }))).toBe(true);
    expect(canSave(config({ mode: 'off' }))).toBe(true);
    expect(saveDisabledReason(config({ mode: 'allow', allow: [] }))).toBe('至少选一个应用');
    expect(saveDisabledReason(config({ mode: 'allow', allow: ['a'] }))).toBeNull();
  });
});

describe('filterApps', () => {
  it('matches label or package case-insensitively', () => {
    expect(filterApps(APPS, 'chrome', true).map((a) => a.package)).toEqual(['com.android.chrome']);
    expect(filterApps(APPS, 'tencent', true).map((a) => a.package)).toEqual(['com.tencent.mm']);
    expect(filterApps(APPS, ' 微信 ', true).map((a) => a.package)).toEqual(['com.tencent.mm']);
  });

  it('hides system apps unless asked to show them', () => {
    expect(filterApps(APPS, '', false).some((a) => a.system)).toBe(false);
    expect(filterApps(APPS, '', true).some((a) => a.system)).toBe(true);
  });

  it('returns everything for an empty query', () => {
    expect(filterApps(APPS, '', true)).toHaveLength(APPS.length);
  });
});

describe('sortApps', () => {
  it('puts selected apps first, then sorts by label', () => {
    const sorted = sortApps(APPS, new Set(['com.tencent.mm', 'com.android.settings']));
    expect(sorted.slice(0, 2).map((a) => a.package).sort()).toEqual(
      ['com.android.settings', 'com.tencent.mm'].sort(),
    );
    expect(sorted.slice(2).map((a) => a.package)).toEqual(['com.example.alpha', 'com.android.chrome']);
  });

  it('does not mutate the input', () => {
    const input = [...APPS];
    sortApps(input, new Set());
    expect(input).toEqual(APPS);
  });
});

describe('visibleRange', () => {
  it('returns nothing for an empty list or a collapsed container', () => {
    expect(visibleRange(0, 400, 0)).toEqual({ start: 0, end: 0 });
    expect(visibleRange(0, 0, 100)).toEqual({ start: 0, end: 0 });
  });

  it('covers the viewport plus overscan on both sides', () => {
    // 400px 视口 = 7.14 行 → 8 行（多算一行）+ 上下各 8 行
    expect(visibleRange(0, 400, 100)).toEqual({ start: 0, end: 17 });
    // 滚到第 20 行：前面留 8 行，后面 8 + 8 + 1
    expect(visibleRange(20 * PER_APP_ROW_HEIGHT, 400, 100)).toEqual({ start: 12, end: 37 });
  });

  it('clamps to the list bounds', () => {
    expect(visibleRange(95 * PER_APP_ROW_HEIGHT, 400, 100)).toEqual({ start: 87, end: 100 });
    expect(visibleRange(-10, 400, 5)).toEqual({ start: 0, end: 5 });
  });

  it('honours a larger row height', () => {
    expect(visibleRange(0, 100, 50, 50, 0)).toEqual({ start: 0, end: 3 });
  });
});

describe('isDirty', () => {
  it('detects mode and list changes regardless of order', () => {
    const saved = config({ mode: 'deny', allow: ['a'], deny: ['b', 'c'] });
    expect(isDirty(saved, config({ mode: 'deny', allow: ['a'], deny: ['c', 'b'] }))).toBe(false);
    expect(isDirty(saved, config({ mode: 'deny', allow: ['a'], deny: ['b'] }))).toBe(true);
    expect(isDirty(saved, config({ mode: 'allow', allow: ['a'], deny: ['b', 'c'] }))).toBe(true);
    expect(isDirty(saved, config({ mode: 'deny', allow: ['x'], deny: ['b', 'c'] }))).toBe(true);
  });

  it('is false while either side is still loading', () => {
    expect(isDirty(null, config())).toBe(false);
    expect(isDirty(config(), null)).toBe(false);
  });
});
