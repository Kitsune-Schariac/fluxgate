// 「正在用网的程序」：把连接列表按程序合并。首页用，不引用 React，配有单测。

import type { ConnectionView } from './ipc';

export interface AppTraffic {
  /** 进程名（手机上是包名）；没开识别进程时是域名 */
  name: string;
  /** 每秒字节，最近几次推送的平均 */
  rate: number;
  /** 流量最大的那条路：最外层的代理组和最终出口。直连、拒绝时组为 null */
  group: string | null;
  exit: string;
  kind: 'proxy' | 'direct' | 'reject';
  /** 另外还走了几条别的路 */
  more: number;
}

interface AppSum {
  rate: number;
  total: number;
  /** 键是「组 + 出口」 */
  paths: Map<string, { chains: string[]; total: number }>;
}

/**
 * `history` 是最近几次推送，新的在后。速率取平均（一秒一跳的瞬时值看着晃），
 * 先后顺序按累计流量排，所以数字在变，行不会上下乱窜。
 */
export function summarizeApps(history: readonly (readonly ConnectionView[])[]): AppTraffic[] {
  const latest = history.at(-1) ?? [];
  // 一个进程名都拿不到（没开识别进程、非管理员）时改用域名，否则只剩一条「未知」
  const byProcess = latest.some((c) => c.process !== '');
  const nameOf = (c: ConnectionView) =>
    byProcess ? c.process.replace(/\.exe$/i, '') || '未知进程' : c.host || '未知目标';

  const apps = new Map<string, AppSum>();
  for (const c of latest) {
    const name = nameOf(c);
    const app: AppSum = apps.get(name) ?? { rate: 0, total: 0, paths: new Map() };
    const bytes = c.upload + c.download;
    const key = `${c.chains.at(-1) ?? ''}\n${c.chains[0] ?? ''}`;
    const path = app.paths.get(key) ?? { chains: c.chains, total: 0 };
    path.total += bytes;
    app.paths.set(key, path);
    app.total += bytes;
    apps.set(name, app);
  }
  for (const list of history) {
    for (const c of list) {
      const app = apps.get(nameOf(c));
      if (app) app.rate += (c.uploadSpeed + c.downloadSpeed) / history.length;
    }
  }

  return [...apps]
    .sort(([a, x], [b, y]) => y.total - x.total || a.localeCompare(b))
    .map(([name, app]) => {
      const [main] = [...app.paths.values()].sort((x, y) => y.total - x.total);
      const exit = main?.chains[0] ?? 'DIRECT';
      const kind = exit === 'DIRECT' ? 'direct' : exit.startsWith('REJECT') ? 'reject' : 'proxy';
      return {
        name,
        rate: app.rate,
        group: kind === 'proxy' ? (main?.chains.at(-1) ?? null) : null,
        exit,
        kind,
        more: app.paths.size - 1,
      };
    });
}
