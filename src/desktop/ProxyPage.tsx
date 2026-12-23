import { CircleAlert, Layers, Pencil, Pin, PinOff, Plus, RotateCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Flip } from '../components/Flip';
import { NodeCard } from '../components/NodeCard';
import { Delay, SearchField } from '../components/ui';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RoutingController } from '../hooks/useRouting';
import { useToast } from '../hooks/useToast';
import {
  errorMessage,
  type ChainView,
  type CoreMode,
  type GroupMember,
  type GroupView,
  type Issue,
  type Node,
  type RoutingSource,
  type SmartGroupView,
} from '../lib/ipc';
import { compareByLatency } from '../lib/latency';
import { followSelection } from '../lib/mainExit';
import { matchNode, protocolName } from '../lib/nodes';
import { regionName } from '../lib/subscription';
import { DeleteSmartGroup } from '../pages/proxy/DeleteSmartGroup';
import { SmartGroupDialog } from '../pages/proxy/SmartGroupDialog';
import { SmartRuntime } from './SmartRuntime';

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

type SortBy = 'region' | 'latency' | 'name';

/** 认不出地区的节点归在一起 */
const NO_REGION = '--';
/** 地区筛选最多几个胶囊，多出来的并进「其他」 */
const MAX_REGIONS = 6;
const OTHER_REGIONS = '*';

const MEMBER_KIND_TEXT: Record<GroupMember['kind'], string> = { node: '节点', group: '代理组', builtin: '内置出站' };

// 列表里的选中项。底的组按名字、智能组按 id：撞名的智能组和底里那个组同名，只按名字分不开
const ALL_KEY = 'all';
const GLOBAL_KEY = 'global';
const groupKey = (g: GroupView) => (g.smartId === null ? `g:${g.name}` : smartKey(g.smartId));
const smartKey = (id: number) => `s:${String(id)}`;

/** 一个成员要显示的全部信息：组成员、GLOBAL 成员、「全部节点」都整理成这个形状 */
interface Row {
  name: string;
  kind: GroupMember['kind'];
  node: Node | undefined;
  /** 延迟看谁的：节点是它自己，组是它现在选中的节点 */
  final: string;
}

