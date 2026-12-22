// 首页路网的计算：连接列表 → 三列节点（应用 / 代理组 / 出口）+ 连线，再按画布大小排版。
// 不引用 React，配有单测。

import type { ConnectionView } from './ipc';

export type FlowTone = 'main' | 'direct' | 'other';

export interface FlowItem {
  /** 并起来的那一项用 OTHER */
  id: string;
  /** 每秒字节，最近几次推送的平均 */
  rate: number;
  /** 并进「其他」的有几项；普通项为 0 */
  merged: number;
}

export interface FlowLink {
  from: string;
  to: string;
  rate: number;
  tone: FlowTone;
  /** 这条路上有哪些应用、组、出口：悬停某一块时据此高亮 */
  keys: readonly string[];
}

export interface FlowGraph {
  apps: FlowItem[];
  groups: FlowItem[];
  exits: FlowItem[];
  /** 应用 → 组 */
  first: FlowLink[];
  /** 组 → 出口 */
  second: FlowLink[];
}

export const OTHER = '\u0000other';
export const DIRECT = 'DIRECT';

export interface FlowOptions {
  /** 当前出口的节点名，直连时是 DIRECT，读不到时为 null */
  mainExit: string | null;
  /** 每列最多几项，多出来的并成「其他」 */
  limits: readonly [apps: number, groups: number, exits: number];
}

interface Row {
  app: string;
  group: string;
  exit: string;
  rate: number;
  total: number;
}

/**
 * `history` 是最近几次推送，新的在后。速率取平均（一秒一跳的瞬时值看着晃），
 * 先后顺序按累计流量排，所以路会变粗变细，但不会上下乱窜。
 */
export function buildFlow(
  history: readonly (readonly ConnectionView[])[],
  { mainExit, limits }: FlowOptions,
): FlowGraph {
  const latest = history.at(-1) ?? [];
  // 一个进程名都拿不到（没开识别进程、非管理员）时，左列改用域名，否则只剩一条「未知」
  const byProcess = latest.some((c) => c.process !== '');
  const rows = new Map<string, Row>();
  history.forEach((list, i) => {
    for (const c of list) {
      const exit = c.chains[0] ?? DIRECT;
      if (exit.startsWith('REJECT')) continue;
      const app = byProcess ? c.process || '未知进程' : c.host || '未知目标';
      const group = c.chains.at(-1) ?? DIRECT;
      const key = `${app}\n${group}\n${exit}`;
      const row = rows.get(key) ?? { app, group, exit, rate: 0, total: 0 };
      row.rate += (c.uploadSpeed + c.downloadSpeed) / history.length;
      if (i === history.length - 1) row.total += c.upload + c.download;
      rows.set(key, row);
    }
  });
  const live = [...rows.values()].filter((r) => r.rate >= 1);

  // 出口：当前的固定在最上、直连在最下，它俩不参与合并
  const exitRank = (id: string) => (id === mainExit ? 0 : id === DIRECT ? 3 : id === OTHER ? 2 : 1);
  const exits = column(live, 'exit', limits[2], (id) => id === mainExit || id === DIRECT);
  if (mainExit !== null && !exits.items.some((x) => x.id === mainExit)) {
    exits.items.push({ id: mainExit, rate: 0, merged: 0 });
  }
  exits.items.sort((a, b) => exitRank(a.id) - exitRank(b.id));
  const groups = column(live, 'group', limits[1], (id) => id === DIRECT);
  const apps = column(live, 'app', limits[0], () => false);

  const folded = live.map((r) => ({
    ...r,
    app: apps.nameOf(r.app),
    group: groups.nameOf(r.group),
    exit: exits.nameOf(r.exit),
  }));
  // 组跟着出口排，应用跟着组排，路就少交叉
  const order = (items: FlowItem[], pick: 'app' | 'group', next: FlowItem[], to: 'group' | 'exit') => {
    const index = new Map(next.map((n, i) => [n.id, i]));
    const weight = new Map(
      items.map((item) => {
        const own = folded.filter((r) => r[pick] === item.id);
        const total = own.reduce((sum, r) => sum + r.total + 1, 0);
        return [item.id, own.reduce((sum, r) => sum + (index.get(r[to]) ?? 0) * (r.total + 1), 0) / total];
      }),
    );
    items.sort((a, b) => (weight.get(a.id) ?? 0) - (weight.get(b.id) ?? 0));
  };
  order(groups.items, 'group', exits.items, 'exit');
  order(apps.items, 'app', groups.items, 'group');

  // 先看直连：出站模式选了直连时，当前出口就是 DIRECT，路仍然要画成蓝的
  const toneOf = (own: readonly Row[]): FlowTone =>
    own.every((r) => r.exit === DIRECT) ? 'direct' : own.every((r) => r.exit === mainExit) ? 'main' : 'other';
  const linkUp = (a: FlowItem[], b: FlowItem[], from: 'app' | 'group', to: 'group' | 'exit') =>
    a.flatMap((x) =>
      b.flatMap((y): FlowLink[] => {
        const own = folded.filter((r) => r[from] === x.id && r[to] === y.id);
        if (own.length === 0) return [];
        return [
          {
            from: x.id,
            to: y.id,
            rate: own.reduce((sum, r) => sum + r.rate, 0),
            tone: toneOf(own),
            keys: [...new Set(own.flatMap((r) => [`app:${r.app}`, `group:${r.group}`, `exit:${r.exit}`]))],
          },
        ];
      }),
    );
  return {
    apps: apps.items,
    groups: groups.items,
    exits: exits.items,
    first: linkUp(apps.items, groups.items, 'app', 'group'),
    second: linkUp(groups.items, exits.items, 'group', 'exit'),
  };
}

