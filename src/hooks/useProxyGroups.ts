import { useMemo, useState } from 'react';

import {
  errorMessage,
  type CoreMode,
  type GroupMember,
  type GroupView,
  type Issue,
  type Node,
} from '../lib/ipc';
import { compareByLatency, type Delays } from '../lib/latency';
import { followSelection } from '../lib/mainExit';
import { matchNode } from '../lib/nodes';
import { regionName } from '../lib/subscription';
import type { DelaysController } from './useDelays';
import type { MainExitController } from './useMainExit';
import type { RoutingState } from './useRouting';
import { useToast } from './useToast';

export type SortBy = 'region' | 'latency' | 'name';

/** 认不出地区的节点归在一起 */
const NO_REGION = '--';
/** 地区筛选最多几个胶囊，多出来的并进「其他」 */
const MAX_REGIONS = 6;
const OTHER_REGIONS = '*';

// 列表里的选中项。底的组按名字、智能组按 id：撞名的智能组和底里那个组同名，只按名字分不开
export const ALL_KEY = 'all';
const GLOBAL_KEY = 'global';
/** 只有手机用：手机没有单独的链式页，链式代理是代理页里的一项 */
export const CHAIN_KEY = 'chain';
const groupKey = (g: GroupView) => (g.smartId === null ? `g:${g.name}` : smartKey(g.smartId));
const smartKey = (id: number) => `s:${String(id)}`;

/** 一个成员要显示的全部信息：组成员、GLOBAL 成员、「全部节点」都整理成这个形状 */
export interface MemberRow {
  name: string;
  kind: GroupMember['kind'];
  node: Node | undefined;
  /** 延迟看谁的：节点是它自己，组是它现在选中的节点 */
  final: string;
}

/** 组列表里的一行 */
export interface GroupEntry {
  key: string;
  name: string;
  /** 现在选中的成员；没有时显示 detail */
  now: string | null;
  detail: string;
  badge: string | null;
}

const regionKey = (row: MemberRow) => row.node?.region ?? NO_REGION;

/** 定位过来的问题、从别的页「打开某个组」，换成选中项 */
export function focusKeyOf(focus: Issue['location'] | null, openGroup: string | null): string | null {
  if (focus?.kind === 'chain') return CHAIN_KEY;
  // 底的组没有本地 id，只有智能组的问题能定位到具体的组
  if (focus?.kind === 'group' && focus.id !== null) return smartKey(focus.id);
  if (openGroup === 'GLOBAL') return GLOBAL_KEY;
  // 按名字打开时还不知道它是底的组还是智能组，先记成 n:名字，读到 routing 后再对上
  return openGroup === null ? null : `n:${openGroup}`;
}

