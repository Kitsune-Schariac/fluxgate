import { describe, expect, it } from 'vitest';

import { summarizeApps } from './apps';
import type { ConnectionView } from './ipc';

const conn = (extra: Partial<ConnectionView>): ConnectionView => ({
  id: 'c1',
  host: 'a.test',
  process: 'chrome.exe',
  rule: 'Match',
  chains: ['东京 01', '自动选择', '节点选择'],
  network: 'tcp',
  upload: 0,
  download: 100,
  uploadSpeed: 0,
  downloadSpeed: 0,
  start: '2026-12-23T00:00:00Z',
  ...extra,
});

describe('summarizeApps', () => {
  it('merges connections by app and shows the outer group and the final exit', () => {
    expect(summarizeApps([[conn({ uploadSpeed: 10, downloadSpeed: 20 }), conn({ id: 'c2', downloadSpeed: 30 })]])).toEqual([
      { name: 'chrome', rate: 60, group: '节点选择', exit: '东京 01', kind: 'proxy', more: 0 },
    ]);
  });

  it('averages the rate over the last pushes', () => {
    const history = [300, 0, 600].map((downloadSpeed) => [conn({ downloadSpeed })]);
    expect(summarizeApps(history)[0]?.rate).toBe(300);
  });

  it('orders by accumulated traffic, not by the current rate', () => {
    const apps = summarizeApps([
      [
        conn({ process: 'small.exe', download: 10, downloadSpeed: 9999 }),
        conn({ id: 'c2', process: 'big.exe', download: 5000, downloadSpeed: 1 }),
      ],
    ]);
    expect(apps.map((a) => a.name)).toEqual(['big', 'small']);
  });

  it('shows the busiest path and counts the others', () => {
    const [app] = summarizeApps([
      [
        conn({ download: 10, chains: ['DIRECT'] }),
        conn({ id: 'c2', download: 900, chains: ['新加坡 02', '流媒体'] }),
        conn({ id: 'c3', download: 20, chains: ['新加坡 02', '流媒体'] }),
      ],
    ]);
    expect(app).toMatchObject({ exit: '新加坡 02', group: '流媒体', kind: 'proxy', more: 1 });
  });

  it('tells direct and rejected traffic apart', () => {
    const apps = summarizeApps([
      [
        conn({ process: 'steam.exe', download: 2, chains: ['DIRECT', '游戏平台'] }),
        conn({ id: 'c2', process: 'mail.exe', download: 1, chains: ['REJECT-DROP'] }),
      ],
    ]);
    expect(apps.map((a) => [a.kind, a.group])).toEqual([
      ['direct', null],
      ['reject', null],
    ]);
  });

  it('falls back to hosts when no process is known', () => {
    expect(summarizeApps([[conn({ process: '' }), conn({ id: 'c2', process: '', host: '' })]]).map((a) => a.name).sort()).toEqual(
      ['a.test', '未知目标'].sort(),
    );
    expect(summarizeApps([[conn({}), conn({ id: 'c2', process: '' })]]).map((a) => a.name)).toContain('未知进程');
  });

  it('drops apps that no longer have connections', () => {
    expect(summarizeApps([[conn({})], []])).toEqual([]);
  });
});