/** 一列的汇总：按累计流量从多到少取前几项，其余并成一项 */
function column(
  rows: readonly Row[],
  pick: 'app' | 'group' | 'exit',
  limit: number,
  keep: (id: string) => boolean,
): { items: FlowItem[]; nameOf: (id: string) => string } {
  const sums = new Map<string, { rate: number; total: number }>();
  for (const r of rows) {
    const s = sums.get(r[pick]) ?? { rate: 0, total: 0 };
    s.rate += r.rate;
    s.total += r.total;
    sums.set(r[pick], s);
  }
  const sorted = [...sums].sort(
    ([a, x], [b, y]) => Number(keep(b)) - Number(keep(a)) || y.total - x.total || a.localeCompare(b),
  );
  const shown = sorted.length <= limit ? sorted : sorted.slice(0, Math.max(1, limit - 1));
  const rest = sorted.slice(shown.length);
  const items = shown.map(([id, s]) => ({ id, rate: s.rate, merged: 0 }));
  if (rest.length > 0) {
    items.push({ id: OTHER, rate: rest.reduce((sum, [, s]) => sum + s.rate, 0), merged: rest.length });
  }
  const names = new Set(shown.map(([id]) => id));
  return { items, nameOf: (id) => (names.has(id) ? id : OTHER) };
}

// ---- 排版 ----

export interface PlacedItem extends FlowItem {
  y: number;
  h: number;
}

export interface PlacedLink extends FlowLink {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 路面宽度 */
  width: number;
}

export interface FlowLayout {
  apps: PlacedItem[];
  groups: PlacedItem[];
  exits: PlacedItem[];
  links: PlacedLink[];
  appWidth: number;
  groupX: number;
  groupWidth: number;
  exitWidth: number;
}

/** 给列头留的高度 */
const TOP = 24;
/** 当前出口的大路牌，以及它上面那块小牌占的高度 */
const HERO = 144;
const HERO_TAB = 20;
const APP = { min: 24, gap: 6 };
const GROUP = { min: 32, gap: 8 };
const EXIT = { min: 34, gap: 8 };
const MAX_ITEMS = 7;
/** 再小的流量也画得出来：只表示「有」，准确数字写在旁边 */
const MIN_WIDTH = 2;

/** 这么高的画布每列放得下几项 */
export function flowLimits(height: number, hasMain: boolean): [number, number, number] {
  const fit = (space: number, { min, gap }: { min: number; gap: number }) =>
    Math.max(1, Math.min(MAX_ITEMS, Math.floor((space + gap) / (min + gap))));
  const space = height - TOP;
  return [
    fit(space, APP),
    fit(space, GROUP),
    hasMain ? 1 + fit(space - HERO - EXIT.gap, EXIT) : fit(space, EXIT),
  ];
}

