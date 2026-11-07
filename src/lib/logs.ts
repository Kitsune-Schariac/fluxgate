import type { LogEntry, LogLevel } from './ipc';

/** 日志页最多保留的条数。内核在 info 级别下每条连接都会打一行，不限量会把 WebView 内存撑大 */
export const MAX_LOG_ENTRIES = 1000;

/** 追加并只保留最新的 max 条。返回新数组，不修改入参（给 React state 用）。 */
export function appendCapped<T>(list: readonly T[], items: readonly T[], max: number): T[] {
  if (max <= 0) return [];
  const merged = list.length === 0 ? items.slice() : list.concat(items);
  return merged.length > max ? merged.slice(merged.length - max) : merged;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };

/** 内核按订阅级别推送；这里再按条过滤一次，订阅切换的瞬间可能混进低级别日志 */
export function atLeast(entry: LogEntry, level: LogLevel): boolean {
  const rank = LEVEL_RANK[entry.level as LogLevel] as number | undefined;
  // 未知级别（内核将来新增）一律显示，宁可多不可漏
  return rank === undefined || rank >= LEVEL_RANK[level];
}

export function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
