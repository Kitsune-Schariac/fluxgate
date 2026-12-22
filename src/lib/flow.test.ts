import { describe, expect, it } from 'vitest';

import { buildFlow, DIRECT, flowLimits, layoutFlow, OTHER } from './flow';
import type { ConnectionView } from './ipc';

let nextId = 0;
function conn(process: string, chains: string[], speed: number, more: Partial<ConnectionView> = {}): ConnectionView {
  nextId += 1;
  return {
    id: `c${String(nextId)}`,
    host: `${process}.example`,
    process,
    rule: '',
    chains,
    network: 'tcp',
    upload: 0,
    download: speed * 10,
    uploadSpeed: 0,
    downloadSpeed: speed,
    start: '2026-12-22T00:00:00Z',
    ...more,
  };
}
const LIMITS = [7, 7, 7] as const;
const sum = (items: readonly { rate: number }[]) => items.reduce((a, i) => a + i.rate, 0);

describe('buildFlow', () => {
  it('keeps the same total in all three columns and on both sets of roads', () => {
    const list = [
      conn('chrome.exe', ['东京', '节点选择'], 300),
      conn('chrome.exe', ['新加坡', '流媒体'], 100),
      conn('steam.exe', [DIRECT], 500),
      conn('git.exe', ['东京', '节点选择', 'GitHub'], 60),
    ];
    const g = buildFlow([list], { mainExit: '东京', limits: LIMITS });
    for (const part of [g.apps, g.groups, g.exits, g.first, g.second]) expect(sum(part)).toBe(960);
    // 链是从内到外：最外层是组，最里层是出口
    expect(g.groups.map((x) => x.id)).toContain('GitHub');
  });

  it('puts the current exit first and direct last, even without traffic on the current one', () => {
    const g = buildFlow([[conn('a', [DIRECT], 900), conn('b', ['新加坡', '流媒体'], 10)]], {
      mainExit: '东京',
      limits: LIMITS,
    });
    expect(g.exits.map((x) => x.id)).toEqual(['东京', '新加坡', DIRECT]);
    expect(g.exits[0]?.rate).toBe(0);
  });

  it('merges what does not fit but never the current exit or direct', () => {
    const list = Array.from({ length: 12 }, (_, i) => conn(`p${String(i)}`, [`n${String(i)}`, `g${String(i)}`], 100 - i));
    list.push(conn('main', ['东京', '节点选择'], 1), conn('cn', [DIRECT], 1));
    const g = buildFlow([list], { mainExit: '东京', limits: [4, 4, 4] });
    expect(g.apps).toHaveLength(4);
    expect(g.apps.find((x) => x.id === OTHER)?.merged).toBe(11);
    expect(g.exits.map((x) => x.id)).toEqual(['东京', 'n0', OTHER, DIRECT]);
    expect(sum(g.apps)).toBeCloseTo(sum(g.exits));
  });

  it('averages the rate over the recent pushes', () => {
    const at = (speed: number) => [conn('a', ['东京', 'g'], speed)];
    const g = buildFlow([at(0), at(300), at(600)], { mainExit: null, limits: LIMITS });
    expect(g.apps[0]?.rate).toBe(300);
  });

  it('falls back to hosts when no process name is known, and skips rejected and idle ones', () => {
    const list = [
      conn('', ['东京', 'g'], 10, { host: 'a.example' }),
      conn('', ['REJECT', '广告'], 10, { host: 'ads.example' }),
      conn('', ['东京', 'g'], 0, { host: 'idle.example' }),
    ];
    const g = buildFlow([list], { mainExit: null, limits: LIMITS });
    expect(g.apps.map((x) => x.id)).toEqual(['a.example']);
  });

  it('is empty without connections', () => {
    const g = buildFlow([], { mainExit: null, limits: LIMITS });
    expect([g.apps, g.groups, g.exits, g.first, g.second].every((x) => x.length === 0)).toBe(true);
  });
});

describe('layoutFlow', () => {
  const graphOf = (count: number, height: number) => {
    const list = Array.from({ length: count }, (_, i) =>
      conn(`p${String(i)}`, i % 5 === 0 ? [DIRECT] : [`n${String(i % 9)}`, `g${String(i % 11)}`], 10 ** (i % 7)),
    );
    return buildFlow([list], { mainExit: 'n1', limits: flowLimits(height, true) });
  };

  it.each([
    [320, 640],
    [380, 840],
    [620, 1200],
  ])('fits every column into a canvas %i high', (height, width) => {
    const l = layoutFlow(graphOf(300, height), width, height, 'n1');
    for (const col of [l.apps, l.groups, l.exits]) {
      expect(col.length).toBeGreaterThan(0);
      const last = col.at(-1);
      expect((last?.y ?? 0) + (last?.h ?? 0)).toBeLessThanOrEqual(height + 0.5);
      // 上下不重叠
      col.forEach((n, i) => {
        const next = col[i + 1];
        if (next) expect(next.y).toBeGreaterThanOrEqual(n.y + n.h - 0.001);
      });
    }
  });

  it('uses one scale for all roads and keeps tiny ones visible', () => {
    const g = buildFlow([[conn('big', ['东京', 'g'], 1000), conn('half', ['东京', 'g'], 500), conn('tiny', ['东京', 'g'], 1)]], {
      mainExit: '东京',
      limits: LIMITS,
    });
    const l = layoutFlow(g, 840, 380, '东京');
    const width = (from: string) => l.links.find((x) => x.from === from)?.width ?? 0;
    expect(width('big') / width('half')).toBeCloseTo(2);
    expect(width('tiny')).toBe(2);
  });

  it('lays out nothing without crashing', () => {
    const l = layoutFlow(buildFlow([], { mainExit: null, limits: LIMITS }), 840, 380, null);
    expect(l.links).toEqual([]);
  });
});