export function layoutFlow(
  graph: FlowGraph,
  width: number,
  height: number,
  mainExit: string | null,
): FlowLayout {
  const room = height - TOP;
  const incoming = (links: readonly FlowLink[], id: string) => links.filter((l) => l.to === id);
  const outgoing = (links: readonly FlowLink[], id: string) => links.filter((l) => l.from === id);
  const columns = [
    { items: graph.apps, in: [], out: graph.first, ...APP, spread: height / 18 },
    { items: graph.groups, in: graph.first, out: graph.second, ...GROUP, spread: height / 9 },
    { items: graph.exits, in: graph.second, out: [], ...EXIT, spread: height / 12 },
  ];
  const roadWidth = (rate: number, scale: number) => Math.max(MIN_WIDTH, rate * scale);
  const pack = (links: readonly FlowLink[], scale: number) =>
    links.reduce((sum, l) => sum + roadWidth(l.rate, scale), 0) + 2 * Math.max(0, links.length - 1);
  const itemHeight = (col: (typeof columns)[number], id: string, scale: number) => {
    const min = col.items === graph.exits && id === mainExit ? HERO : col.min;
    return Math.max(min, Math.max(pack(incoming(col.in, id), scale), pack(outgoing(col.out, id), scale)) + 12);
  };
  const total = (scale: number) =>
    Math.max(
      ...columns.map(
        (col) =>
          col.items.reduce((sum, n) => sum + itemHeight(col, n.id, scale), 0) +
          col.gap * Math.max(0, col.items.length - 1),
      ),
    );

  // 找一个最大的比例尺，让三列都放得下；三列共用它，粗细才能直接比
  const top = Math.max(1, ...[...graph.apps, ...graph.groups].map((n) => n.rate));
  let scale = Math.max(44, Math.min(72, height / 8)) / top;
  if (total(scale) > room) {
    let low = 0;
    let high = scale;
    for (let i = 0; i < 24; i++) {
      const mid = (low + high) / 2;
      if (total(mid) > room) high = mid;
      else low = mid;
    }
    scale = low;
  }

  /** 每一项已经排到哪：路依次贴着排，进出各算各的 */
  const inAt = new Map<string, number>();
  const outAt = new Map<string, number>();
  const [apps, groups, exits] = columns.map((col, c) => {
    const heights = col.items.map((n) => itemHeight(col, n.id, scale));
    const free = room - heights.reduce((a, b) => a + b, 0);
    const gap = col.items.length > 1 ? Math.min(col.spread, Math.max(0, free) / (col.items.length - 1)) : 0;
    let y = TOP + Math.max(0, (free - gap * (col.items.length - 1)) / 2);
    return col.items.map((n, i): PlacedItem => {
      const h = heights[i] ?? 0;
      const tab = c === 2 && n.id === mainExit ? HERO_TAB : 0;
      const middle = y + tab + (h - tab) / 2;
      inAt.set(`${String(c)}:${n.id}`, middle - pack(incoming(col.in, n.id), scale) / 2);
      outAt.set(`${String(c)}:${n.id}`, middle - pack(outgoing(col.out, n.id), scale) / 2);
      const placed = { ...n, y, h };
      y += h + gap;
      return placed;
    });
  });

  const wide = width > 700;
  const appWidth = wide ? 156 : 140;
  const groupWidth = wide ? 124 : 104;
  const exitWidth = wide ? 268 : 212;
  const groupX = appWidth + (width - appWidth - groupWidth - exitWidth) * 0.52;
  const place = (links: readonly FlowLink[], c: number) =>
    links.map((l): PlacedLink => {
      const w = roadWidth(l.rate, scale);
      const from = `${String(c)}:${l.from}`;
      const to = `${String(c + 1)}:${l.to}`;
      const y0 = outAt.get(from) ?? 0;
      const y1 = inAt.get(to) ?? 0;
      outAt.set(from, y0 + w + 2);
      inAt.set(to, y1 + w + 2);
      // 圆头比端点多出半个路宽：应用那头往里收，组和出口那头藏到牌子底下
      const [x0, x1] =
        c === 0 ? [appWidth + 8 + w / 2, groupX + 4] : [groupX + groupWidth - 4, width - exitWidth + 6];
      return { ...l, x0, x1, y0: y0 + w / 2, y1: y1 + w / 2, width: w };
    });
  return {
    apps: apps ?? [],
    groups: groups ?? [],
    exits: exits ?? [],
    // 宽的先画、细的后画：每条路外面有一圈底色，交叉处细的就从上面跨过去，像立交
    links: [...place(graph.first, 0), ...place(graph.second, 1)].sort((a, b) => b.width - a.width),
    appWidth,
    groupX,
    groupWidth,
    exitWidth,
  };
}

/** 路的中线：两头水平进出的三次曲线 */
export function roadPath({ x0, y0, x1, y1 }: Pick<PlacedLink, 'x0' | 'y0' | 'x1' | 'y1'>): string {
  const c = (x0 + x1) / 2;
  return `M${x0} ${y0}C${c} ${y0} ${c} ${y1} ${x1} ${y1}`;
}
