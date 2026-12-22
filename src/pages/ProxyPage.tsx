import {
  Check,
  CircleAlert,
  Gauge,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCw,
  Search,
  Trash2,
  Zap,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { LatencyDot } from '../components/LatencyDot';
import { useMobileNav } from '../components/MobileNav';
import { RegionBadge } from '../components/RegionBadge';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Flip } from '../desktop/Flip';
import { useBackStack } from '../hooks/useBackStack';
import type { DelaysController } from '../hooks/useDelays';
import { useListMotion } from '../hooks/useListMotion';
import type { MainExitController } from '../hooks/useMainExit';
import { useRouting, type RoutingState } from '../hooks/useRouting';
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
import { compareByLatency, type Delays } from '../lib/latency';
import { BUTTON, BUTTON_TALL, INPUT } from '../lib/styles';
import { regionName } from '../lib/subscription';
import { ChainPanel } from './proxy/ChainPanel';
import { DeleteSmartGroup } from './proxy/DeleteSmartGroup';
import { SmartGroupDialog } from './proxy/SmartGroupDialog';
import { SmartRuntimePanel } from './proxy/SmartRuntimePanel';

interface ProxyPageProps {
  /** 从状态栏定位过来的问题。底的组没有本地 id，只有智能组的问题能定位到具体的组 */
  focus: Issue['location'] | null;
  /** 从首页等处「打开某个组」：按组名选中（`GLOBAL` 表示全局组） */
  openGroup?: string | null;
  mode: CoreMode;
  delays: DelaysController;
  main: MainExitController;
}

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

type SortBy = 'latency' | 'name';

const SORT_OPTIONS: readonly SegmentOption<SortBy>[] = [
  { value: 'latency', label: '按延迟' },
  { value: 'name', label: '按名称' },
];

// 列表里的选中项。底的组按名字、智能组按 id：撞名的智能组和底里那个组同名，只按名字分不开。
// 三个伪项：内核内置的 GLOBAL（只在全局模式下列出）、「全部节点」和链式代理面板
const ALL_KEY = 'all';
const GLOBAL_KEY = 'global';
const CHAIN_KEY = 'chain';

function groupKey(group: GroupView): string {
  return group.smartId === null ? `g:${group.name}` : smartKey(group.smartId);
}

function smartKey(id: number): string {
  return `s:${String(id)}`;
}

/** 一行成员需要的全部信息：组成员、GLOBAL 成员、「全部节点」都整理成这个形状 */
interface Row {
  name: string;
  kind: GroupMember['kind'];
  node: Node | undefined;
}