/** 代理页的数据和操作，桌面和手机共用：选中哪个组、怎么筛选排序、换节点、测速。两端只管排布局 */
export function useProxyGroups({
  focusKey,
  state,
  mode,
  delays,
  main,
}: {
  focusKey: string | null;
  state: RoutingState;
  mode: CoreMode;
  delays: DelaysController;
  main: MainExitController;
}) {
  const toast = useToast();
  const [selectedKey, setSelectedKey] = useState<string | null>(focusKey);
  const [seenFocus, setSeenFocus] = useState(focusKey);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortBy>('region');
  // 地区筛选，null 是全部
  const [region, setRegion] = useState<string | null>(null);
  // 打开组时当前节点所在的地区，排在最前。记下来不跟着点选变，免得点一下整页重排
  const [lead, setLead] = useState<{ key: string; region: string } | null>(null);
  // 测速时结果一个个到：先按开始那一刻的延迟排着，测完再一次排好，手指下的卡片不会跑掉
  const [frozen, setFrozen] = useState<Delays | null>(null);

  // 已经在这一页时又打开了别的组：页面不会重新挂载，要跟着换选中项
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusKey !== null) {
      setSelectedKey(focusKey);
      setRegion(null);
    }
  }

  const routing = state.status === 'ready' ? state.routing : null;
  const nodes = useMemo(() => (state.status === 'ready' ? state.nodes : []), [state]);
  const nodesByName = useMemo(() => new Map(nodes.map((n) => [n.name, n])), [nodes]);
  const chainsByName = useMemo(() => new Map(routing?.chains.map((c) => [c.nodeName, c])), [routing]);

  const groups = routing?.groups ?? [];
  const smartGroups = routing?.smartGroups ?? [];
  const { selections } = main;
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  // 没指定组时停在首页出口所在的组，没有就停在第一个组，再没有就「全部节点」。只是默认值，不写回 state
  const startGroup = groups.find((g) => g.name === exitName) ?? groups[0];
  const effectiveKey =
    selectedKey ??
    (main.exit?.kind === 'global' ? GLOBAL_KEY : startGroup !== undefined ? groupKey(startGroup) : ALL_KEY);
  const byName = effectiveKey.startsWith('n:') ? effectiveKey.slice(2) : null;
  const selected = groups.find((g) => groupKey(g) === effectiveKey || g.name === byName) ?? null;
  const smart =
    smartGroups.find((s) => smartKey(s.id) === effectiveKey || (byName !== null && s.id === selected?.smartId)) ??
    null;
  const activeKey = selected !== null ? groupKey(selected) : effectiveKey;
  const isAll = activeKey === ALL_KEY;
  const isGlobal = activeKey === GLOBAL_KEY;
  const isChain = activeKey === CHAIN_KEY;
  const hasMembers = isAll || isGlobal || selected !== null;
  const heading = isAll
    ? '全部节点'
    : isGlobal
      ? 'GLOBAL'
      : isChain
        ? '链式代理'
        : (selected?.name ?? smart?.name ?? '代理组');
  const subtitle = isAll
    ? `${String(nodes.length)} 个，来自启用的订阅，只能查看和测速`
    : isGlobal
      ? '全局模式下所有流量都走这个组'
      : isChain
        ? routing === null || routing.chains.length === 0
          ? '还没有设置'
          : `${String(routing.chains.length)} 条链`
        : selected === null
          ? ''
          : `${selected.smartId === null ? selected.type : '智能组'}，${String(selected.members.length)} 个成员`;

  const entries: GroupEntry[] = [
    ...(mode === 'global'
      ? [{ key: GLOBAL_KEY, name: 'GLOBAL', now: main.current, detail: '全局模式的出口', badge: '全局' }]
      : []),
    ...groups.map((g) => {
      // 空池的组在内核里指着 REJECT，列表上要说清是池空了
      const empty = g.smartId !== null && !g.takenOver;
      return {
        key: groupKey(g),
        name: g.name,
        now: empty ? null : (selections[g.name] ?? null),
        detail: empty
          ? '智能组，节点池为空'
          : `${g.smartId === null ? g.type : '智能组'}，${String(g.members.length)} 个成员`,
        badge: g.smartId !== null ? '自建' : g.takenOver ? '智能' : null,
      };
    }),
    // 没进配置的智能组（重名，或还没有启用任何订阅）不在 groups 里，单独列在后面，否则没有地方编辑和删除它
    ...smartGroups
      .filter((s) => !s.inConfig)
      .map((s) => ({ key: smartKey(s.id), name: s.name, now: null, detail: '未生效', badge: '自建' })),
  ];

  const toRow = (name: string, kind: GroupMember['kind']): MemberRow => ({
    name,
    kind,
    node: kind === 'node' ? nodesByName.get(name) : undefined,
    final: kind === 'group' ? followSelection(selections, name) : name,
  });
  const rows = isAll
    ? nodes.map((n) => toRow(n.name, 'node'))
    : isGlobal
      ? main.globalMembers.map((name) =>
          toRow(name, nodesByName.has(name) ? 'node' : groups.some((g) => g.name === name) ? 'group' : 'builtin'),
        )
      : (selected?.members.map((m) => toRow(m.name, m.kind)) ?? []);

  // 地区筛选的胶囊：节点多的地区排前面。数量按整个组算，不随搜索变
  const regionCount = new Map<string, number>();
  for (const r of rows) if (r.kind === 'node') regionCount.set(regionKey(r), (regionCount.get(regionKey(r)) ?? 0) + 1);
  const ranked = [...regionCount].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  // 机场常有一二十个地区，多数只有一两个节点：多的单列，剩下的并进「其他」，胶囊不占好几行
  const shown = new Set(ranked.slice(0, ranked.length > MAX_REGIONS ? MAX_REGIONS - 1 : MAX_REGIONS).map(([key]) => key));
  const chipOf = (r: MemberRow) => (shown.has(regionKey(r)) ? regionKey(r) : OTHER_REGIONS);
  const rest = ranked.reduce((sum, [key, count]) => (shown.has(key) ? sum : sum + count), 0);
  const chips: { key: string | null; label: string; count: number }[] = ranked
    .filter(([key]) => shown.has(key))
    .map(([key, count]) => ({ key, label: regionName(key === NO_REGION ? null : key), count }));
  if (rest > 0) chips.push({ key: OTHER_REGIONS, label: '其他', count: rest });
  // 只有一个地区时没什么可筛的
  const regions = chips.length > 1 ? [{ key: null, label: '全部', count: rows.length }, ...chips] : [];
  // 订阅更新后这个地区可能没了，退回全部
  const activeRegion = chips.some(({ key }) => key === region) ? region : null;

  const order = frozen ?? delays.delays;
  const visible = rows
    .filter(
      (r) =>
        matchNode(query, r.name, r.node?.region ?? null) &&
        (activeRegion === null || (r.kind === 'node' && chipOf(r) === activeRegion)),
    )
    .sort((a, b) =>
      sortBy === 'name' ? a.name.localeCompare(b.name, 'zh-CN') : compareByLatency(order, a.final, b.final),
    );

  const manual =
    isGlobal ||
    (selected !== null && selected.type === 'select' && !selected.takenOver && selected.smartId === null);
  const current = isGlobal ? main.current : selected === null ? null : (selections[selected.name] ?? null);
  if (current !== null && lead?.key !== activeKey) {
    setLead({ key: activeKey, region: nodesByName.get(followSelection(selections, current))?.region ?? NO_REGION });
  }

  // 「按地区」：组和内置出站在前，接着是打开时正在用的地区，其余按各自最近的那个节点排
  const sections: { key: string; title: string | null; rows: MemberRow[] }[] = [];
  if (sortBy === 'region') {
    for (const row of visible) {
      const key = row.kind === 'node' ? regionKey(row) : '';
      const section = sections.find((s) => s.key === key);
      if (section) section.rows.push(row);
      else {
        sections.push({
          key,
          title: key === '' ? null : regionName(key === NO_REGION ? null : key),
          rows: [row],
        });
      }
    }
    const leading = lead?.key === activeKey ? lead.region : null;
    const rank = (key: string) => (key === '' ? 0 : key === leading ? 1 : 2);
    sections.sort((a, b) => rank(a.key) - rank(b.key));
  } else if (visible.length > 0) {
    // 内置出站没有延迟，自然落在最后
    sections.push({ key: '', title: null, rows: visible });
  }

  const testable = visible.filter((r) => r.kind === 'node').map((r) => r.name);
  const testing = testable.filter((n) => delays.testing.has(n)).length;

  return {
    activeKey,
    selected,
    smart,
    isAll,
    isChain,
    hasMembers,
    /** 选中的组已经不在配置里 */
    missing: !hasMembers && !isChain && smart === null,
    heading,
    subtitle,
    entries,
    chainsByName,
    /** 选中的就是首页出口用的那个组 */
    isExit: selected !== null && selected.name === exitName,
    pinnable: selected !== null && selected.smartId === null && selected.type === 'select',
    total: rows.length,
    sections,
    regions,
    region: activeRegion,
    setRegion,
    query,
    setQuery,
    sortBy,
    setSortBy,
    /** 这个组能不能手动换节点 */
    manual,
    /** 内核还没给出各组的选择：这时切换会失败 */
    selectionsReady: Object.keys(selections).length > 0,
    current,
    busyMember,
    actionError,
    /** 当前能测速的节点有几个、还剩几个没测完 */
    testable: testable.length,
    testing,
    /** 换到别的组；null 回到默认 */
    open: (key: string | null) => {
      setSelectedKey(key);
      setActionError(null);
      setQuery('');
      setRegion(null);
    },
    select: (member: string) => {
      const group = isGlobal ? 'GLOBAL' : (selected?.name ?? '');
      setBusyMember(member);
      setActionError(null);
      main
        .selectIn(group, member)
        .then(() => {
          toast.show(`「${group}」已切换到 ${member}`);
        })
        .catch((e: unknown) => {
          setActionError(errorMessage(e));
        })
        .finally(() => {
          setBusyMember(null);
        });
    },
    test: () => {
      setFrozen(delays.delays);
      delays
        .test(testable)
        .catch((e: unknown) => {
          toast.show(errorMessage(e), { tone: 'error' });
        })
        .finally(() => {
          setFrozen(null);
        });
    },
  };
}

export type ProxyGroups = ReturnType<typeof useProxyGroups>;