/** 代理：左边选组，右边挑节点。一个节点一张小卡片 */
export function ProxyPage({
  focus,
  openGroup = null,
  mode,
  routing: { state, reload },
  delays,
  main,
}: {
  /** 定位过来的问题。底的组没有本地 id，只有智能组的问题能定位到具体的组 */
  focus: Issue['location'] | null;
  /** 从首页等处「打开某个组」（`GLOBAL` 表示全局组） */
  openGroup?: string | null;
  mode: CoreMode;
  routing: RoutingController;
  delays: DelaysController;
  main: MainExitController;
}) {
  const toast = useToast();
  // 按名字打开时还不知道它是底的组还是智能组，先记成 n:名字，读到 routing 后再对上
  const focusKey =
    focus?.kind === 'group' && focus.id !== null
      ? smartKey(focus.id)
      : openGroup === 'GLOBAL'
        ? GLOBAL_KEY
        : openGroup !== null
          ? `n:${openGroup}`
          : null;
  const [selectedKey, setSelectedKey] = useState<string | null>(focusKey);
  const [seenFocus, setSeenFocus] = useState(focusKey);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortBy>('region');
  // 地区筛选，null 是全部
  const [region, setRegion] = useState<string | null>(null);
  // 打开组时当前节点所在的地区，排在最前。记下来不跟着点选变，免得点一下整页重排
  const [lead, setLead] = useState<{ key: string; region: string } | null>(null);
  const listRef = useRef<HTMLElement>(null);

  // 已经在这一页时又从命令面板打开了别的组：页面不会重新挂载，要跟着换选中项
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusKey !== null) {
      setSelectedKey(focusKey);
      setRegion(null);
    }
  }

  const nodesByName = useMemo(
    () => new Map(state.status === 'ready' ? state.nodes.map((n) => [n.name, n]) : []),
    [state],
  );
  const chainsByName = useMemo(
    () => new Map(state.status === 'ready' ? state.routing.chains.map((c) => [c.nodeName, c]) : []),
    [state],
  );

  // 从首页、命令面板跳过来时，选中的组可能在列表的可视区外面
  const ready = state.status === 'ready';
  useEffect(() => {
    const el = listRef.current?.querySelector('[aria-current="true"]');
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [selectedKey, ready]);

  if (state.status !== 'ready') {
    return (
      <>
        <div className="bar">
          <h1 className="title">代理</h1>
        </div>
        {state.status === 'loading' ? (
          <p className="text-fg-muted">正在读取…</p>
        ) : (
          <p role="alert" className="text-danger">
            读取代理组失败：{state.message}
          </p>
        )}
      </>
    );
  }

  const { routing, nodes } = state;
  const { selections } = main;
  const selectionsReady = Object.keys(selections).length > 0;
  // 没进配置的智能组（重名，或还没有启用任何订阅）不在 groups 里，单独列在后面，否则没有地方编辑和删除它
  const inactiveSmart = routing.smartGroups.filter((s) => !s.inConfig);
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  // 没指定组时停在首页出口所在的组，没有就停在第一个组，再没有就「全部节点」。只是默认值，不写回 state
  const startGroup = routing.groups.find((g) => g.name === exitName) ?? routing.groups[0];
  const effectiveKey =
    selectedKey ??
    (main.exit?.kind === 'global' ? GLOBAL_KEY : startGroup !== undefined ? groupKey(startGroup) : ALL_KEY);
  const byName = effectiveKey.startsWith('n:') ? effectiveKey.slice(2) : null;
  const selected = routing.groups.find((g) => groupKey(g) === effectiveKey || g.name === byName) ?? null;
  const smart =
    routing.smartGroups.find(
      (s) => smartKey(s.id) === effectiveKey || (byName !== null && s.id === selected?.smartId),
    ) ?? null;
  const activeKey = selected !== null ? groupKey(selected) : effectiveKey;
  const isAll = activeKey === ALL_KEY;
  const isGlobal = activeKey === GLOBAL_KEY;
  const heading = isAll ? '全部节点' : isGlobal ? 'GLOBAL' : (selected?.name ?? smart?.name ?? '代理组');
  const subtitle = isAll
    ? `${String(nodes.length)} 个，来自启用的订阅，只能查看和测速`
    : isGlobal
      ? '全局模式下所有流量都走这个组'
      : selected === null
        ? ''
        : `${selected.smartId === null ? selected.type : '智能组'}，${String(selected.members.length)} 个成员`;

  const toRow = (name: string, kind: GroupMember['kind']): Row => ({
    name,
    kind,
    node: kind === 'node' ? nodesByName.get(name) : undefined,
    final: kind === 'group' ? followSelection(selections, name) : name,
  });
  const rows = isAll
    ? nodes.map((n) => toRow(n.name, 'node'))
    : isGlobal
      ? main.globalMembers.map((name) =>
          toRow(
            name,
            nodesByName.has(name) ? 'node' : routing.groups.some((g) => g.name === name) ? 'group' : 'builtin',
          ),
        )
      : (selected?.members.map((m) => toRow(m.name, m.kind)) ?? []);
  // 地区筛选的胶囊：节点多的地区排前面。数量按整个组算，不随搜索变
  const regionCount = new Map<string, number>();
  for (const r of rows) if (r.kind === 'node') regionCount.set(regionKey(r), (regionCount.get(regionKey(r)) ?? 0) + 1);
  const ranked = [...regionCount].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  // 机场常有一二十个地区，多数只有一两个节点：多的单列，剩下的并进「其他」，胶囊不占好几行
  const shown = new Set(ranked.slice(0, ranked.length > MAX_REGIONS ? MAX_REGIONS - 1 : MAX_REGIONS).map(([key]) => key));
  const chipOf = (r: Row) => (shown.has(regionKey(r)) ? regionKey(r) : OTHER_REGIONS);
  const regions = ranked.filter(([key]) => shown.has(key));
  const rest = ranked.reduce((sum, [key, count]) => (shown.has(key) ? sum : sum + count), 0);
  if (rest > 0) regions.push([OTHER_REGIONS, rest]);
  // 订阅更新后这个地区可能没了，退回全部
  const activeRegion = regions.some(([key]) => key === region) ? region : null;
  const visible = rows
    .filter(
      (r) =>
        matchNode(query, r.name, r.node?.region ?? null) &&
        (activeRegion === null || (r.kind === 'node' && chipOf(r) === activeRegion)),
    )
    .sort((a, b) =>
      sortBy === 'name'
        ? a.name.localeCompare(b.name, 'zh-CN')
        : compareByLatency(delays.delays, a.final, b.final),
    );
  const testable = visible.filter((r) => r.kind === 'node').map((r) => r.name);
  const testing = testable.filter((n) => delays.testing.has(n)).length;

  const manual =
    isGlobal ||
    (selected !== null && selected.type === 'select' && !selected.takenOver && selected.smartId === null);
  const current = isGlobal ? main.current : selected === null ? null : (selections[selected.name] ?? null);
  if (current !== null && lead?.key !== activeKey) {
    setLead({ key: activeKey, region: nodesByName.get(followSelection(selections, current))?.region ?? NO_REGION });
  }
  const pinnable = selected !== null && selected.smartId === null && selected.type === 'select';
  const missing = !isAll && !isGlobal && selected === null && smart === null;

  const pick = (key: string) => {
    setSelectedKey(key);
    setActionError(null);
    setQuery('');
    setRegion(null);
  };
  const select = (member: string) => {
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
  };
  const test = () => {
    delays.test(testable).catch((e: unknown) => {
      toast.show(errorMessage(e), { tone: 'error' });
    });
  };
  const closeDialog = () => {
    setDialog(null);
  };

  const groupItem = (key: string, name: string, now: string | null, detail: string, badge: string | null) => {
    const final = now === null ? null : followSelection(selections, now);
    return (
      <li key={key}>
        <button
          type="button"
          aria-current={key === activeKey ? 'true' : undefined}
          className="group-item"
          onClick={() => {
            pick(key);
          }}
        >
          {key === activeKey && <Flip id="group" className="thumb" />}
          <span className="group-name truncate" title={name}>
            {name}
          </span>
          <span className="text-right text-xs text-fg-muted">{badge}</span>
          <span className="truncate text-xs leading-4 text-fg-muted">{now ?? detail}</span>
          <span className="text-right text-xs leading-4">
            {final !== null && <Delay value={delays.delays[final]} testing={delays.testing.has(final)} />}
          </span>
        </button>
      </li>
    );
  };

  const card = (row: Row) => {
    const isCurrent = row.name === current;
    const chain = chainsByName.get(row.name);
    return (
      <NodeCard
        key={row.name}
        name={row.name}
        kind={row.kind}
        region={row.node?.region}
        facts={[
          row.node === undefined ? MEMBER_KIND_TEXT[row.kind] : protocolName(row.node.type),
          isCurrent && !manual ? '当前' : null,
          // 组现在选的是谁
          row.final !== row.name ? row.final : null,
          isAll ? (row.node?.subscriptionName ?? null) : null,
          chainText(chain),
        ].filter((x) => x !== null)}
        blocked={chain?.blocked}
        delay={delays.delays[row.final]}
        testing={delays.testing.has(row.final)}
        current={isCurrent}
        disabled={busyMember !== null}
        flipId={`node-${activeKey}`}
        onSelect={
          manual
            ? () => {
                select(row.name);
              }
            : undefined
        }
      />
    );
  };

  // 「按地区」：组和内置出站在前，接着是打开时正在用的地区，其余按各自最近的那个节点排
  const sections: { key: string; rows: Row[] }[] = [];
  if (sortBy === 'region') {
    for (const row of visible) {
      const key = row.kind === 'node' ? regionKey(row) : '';
      const section = sections.find((s) => s.key === key);
      if (section) section.rows.push(row);
      else sections.push({ key, rows: [row] });
    }
    const leading = lead?.key === activeKey ? lead.region : null;
    const rank = (key: string) => (key === '' ? 0 : key === leading ? 1 : 2);
    sections.sort((a, b) => rank(a.key) - rank(b.key));
  } else {
    // 内置出站没有延迟，自然落在最后
    sections.push({ key: '', rows: visible });
  }

  const members =
    rows.length === 0 ? (
      <p className="text-fg-muted">
        {selected?.dynamic ? '成员由内核展开，这里没有固定成员。' : '这个组没有成员。'}
      </p>
    ) : visible.length === 0 ? (
      <p className="text-fg-muted">{query.trim() === '' ? '这个地区没有节点。' : `没有符合「${query.trim()}」的节点，换个名称或地区试试。`}</p>
    ) : manual && !selectionsReady ? (
      <p className="text-fg-muted">内核未运行，或配置还没有下发，暂时不能切换。</p>
    ) : (
      <div
        role={manual ? 'radiogroup' : 'list'}
        aria-label={isAll ? '全部节点' : `${heading} 的成员`}
        className="stack"
      >
        {sections.map((section) => (
          <div key={section.key} role="presentation">
            {section.key !== '' && (
              <h3 className="h-7 text-xs text-fg-muted">
                {regionName(section.key === NO_REGION ? null : section.key)}
              </h3>
            )}
            <div role="presentation" className="node-grid">
              {section.rows.map(card)}
            </div>
          </div>
        ))}
      </div>
    );

  return (
    <>
      <h1 className="sr-only">代理</h1>
      <div className="split">
        <aside ref={listRef} aria-label="代理组" className="card group-list">
          <p className="shrink-0 truncate px-3 py-1 text-xs text-fg-muted" title={sourceDetail(routing.source)}>
            {sourceText(routing.source)}
          </p>
          <ul aria-label="代理组列表" className="flex flex-col gap-1">
            {mode === 'global' &&
              groupItem(GLOBAL_KEY, 'GLOBAL', main.current, '全局模式的出口', '全局')}
            {routing.groups.map((g) =>
              groupItem(
                groupKey(g),
                g.name,
                // 空池的组在内核里指着 REJECT，列表上要说清是池空了
                g.smartId !== null && !g.takenOver ? null : (selections[g.name] ?? null),
                g.smartId !== null && !g.takenOver
                  ? '智能组，节点池为空'
                  : `${g.smartId === null ? g.type : '智能组'}，${String(g.members.length)} 个成员`,
                g.smartId !== null ? '自建' : g.takenOver ? '智能' : null,
              ),
            )}
            {inactiveSmart.map((s) => groupItem(smartKey(s.id), s.name, null, '未生效', '自建'))}
            {routing.groups.length === 0 && inactiveSmart.length === 0 && mode !== 'global' && (
              <li className="px-3 py-1 text-fg-muted">当前配置里没有代理组。</li>
            )}
          </ul>
          <div aria-hidden className="mx-3 my-1 shrink-0 border-t border-rule" />
          <button
            type="button"
            aria-current={isAll ? 'true' : undefined}
            className="nav-item"
            onClick={() => {
              pick(ALL_KEY);
            }}
          >
            {isAll && <Flip id="group" className="thumb" />}
            <Layers aria-hidden size={16} />
            全部节点
            <span className="ml-auto text-xs font-normal">{nodes.length}</span>
          </button>
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDialog({ kind: 'edit', group: null });
            }}
          >
            <Plus aria-hidden size={16} />
            新建智能组
          </button>
        </aside>

        <section aria-label={heading} className="split-main">
          <div className="flex h-8 flex-none items-center gap-2">
            <h2 className="title min-w-0 truncate" title={heading}>
              {heading}
            </h2>
            {selected !== null && selected.name === exitName && <span className="tag tag-main">主出口</span>}
            {selected?.takenOver && (
              <span className="tag">{selected.smartId === null ? '引擎接管' : '引擎选节点'}</span>
            )}
            <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" title={subtitle}>
              {subtitle}
            </span>
            {!missing && (isAll || isGlobal || selected !== null) && (
              <SearchField
                label="搜索节点"
                placeholder="名称或地区"
                value={query}
                onChange={setQuery}
                className="min-w-32 flex-[0_1_192px]"
              />
            )}
            {pinnable && (
              <button
                type="button"
                className="icon-btn"
                aria-label={main.pinned === selected.name ? '取消主出口' : '钉为主出口'}
                title={
                  main.pinned === selected.name ? '取消主出口' : '钉为主出口：首页的出口固定用这个组'
                }
                onClick={() => {
                  main.pin(main.pinned === selected.name ? null : selected.name);
                }}
              >
                {main.pinned === selected.name ? <PinOff aria-hidden size={16} /> : <Pin aria-hidden size={16} />}
              </button>
            )}
            {!missing && (
              <button
                type="button"
                className="btn btn-main"
                disabled={testable.length === 0 || testing > 0}
                onClick={test}
              >
                {testing > 0 && <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />}
                {testing > 0
                  ? `测速中 ${String(testable.length - testing)} / ${String(testable.length)}`
                  : '测速'}
              </button>
            )}
          </div>
          {rows.length > 1 && (
            <div className="flex flex-none items-start gap-2">
              <div role="group" aria-label="按地区筛选" className="flex min-w-0 flex-1 flex-wrap gap-2">
                {regions.length > 1 &&
                  [[null, rows.length] as const, ...regions].map(([key, count]) => (
                    <button
                      key={key ?? ''}
                      type="button"
                      aria-pressed={key === activeRegion}
                      className="chip"
                      onClick={() => {
                        setRegion(key);
                      }}
                    >
                      {key === null
                        ? '全部'
                        : key === OTHER_REGIONS
                          ? '其他'
                          : regionName(key === NO_REGION ? null : key)}{' '}
                      {count}
                    </button>
                  ))}
              </div>
              <select
                aria-label="排序"
                className="input h-7 shrink-0 text-xs"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as SortBy);
                }}
              >
                <option value="region">按地区</option>
                <option value="latency">按延迟</option>
                <option value="name">按名称</option>
              </select>
            </div>
          )}
          {actionError !== null && (
            <p role="alert" className="flex items-start gap-2 text-danger">
              <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">切换失败：{actionError}</span>
            </p>
          )}
          {busyMember !== null && (
            <p role="status" className="sr-only">
              正在切换到「{busyMember}」…
            </p>
          )}
          <div className="page-scroll stack">
            {missing && <p className="text-fg-muted">这个组已经不在当前配置里。</p>}
            {smart !== null && query === '' && (
              <SmartDefinition
                smart={smart}
                onEdit={() => {
                  setDialog({ kind: 'edit', group: smart });
                }}
                onDelete={() => {
                  setDialog({ kind: 'delete', group: smart });
                }}
              />
            )}
            {selected?.dynamic && (
              <p className="text-xs text-fg-muted">
                成员由内核按 use / include-all* 动态展开，下面列出的可能不全。
              </p>
            )}
            {selected?.takenOver && query === '' && (
              // 换一个组就重建：不让上一个组的分数和切换记录多显示一瞬间
              <SmartRuntime key={selected.name} groupName={selected.name} note={takeoverNote(selected)} />
            )}
            {(isAll || isGlobal || selected !== null) && members}
          </div>
        </section>
      </div>

      {dialog?.kind === 'edit' && (
        <SmartGroupDialog
          group={dialog.group}
          nodes={nodes}
          onClose={closeDialog}
          onSaved={() => {
            closeDialog();
            reload();
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteSmartGroup
          smart={dialog.group}
          ruleCount={
            routing.overrideRules.filter((r) => r.target.kind === 'smart' && r.target.id === dialog.group.id)
              .length
          }
          onClose={closeDialog}
          onDone={() => {
            closeDialog();
            setSelectedKey(null);
            reload();
          }}
        />
      )}
    </>
  );
}

