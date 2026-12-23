// 延迟的分档、文案与排序。首页、代理页、命令面板共用

/** 节点名 → 最近一次测速：毫秒；null 表示测速失败；表里没有表示没测过 */
export type Delays = Readonly<Record<string, number | null>>;

export type LatencyTier = 'ok' | 'warn' | 'bad' | 'unknown';

/** 到这个数就算慢 */
const SLOW_MS = 250;

export function latencyTier(delay: number | null | undefined): LatencyTier {
  if (delay === undefined) return 'unknown';
  if (delay === null) return 'bad';
  return delay < SLOW_MS ? 'ok' : 'warn';
}

export function latencyText(delay: number | null | undefined): string {
  if (delay === undefined) return '—';
  if (delay === null) return '超时';
  return `${String(delay)} ms`;
}

/** 按延迟从低到高；超时的排在测过的后面，没测过的排在最后；同档按名字 */
export function compareByLatency(delays: Delays, a: string, b: string): number {
  const rank = (name: string) => {
    const d = delays[name];
    return d === undefined ? Number.MAX_SAFE_INTEGER : d === null ? Number.MAX_SAFE_INTEGER - 1 : d;
  };
  return rank(a) - rank(b) || a.localeCompare(b, 'zh-CN');
}