export function ProxyPage({ focus, openGroup = null, mode, delays, main }: ProxyPageProps) {
  const { state, reload } = useRouting();
  const toast = useToast();
  // 按名字打开时还不知道它是底的组还是智能组，先记成 n:名字，读到 routing 后再对上
  // 手机没有单独的链式页，链式问题定位到代理页的链式伪组
  const focusKey =
    focus?.kind === 'chain'
      ? CHAIN_KEY
      : focus?.kind === 'group' && focus.id !== null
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
  const [sortBy, setSortBy] = useState<SortBy>('latency');
  // 测速时结果一个个到：排序先按开始那一刻的延迟定住，测完再一次性重排，手指下的行不会跑掉
  const [sortDelays, setSortDelays] = useState<Delays | null>(null);
  const searchId = useId();
  const sortLabelId = useId();
  const { push, clear } = useBackStack();
  const { go, setDetail } = useMobileNav();

  // 手机上组列表和成员是两级：进了二级页就压一层历史，系统返回键回到组列表（design §5 代理）
  const detailOpen = selectedKey !== null;
  useEffect(() => {
    if (!detailOpen) return;
    push(() => {
      go('pop', () => {
        setSelectedKey(null);
        setActionError(null);
        setQuery('');
      });
    });
  }, [detailOpen, push, go]);

  // 已经在这一页时又点了一次「定位」：页面不会重新挂载，要跟着新的定位换选中项
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusKey !== null) setSelectedKey(focusKey);
  }

  const nodesByName = useMemo(() => {
    const map = new Map<string, Node>();
    if (state.status === 'ready') for (const n of state.nodes) map.set(n.name, n);
    return map;
  }, [state]);

  // 成员行上的链标记：节点名 → 它的链
  const chainsByName = useMemo(() => {
    const map = new Map<string, ChainView>();
    if (state.status === 'ready') for (const c of state.routing.chains) map.set(c.nodeName, c);
    return map;
  }, [state]);

  // 二级页的标题放在外壳顶栏。要在切页过渡量位置之前就位，所以用 layout effect
  const detailTitle = selectedKey === null ? null : titleOf(selectedKey, state);
  useLayoutEffect(() => {
    setDetail(detailTitle);
    return () => {
      setDetail(null);
    };
  }, [detailTitle, setDetail]);

  if (state.status === 'loading') return <p className="text-sm text-fg-muted">正在读取…</p>;
  if (state.status === 'error') {
    return (
      <p role="alert" className="text-sm text-danger">
        读取代理组失败：{state.message}
      </p>
    );
  }

  const { routing, nodes } = state;
  const selections = main.selections;
  const selectionsReady = Object.keys(selections).length > 0;
  const showGlobal = mode === 'global';
  // 没进配置的智能组（重名，或还没有启用任何订阅）不在 groups 里，单独列在后面，否则没有地方编辑和删除它
  const inactiveSmart = routing.smartGroups.filter((s) => !s.inConfig);
  const exitName = main.exit?.kind === 'group' ? main.exit.name : null;
  const byName = selectedKey?.startsWith('n:') ? selectedKey.slice(2) : null;
  const selected =
    routing.groups.find((g) => groupKey(g) === selectedKey || g.name === byName) ?? null;
  const selectedSmart =
    routing.smartGroups.find(
      (s) => smartKey(s.id) === selectedKey || (byName !== null && s.id === selected?.smartId),
    ) ?? null;
  const activeKey = selected !== null ? groupKey(selected) : selectedKey;

  const select = (group: string, member: string) => {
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

  const rowsOf = (members: readonly { name: string; kind: GroupMember['kind'] }[]): Row[] =>
    members.map((m) => ({ ...m, node: m.kind === 'node' ? nodesByName.get(m.name) : undefined }));

  // 当前右栏展示哪些成员
  const rows: Row[] =
    activeKey === ALL_KEY
      ? nodes.map((n) => ({ name: n.name, kind: 'node', node: n }))
      : activeKey === GLOBAL_KEY
        ? main.globalMembers.map((name) => ({
            name,
            kind: nodesByName.has(name)
              ? 'node'
              : routing.groups.some((g) => g.name === name)
                ? 'group'
                : 'builtin',
            node: nodesByName.get(name),
          }))
        : selected !== null
          ? rowsOf(selected.members)
          : [];
  const q = query.trim().toLowerCase();
  const visible = rows
    .filter(
      (r) =>
        q === '' ||
        r.name.toLowerCase().includes(q) ||
        (r.node?.region !== null &&
          r.node?.region !== undefined &&
          (r.node.region.toLowerCase() === q || regionName(r.node.region).includes(q))),
    )
    .sort((a, b) =>
      sortBy === 'name'
        ? a.name.localeCompare(b.name, 'zh-CN')
        : // 组和内置出站没有延迟，排在节点后面；它们之间保持名字顺序
          Number(a.kind !== 'node') - Number(b.kind !== 'node') ||
          compareByLatency(sortDelays ?? delays.delays, a.name, b.name),
    );
  const testable = visible.filter((r) => r.kind === 'node').map((r) => r.name);
  const testingCount = testable.filter((n) => delays.testing.has(n)).length;

  const test = () => {
    setSortDelays(delays.delays);
    delays
      .test(testable)
      .catch((e: unknown) => {
        toast.show(errorMessage(e), { tone: 'error' });
      })
      .finally(() => {
        setSortDelays(null);
      });
  };
  const closeDialog = () => {
    setDialog(null);
  };
  const pick = (key: string) => {
    go('push', () => {
      setSelectedKey(key);
      setActionError(null);
      setQuery('');
    });
  };

  const listItem = (
    key: string,
    name: string,
    detail: string,
    badge: string | null,
    dot: string | null,
  ) => (
    <li key={key}>
      <button
        type="button"
        aria-current={key === activeKey ? 'true' : undefined}
        onClick={() => {
          pick(key);
        }}
        className={[
          'flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left',
          'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
          key === activeKey ? 'bg-accent-soft' : 'hover:bg-surface-2',
        ].join(' ')}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span data-nav-title className="truncate text-sm font-semibold">
            {name}
          </span>
          {badge !== null && (
            <span className="ml-auto shrink-0 text-xs text-fg-muted">{badge}</span>
          )}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-fg-muted">
          {dot !== null && (
            <LatencyDot delay={delays.delays[dot]} testing={delays.testing.has(dot)} dotOnly />
          )}
          <span className="truncate">{detail}</span>
        </span>
      </button>
    </li>
  );

  const allNodesItem = listItem(
    ALL_KEY,
    '全部节点',
    `${String(nodes.length)} 个，来自启用的订阅`,
    null,
    null,
  );
  const chainItem = listItem(
    CHAIN_KEY,
    '链式代理',
    routing.chains.length === 0 ? '未设置' : `${String(routing.chains.length)} 条链`,
    null,
    null,
  );

  // 组列表就是标签页本身，「链式代理」入口在最上面（design §5 代理）
  const groupList = (
    <section
      aria-label="代理组"
      className="flex w-full flex-col rounded-xl bg-surface p-2 shadow-sm"
    >
      <ul aria-label="链式代理入口">{chainItem}</ul>
      {routing.groups.length === 0 && inactiveSmart.length === 0 && !showGlobal ? (
        <p className="p-2 text-sm text-fg-muted">当前配置里没有代理组。</p>
      ) : (
        <ul className="flex flex-col gap-0.5" aria-label="代理组列表">
          {showGlobal &&
            listItem(GLOBAL_KEY, 'GLOBAL', main.current ?? '全局模式的出口', '全局', main.current)}
          {routing.groups.map((group) => {
            const current = selections[group.name] ?? null;
            const detail =
              group.smartId !== null && !group.takenOver
                ? '智能组 · 节点池为空'
                : (current ??
                  (group.smartId !== null
                    ? `智能组 · ${String(group.members.length)} 个节点`
                    : `${group.type} · ${String(group.members.length)} 个成员`));
            const badge = group.smartId !== null ? '自建' : group.takenOver ? '智能' : null;
            return listItem(groupKey(group), group.name, detail, badge, current);
          })}
          {inactiveSmart.map((smart) =>
            listItem(smartKey(smart.id), smart.name, '智能组 · 未生效', '自建', null),
          )}
        </ul>
      )}
      <div className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1">
        <ul aria-label="节点库">
          {allNodesItem}
        </ul>
        <button
          type="button"
          className="flex h-11 items-center gap-2 rounded-lg px-2.5 text-sm text-fg-muted outline-none hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => {
            setDialog({ kind: 'edit', group: null });
          }}
        >
          <Plus aria-hidden size={15} />
          新建智能组
        </button>
      </div>
    </section>
  );

  const members = (
    <MemberList
      // 换组就重建：不同组的同名节点不该互相滑来滑去
      key={activeKey}
      label={
        activeKey === ALL_KEY
          ? '全部节点'
          : `${activeKey === GLOBAL_KEY ? 'GLOBAL' : (selected?.name ?? '')} 的成员`
      }
      rows={visible}
      total={rows.length}
      query={query}
      current={
        activeKey === GLOBAL_KEY
          ? main.current
          : selected !== null
            ? (selections[selected.name] ?? null)
            : null
      }
      selectable={
        activeKey === GLOBAL_KEY
          ? selectionsReady
          : selected !== null &&
            selected.type === 'select' &&
            !selected.takenOver &&
            selected.smartId === null &&
            selectionsReady
      }
      blockedReason={
        selected !== null &&
        selected.type === 'select' &&
        !selected.takenOver &&
        selected.smartId === null &&
        !selectionsReady
          ? '内核未运行，或配置还没有下发，暂时不能切换。'
          : null
      }
      emptyText={
        selected?.dynamic ? '成员由内核展开，这里没有固定成员。' : '这个组没有成员。'
      }
      chains={chainsByName}
      busy={busyMember !== null}
      delays={delays}
      onSelect={(member) => {
        select(activeKey === GLOBAL_KEY ? 'GLOBAL' : (selected?.name ?? ''), member);
      }}
    />
  );

  const memberNotes = (
    <>
      {selected?.dynamic && (
        <p className="flex items-start gap-1.5 text-xs text-fg-muted">
          <ListChecks aria-hidden size={13} className="mt-0.5 shrink-0" />
          成员由内核按 use / include-all* 动态展开，下面列出的可能不全。
        </p>
      )}
      {selected?.takenOver && (
        <p className="text-xs text-fg-muted">
          {selected.smartId !== null
            ? '这个智能组由引擎在池内按打分选节点，不受「接管自动组」开关影响。'
            : selected.type === 'fallback'
              ? '这个 fallback 组由引擎按打分选节点，不再按成员顺序取第一个可用的；关闭接管后退回内核原生行为。'
              : '这个自动选择组由引擎按打分选节点，关闭接管后退回内核原生行为。'}
        </p>
      )}
    </>
  );

  const switchMessages = (
    <>
      {actionError !== null && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">切换失败：{actionError}</span>
        </p>
      )}
      {busyMember !== null && (
        <p className="flex items-center gap-1.5 text-xs text-fg-muted" role="status">
          <RotateCw aria-hidden size={13} className="motion-safe:animate-spin" />
          正在切换到「{busyMember}」…
        </p>
      )}
    </>
  );

  const detail = (
    <>
      {/* 选中智能组时先定义面板；链式面板下 selectedSmart 恒为 null，不影响 */}
      {selectedSmart !== null && (
        <SmartDefinition
          smart={selectedSmart}
          onEdit={() => {
            setDialog({ kind: 'edit', group: selectedSmart });
          }}
          onDelete={() => {
            setDialog({ kind: 'delete', group: selectedSmart });
          }}
        />
      )}
      {activeKey === CHAIN_KEY ? (
        <ChainPanel
          chains={routing.chains}
          nodes={nodes}
          groups={routing.groups}
          onChanged={reload}
        />
      ) : activeKey === null ||
        (selected === null &&
          activeKey !== ALL_KEY &&
          activeKey !== GLOBAL_KEY) ? (
        selectedSmart === null && (
          <section className="rounded-xl bg-surface p-5 text-sm text-fg-muted shadow-sm">
            这个组已经不在当前配置里。
          </section>
        )
      ) : (
        <section
          aria-label={activeKey === ALL_KEY ? '全部节点' : activeKey === GLOBAL_KEY ? 'GLOBAL' : selected?.name}
          className="flex flex-col gap-3 rounded-xl bg-surface p-4 shadow-sm"
        >
          <header className="flex flex-wrap items-start gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                {selected !== null && selected.name === exitName && (
                  <span className="rounded-md bg-accent px-1.5 text-xs leading-5 font-semibold text-accent-fg">
                    首页出口
                  </span>
                )}
                {selected?.takenOver && (
                  <span className="flex items-center gap-1 rounded-md bg-surface-2 px-1.5 text-xs leading-5 text-fg-muted">
                    <Gauge aria-hidden size={13} />
                    {selected.smartId === null ? '由 FluxGate 引擎接管' : '由 FluxGate 引擎选节点'}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-fg-muted">
                {activeKey === ALL_KEY
                  ? '启用的订阅里的全部节点，只能查看和测速'
                  : activeKey === GLOBAL_KEY
                    ? '全局模式下所有流量都走这个组'
                    : selected === null
                      ? ''
                      : `${selected.smartId === null ? selected.type : '智能组'} · ${String(selected.members.length)} 个成员`}
              </p>
            </div>
            {selected !== null && selected.smartId === null && selected.type === 'select' && (
              <PinButton group={selected.name} main={main} />
            )}
          </header>

          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={searchId}
              className="relative w-full"
            >
              <span className="sr-only">搜索节点</span>
              <Search
                aria-hidden
                size={14}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted"
              />
              <input
                id={searchId}
                type="search"
                placeholder="名称或地区，例如 日本"
                className={[INPUT, 'pl-8'].join(' ')}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                }}
              />
            </label>
            <span id={sortLabelId} className="sr-only">
              排序
            </span>
            <SegmentedControl
              labelledBy={sortLabelId}
              options={SORT_OPTIONS}
              value={sortBy}
              compact
              onChange={setSortBy}
            />
            <button
              type="button"
              className={BUTTON_TALL}
              disabled={testable.length === 0 || testingCount > 0}
              onClick={test}
            >
              {testingCount > 0 ? (
                <RotateCw aria-hidden size={14} className="motion-safe:animate-spin" />
              ) : (
                <Zap aria-hidden size={14} />
              )}
              {testingCount > 0
                ? `测速中 ${String(testable.length - testingCount)} / ${String(testable.length)}`
                : '测速'}
            </button>
          </div>

          {memberNotes}

          {members}

          {switchMessages}
        </section>
      )}

      {selected !== null && selected.takenOver && (
        // 换一个组就重建运行状态面板：不让上一个组的分数和切换记录多显示一瞬间
        <SmartRuntimePanel key={selected.name} groupName={selected.name} />
      )}
    </>
  );

  return (
    <>
      {selectedKey === null && <SourceNotice source={routing.source} />}
      <div className="flex flex-col gap-3">{selectedKey === null ? groupList : detail}</div>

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
            routing.overrideRules.filter(
              (r) => r.target.kind === 'smart' && r.target.id === dialog.group.id,
            ).length
          }
          onClose={closeDialog}
          onDone={() => {
            closeDialog();
            // 这次不是按返回退出去的：作废那一层，下次返回键不会空按一次
            clear();
            go('pop', () => {
              setSelectedKey(null);
            });
            reload();
          }}
        />
      )}
    </>
  );
}