/** 智能组的定义：池怎么圈的、用哪个探测地址、什么时候切换 */
function SmartDefinition({
  smart,
  onEdit,
  onDelete,
}: {
  smart: SmartGroupView;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <section aria-label={`智能组「${smart.name}」`} className="card">
      <div className="flex items-start gap-4">
        <dl className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <dt className="text-fg-muted">节点池</dt>
          <dd>
            {smart.pool.kind === 'region'
              ? `${regionName(smart.pool.code)}的全部节点`
              : `手选的 ${String(smart.pool.nodes.length)} 个节点`}
            {smart.inConfig && `，当前可用 ${String(smart.poolSize)} 个`}
          </dd>
          <dt className="text-fg-muted">探测地址</dt>
          <dd className="truncate select-text">{smart.probeUrl ?? '跟随全局测速地址'}</dd>
          <dt className="text-fg-muted">切换</dt>
          <dd>{smart.failoverOnly ? '只在当前节点故障时切换' : '有明显更好的节点时切换'}</dd>
        </dl>
        <button type="button" className="btn" onClick={onEdit}>
          <Pencil aria-hidden size={16} />
          编辑
        </button>
        <button type="button" className="btn btn-danger" onClick={onDelete}>
          <Trash2 aria-hidden size={16} />
          删除
        </button>
      </div>
      {smart.issue !== null && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-danger">
          <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{smart.issue}</span>
        </p>
      )}
    </section>
  );
}

const regionKey = (row: Row) => row.node?.region ?? NO_REGION;

function chainText(chain: ChainView | undefined): string | null {
  if (chain === undefined || chain.nodeMissing) return null;
  if (chain.blocked !== null) return '链已拦截';
  return chain.front === null ? null : `经 ${chain.front}`;
}

function takeoverNote(group: GroupView): string {
  if (group.smartId !== null) return '引擎在池内按打分选节点，不受「接管自动选择组」开关影响';
  return group.type === 'fallback'
    ? '引擎按打分选节点，不再按成员顺序取第一个可用的；关闭接管后退回内核原生行为'
    : '引擎按打分选节点，关闭接管后退回内核原生行为';
}

function sourceText(source: RoutingSource): string {
  if (source.kind === 'airport') return `来自「${source.subscriptionName ?? '未命名订阅'}」`;
  return source.kind === 'template' ? '来自默认模板' : '还没有启用订阅';
}

function sourceDetail(source: RoutingSource): string {
  if (source.kind === 'airport') return '代理组、规则和规则集都由机场提供，只能查看；自建的智能组可以编辑';
  return source.kind === 'template'
    ? '代理组和规则按当前启用的节点自动生成，只能查看；自建的智能组可以编辑'
    : '当前配置全部直连';
}
