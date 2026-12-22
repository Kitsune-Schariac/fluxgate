// 统计页、连接页、概览实时面板的纯逻辑：时间范围、趋势分桶、速率与时长格式化、连接过滤。不引用 React，配有单测。

import type { ConnectionView, Granularity, TrafficPoint } from './ipc';
import { formatBytes } from './subscription';

export type RangeId = 'today' | '7d' | '30d' | '90d';

const RANGE_DAYS: Record<RangeId, number> = { today: 1, '7d': 7, '30d': 30, '90d': 90 };

export interface TimeRange {
  /** Unix 秒，本地日期的 0 点 */
  from: number;
  /** Unix 秒，明天本地 0 点（开区间），这样当前小时、当前分钟都在范围内 */
  to: number;
}

function localMidnight(date: Date, offsetDays: number): number {
  // 用 setDate 而不是减 86400 秒：夏令时切换那天不是 24 小时
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays);
  return Math.floor(d.getTime() / 1000);
}

/** 今天 / 7 天 / 30 天 / 90 天：从 N−1 天前的本地 0 点到明天 0 点。 */
export function rangeOf(id: RangeId, now: Date): TimeRange {
  return {
    from: localMidnight(now, 1 - RANGE_DAYS[id]),
    to: localMidnight(now, 1),
  };
}

/** 今天用分钟总量（按 5 分钟合并），更长的范围用小时总量 */
export function granularityOf(id: RangeId): Granularity {
  return id === 'today' ? 'minute' : 'hour';
}

export interface Series {
  /** 每个桶的起点，Unix 秒 */
  xs: number[];
  up: number[];
  down: number[];
}

/** 每个桶的起点：今天 5 分钟一桶，7 天每小时一桶，30 / 90 天按本地日期每天一桶；只到 `now` 所在的桶为止。 */
export function bucketStarts(id: RangeId, range: TimeRange, now: Date): number[] {
  const end = Math.floor(now.getTime() / 1000);
  const starts: number[] = [];
  if (id === 'today' || id === '7d') {
    const step = id === 'today' ? 300 : 3600;
    for (let t = range.from; t <= end && t < range.to; t += step) starts.push(t);
    return starts;
  }
  const first = new Date(range.from * 1000);
  for (let i = 0; ; i += 1) {
    const t = localMidnight(first, i);
    if (t > end || t >= range.to) break;
    starts.push(t);
  }
  return starts;
}

/**
 * 把后端的点（只含有流量的分钟 / 小时）归进桶里，没有流量的桶补 0。
 * 每个点落在「起点 ≤ 点时间」的最后一个桶里；半小时时区下小时点与本地 0 点不对齐，最多偏半小时。
 */
export function bucketize(points: readonly TrafficPoint[], starts: readonly number[]): Series {
  const up = starts.map(() => 0);
  const down = starts.map(() => 0);
  let i = 0;
  // 两边都按时间升序，一次扫描
  for (const p of points) {
    while (i + 1 < starts.length && (starts[i + 1] ?? Infinity) <= p.at) i += 1;
    const start = starts[i];
    if (start === undefined || p.at < start) continue;
    up[i] = (up[i] ?? 0) + p.upload;
    down[i] = (down[i] ?? 0) + p.download;
  }
  return { xs: [...starts], up, down };
}

/** 柱状图的分桶：今天每小时一根，7 天和 30 天每天一根，90 天每 7 天一根。包括还没到的时间，一天总是 24 根 */
export function barStarts(id: RangeId, range: TimeRange): number[] {
  const starts: number[] = [];
  if (id === 'today') {
    for (let t = range.from; t < range.to; t += 3600) starts.push(t);
    return starts;
  }
  const first = new Date(range.from * 1000);
  const step = id === '90d' ? 7 : 1;
  for (let i = 0; ; i += step) {
    const t = localMidnight(first, i);
    if (t >= range.to) return starts;
    starts.push(t);
  }
}

/** 柱状图的刻度间隔：最多 4 格，数值取 1024 进制下的整数，标签不出现 3.7 GB 这种数 */
export function axisStep(max: number): number {
  for (let unit = 1; ; unit *= 1024) {
    for (const n of [1, 2, 5, 10, 20, 50, 100, 200, 250, 500]) {
      if (max / (n * unit) <= 4) return n * unit;
    }
  }
}

export function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

/** 连接持续时长：「12 秒」「3 分 5 秒」「2 小时 3 分」「1 天 2 小时」 */
export function formatDuration(startIso: string, nowMs: number): string {
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return '—';
  const secs = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (secs < 60) return `${String(secs)} 秒`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${String(mins)} 分 ${String(secs % 60)} 秒`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${String(hours)} 小时 ${String(mins % 60)} 分`;
  return `${String(Math.floor(hours / 24))} 天 ${String(hours % 24)} 小时`;
}

/** 维度取值为空（拿不到 host、关闭了进程识别）时的显示文字 */
export function keyText(key: string): string {
  return key === '' ? '未知' : key;
}

/** 出站链按「外层组 → 最终节点」显示，和配置里的阅读顺序一致 */
export function chainText(chains: readonly string[]): string {
  return [...chains].reverse().join(' → ');
}

/** 按 host / 进程 / 规则 / 出站链做不区分大小写的子串匹配，结果按开始时间从新到旧。 */
export function filterConnections(
  list: readonly ConnectionView[],
  query: string,
): ConnectionView[] {
  const q = query.trim().toLowerCase();
  const matched =
    q === ''
      ? [...list]
      : list.filter((c) =>
          [c.host, c.process, c.rule, ...c.chains].some((field) =>
            field.toLowerCase().includes(q),
          ),
        );
  return matched.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 图表 x 轴刻度（本地时间，24 小时制）：刻度间隔 ≥ 1 天显示「11/9」，≥ 1 分钟显示「18:40」，更密显示「18:40:05」 */
export function formatAxisTime(secs: number, incrSecs: number): string {
  const d = new Date(secs * 1000);
  if (incrSecs >= 86_400) return `${String(d.getMonth() + 1)}/${String(d.getDate())}`;
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return incrSecs >= 60 ? hm : `${hm}:${pad2(d.getSeconds())}`;
}

/** 图例里悬停点的时间：「11/9 18:40」 */
export function formatPointTime(secs: number): string {
  const d = new Date(secs * 1000);
  return `${String(d.getMonth() + 1)}/${String(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 概览实时曲线保留的点数（每秒一个） */
export const REALTIME_POINTS = 60;