/** 二级页标题：按选中项取组名。组已经不在配置里时按名字打开的还能显示名字 */
function titleOf(key: string, state: RoutingState): string {
  if (key === ALL_KEY) return '全部节点';
  if (key === GLOBAL_KEY) return 'GLOBAL';
  if (key === CHAIN_KEY) return '链式代理';
  if (key.startsWith('n:') || key.startsWith('g:')) return key.slice(2);
  const smart =
    state.status === 'ready' ? state.routing.smartGroups.find((s) => smartKey(s.id) === key) : undefined;
  return smart?.name ?? '代理组';
}

/** 组成员列表。可切换的组是单选（radiogroup），其余只读 */
function MemberList({
  label,
  rows,
  total,
  query,
  current,
  selectable,
  blockedReason,
  emptyText,
  chains,
  busy,
  delays,
  onSelect,
}: {
  label: string;
  rows: readonly Row[];
  total: number;
  query: string;
  current: string | null;
  selectable: boolean;
  blockedReason: string | null;
  emptyText: string;
  chains: ReadonlyMap<string, ChainView>;
  busy: boolean;
  delays: DelaysController;
  onSelect: (member: string) => void;
}) {
  const radioRef = useRef<HTMLDivElement>(null);
  const plainRef = useRef<HTMLUListElement>(null);
  useListMotion(selectable ? radioRef : plainRef, rows.map((r) => r.name).join('\n'));

  if (total === 0) return <p className="text-sm text-fg-muted">{emptyText}</p>;
  if (rows.length === 0) return <p className="text-sm text-fg-muted">没有符合「{query}」的成员。</p>;
  if (blockedReason !== null) return <p className="text-sm text-fg-muted">{blockedReason}</p>;

  // 不放协议和订阅：360px 宽度下五列会挤出横向滚动。列表不自己限高：手机上只留页面这一层滚动
  const grid = 'grid grid-cols-[1rem_2.25rem_minmax(0,1fr)_4rem] items-center gap-2';
  const cells = (row: Row, isCurrent: boolean) => (
    <>
      <span className="flex text-accent-text">
        {isCurrent && <Check aria-hidden size={15} strokeWidth={2.4} className="fade-in" />}
      </span>
      <RegionBadge region={row.node?.region ?? null} />
      <span className={['truncate', isCurrent ? 'font-semibold' : ''].join(' ')}>
        {row.name}
        <ChainMark chain={chains.get(row.name)} />
        {isCurrent && !selectable && <span className="ml-2 text-xs text-accent-text">当前</span>}
      </span>
      <span className="text-right text-xs">
        {row.kind === 'node' ? (
          <LatencyDot delay={delays.delays[row.name]} testing={delays.testing.has(row.name)} />
        ) : (
          <span className="text-fg-muted">—</span>
        )}
      </span>
    </>
  );

  const box = 'relative flex flex-col gap-0.5';
  if (selectable) {
    return (
      <div ref={radioRef} role="radiogroup" aria-label={label} className={box}>
        {rows.map((row) => {
          const checked = row.name === current;
          return (
            <button
              key={row.name}
              data-motion-key={row.name}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={busy}
              onClick={() => {
                if (!checked) onSelect(row.name);
              }}
              className={[
                grid,
                'relative isolate min-h-11 shrink-0 rounded-lg px-2 text-left text-sm outline-none',
                'focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 motion-safe:transition-colors',
                checked ? '' : 'hover:bg-surface-2',
              ].join(' ')}
            >
              {checked && (
                <Flip
                  id="proxy-member"
                  duration={360}
                  className="absolute inset-0 -z-1 rounded-lg bg-accent-soft"
                />
              )}
              {cells(row, checked)}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <ul ref={plainRef} aria-label={label} className={box}>
      {rows.map((row) => (
        <li
          key={row.name}
          data-motion-key={row.name}
          className={[grid, 'min-h-11 shrink-0 rounded-lg px-2 text-sm select-text'].join(' ')}
        >
          {cells(row, row.name === current)}
        </li>
      ))}
    </ul>
  );
}

/** 成员行上的链标记：生效的写「经 XX」，被拦截的换警示色。原因放 title，不占行宽 */
function ChainMark({ chain }: { chain: ChainView | undefined }) {
  if (chain === undefined || chain.nodeMissing) return null;
  if (chain.blocked !== null) {
    return (
      <span title={chain.blocked} className="ml-2 text-xs font-normal text-danger">
        已拦截
      </span>
    );
  }
  if (chain.front === null) return null;
  return (
    <span
      title={`流量先经「${chain.front}」再从这个节点出去`}
      className="ml-2 inline-block max-w-32 truncate align-bottom text-xs font-normal text-fg-muted"
    >
      经 {chain.front}
    </span>
  );
}

function PinButton({ group, main }: { group: string; main: MainExitController }) {
  const pinned = main.pinned === group;
  return (
    <button
      type="button"
      className={[BUTTON_TALL, 'ml-auto'].join(' ')}
      aria-pressed={pinned}
      onClick={() => {
        main.pin(pinned ? null : group);
      }}
    >
      {pinned ? <PinOff aria-hidden size={14} /> : <Pin aria-hidden size={14} />}
      {pinned ? '取消钉选' : '钉为主出口'}
    </button>
  );
}

/** 智能组的定义：池怎么圈的、用哪个探测地址、什么时候切换，以及编辑和删除入口 */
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
    <section
      aria-labelledby={`smart-${String(smart.id)}`}
      className="flex flex-col gap-3 rounded-xl bg-surface p-4 shadow-sm"
    >
      <header className="flex flex-wrap items-center gap-2">
        <h2 id={`smart-${String(smart.id)}`} className="text-base font-semibold">
          智能组「{smart.name}」
        </h2>
        <span className="flex-1" />
        <button type="button" className={BUTTON} onClick={onEdit}>
          <Pencil aria-hidden size={14} />
          编辑
        </button>
        <button type="button" className={BUTTON} onClick={onDelete}>
          <Trash2 aria-hidden size={14} />
          删除
        </button>
      </header>
      {smart.issue !== null && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{smart.issue}</span>
        </p>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">节点池</dt>
        <dd className="min-w-0">
          {smart.pool.kind === 'region'
            ? `${regionName(smart.pool.code)}的全部节点`
            : `手选的 ${String(smart.pool.nodes.length)} 个节点`}
          {smart.inConfig && `，当前可用 ${String(smart.poolSize)} 个`}
        </dd>
        <dt className="text-fg-muted">探测地址</dt>
        <dd className="min-w-0 truncate select-text">{smart.probeUrl ?? '跟随全局测速地址'}</dd>
        <dt className="text-fg-muted">切换</dt>
        <dd>{smart.failoverOnly ? '只在当前节点故障时切换' : '有明显更好的节点时切换'}</dd>
      </dl>
    </section>
  );
}

function SourceNotice({ source }: { source: RoutingSource }) {
  const text =
    source.kind === 'airport'
      ? `底来自机场「${source.subscriptionName ?? '未命名订阅'}」：代理组、规则和规则集都由机场提供，只能查看；自建的智能组可以编辑。`
      : source.kind === 'template'
        ? '底由默认模板生成：代理组和规则按当前启用的节点自动生成，只能查看；自建的智能组可以编辑。'
        : '还没有启用任何订阅，当前配置全部直连。';
  return <p className="mb-4 text-sm text-fg-muted">{text}</p>;
}
