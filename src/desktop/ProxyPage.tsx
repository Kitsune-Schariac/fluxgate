import { CircleAlert, Layers, Pencil, Pin, PinOff, Plus, RotateCw, Trash2, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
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
import { matchNode } from '../lib/nodes';
import { regionName } from '../lib/subscription';
import { DeleteSmartGroup } from '../pages/proxy/DeleteSmartGroup';
import { SmartGroupDialog } from '../pages/proxy/SmartGroupDialog';
import { Flip } from './Flip';
import { SmartRuntime } from './SmartRuntime';
import { Delay, Region, SearchField } from './ui';

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

type SortBy = 'region' | 'latency' | 'name';

const SORT_OPTIONS: readonly SegmentOption<SortBy>[] = [
  { value: 'region', label: '按地区' },
  { value: 'latency', label: '按延迟' },
  { value: 'name', label: '按名称' },
];

const MEMBER_KIND_TEXT: Record<GroupMember['kind'], string> = { node: '节点', group: '组', builtin: '出站' };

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

/** 代理：左边选组，右边挑节点。节点名下面那条线就是延迟，越短越近 */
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
  const listRef = useRef<HTMLElement>(null);

  // 已经在这一页时又从命令面板打开了别的组：页面不会重新挂载，要跟着换选中项
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusKey !== null) setSelectedKey(focusKey);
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
          <p className="px-1 text-fg-muted">正在读取…</p>
        ) : (
          <p role="alert" className="px-1 text-danger">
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
  const visible = rows
    .filter((r) => matchNode(query, r.name, r.node?.region ?? null))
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
  const pinnable = selected !== null && selected.smartId === null && selected.type === 'select';
  const missing = !isAll && !isGlobal && selected === null && smart === null;

  const pick = (key: string) => {
    setSelectedKey(key);
    setActionError(null);
    setQuery('');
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
          <Region code={final === null ? null : nodesByName.get(final)?.region} />
          <span className="truncate font-semibold" title={name}>
            {name}
          </span>
          <span className="text-right text-xs text-fg-muted">{badge}</span>
          <span className="truncate text-xs text-fg-muted">{now ?? detail}</span>
          <span className="text-right text-xs">
            {final !== null && <Delay value={delays.delays[final]} testing={delays.testing.has(final)} />}
          </span>
        </button>
      </li>
    );
  };

  const card = (row: Row) => {
    const isCurrent = row.name === current;
    const chain = chainsByName.get(row.name);
    const delay = delays.delays[row.final];
    const type = row.node?.type ?? MEMBER_KIND_TEXT[row.kind];
    const facts = [
      isCurrent && !manual ? '当前' : null,
      type,
      isAll ? (row.node?.subscriptionName ?? null) : null,
      chainText(chain),
    ].filter((x) => x !== null);
    const body = (
      <>
        <span className="node-name truncate" title={row.name}>
          {row.name}
        </span>
        <span className="text-right">
          {row.kind === 'builtin' ? null : (
            <Delay value={delay} testing={delays.testing.has(row.final)} />
          )}
        </span>
        <span aria-hidden className="dist">
          {typeof delay === 'number' && (
            <i className={delay >= 250 ? 'far' : ''} style={{ width: `${Math.min(100, delay / 3)}%` }} />
          )}
        </span>
        <span
          className={[
            'max-w-36 truncate text-right text-xs',
            chain?.blocked ? 'text-danger' : 'text-fg-muted',
          ].join(' ')}
          title={chain?.blocked ?? facts.join(' · ')}
        >
          {facts.join(' · ')}
        </span>
      </>
    );
    return manual ? (
      <button
        key={row.name}
        type="button"
        role="radio"
        aria-checked={isCurrent}
        disabled={busyMember !== null}
        className="node"
        onClick={() => {
          if (!isCurrent) select(row.name);
        }}
      >
        {body}
      </button>
    ) : (
      <div
        key={row.name}
        role="listitem"
        className={['node select-text', isCurrent ? 'node-current' : ''].join(' ')}
      >
        {body}
      </div>
    );
  };

  // 「按地区」：组和内置出站在前，地区之间按各自最近的那个节点排
  const sections: { key: string; region: string | null; rows: Row[] }[] = [];
  if (sortBy === 'region') {
    for (const row of visible) {
      const key = row.kind === 'node' ? (row.node?.region ?? '--') : '';
      const section = sections.find((s) => s.key === key);
      if (section) section.rows.push(row);
      else sections.push({ key, region: row.node?.region ?? null, rows: [row] });
    }
    sections.sort((a, b) => Number(b.key === '') - Number(a.key === ''));
  } else {
    // 内置出站没有延迟，自然落在最后
    sections.push({ key: 'all', region: null, rows: visible });
  }

  const members =
    rows.length === 0 ? (
      <p className="px-1 text-fg-muted">
        {selected?.dynamic ? '成员由内核展开，这里没有固定成员。' : '这个组没有成员。'}
      </p>
    ) : visible.length === 0 ? (
      <p className="px-1 text-fg-muted">没有符合「{query.trim()}」的节点，换个名称或地区试试。</p>
    ) : manual && !selectionsReady ? (
      <p className="px-1 text-fg-muted">内核未运行，或配置还没有下发，暂时不能切换。</p>
    ) : (
      <div
        role={manual ? 'radiogroup' : 'list'}
        aria-label={isAll ? '全部节点' : `${heading} 的成员`}
        className="stack"
      >
        {sections.map((section) => {
          const nearest = delays.delays[section.rows[0]?.final ?? ''];
          return (
            <div key={section.key} role="presentation">
              {section.key !== 'all' && section.key !== '' && (
                <div className="flex items-center gap-2 px-1 pt-1 pb-2">
                  <Region code={section.region} />
                  <h3 className="font-semibold">{regionName(section.region)}</h3>
                  <span className="text-xs text-fg-muted">
                    {section.rows.length} 个{typeof nearest === 'number' && `，最近 ${String(nearest)} ms`}
                  </span>
                </div>
              )}
              <div role="presentation" className="node-grid">
                {section.rows.map(card)}
              </div>
            </div>
          );
        })}
      </div>
    );

  return (
    <>
      <h1 className="sr-only">代理</h1>
      <div className="split">
        <aside ref={listRef} aria-label="代理组" className="card group-list">
          <p className="px-2.5 pt-1 pb-1 text-xs text-fg-muted" title={sourceDetail(routing.source)}>
            {sourceText(routing.source)}
          </p>
          <ul aria-label="代理组列表" className="flex flex-col gap-0.5">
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
              <li className="px-2.5 py-1 text-fg-muted">当前配置里没有代理组。</li>
            )}
          </ul>
          <div aria-hidden className="mx-2.5 my-1.5 border-t border-line" />
          <button
            type="button"
            aria-current={isAll ? 'true' : undefined}
            className="nav-item px-2.5"
            onClick={() => {
              pick(ALL_KEY);
            }}
          >
            {isAll && <Flip id="group" className="thumb bg-accent-soft shadow-none" />}
            <Layers aria-hidden size={16} />
            全部节点
            <span className="ml-auto text-xs font-normal">{nodes.length}</span>
          </button>
          <button
            type="button"
            className="nav-item px-2.5"
            onClick={() => {
              setDialog({ kind: 'edit', group: null });
            }}
          >
            <Plus aria-hidden size={16} />
            新建智能组
          </button>
        </aside>

        <section aria-label={heading} className="split-main">
          <div className="bar">
            <h2 className="title min-w-0 truncate" title={heading}>
              {heading}
            </h2>
            {selected !== null && selected.name === exitName && <span className="tag">主出口</span>}
            {selected?.takenOver && (
              <span className="tag">{selected.smartId === null ? '引擎接管' : '引擎选节点'}</span>
            )}
            <span className="truncate text-xs text-fg-muted">{subtitle}</span>
            <span className="flex-1" />
            {pinnable && (
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  main.pin(main.pinned === selected.name ? null : selected.name);
                }}
              >
                {main.pinned === selected.name ? (
                  <PinOff aria-hidden size={16} />
                ) : (
                  <Pin aria-hidden size={16} />
                )}
                {main.pinned === selected.name ? '取消主出口' : '钉为主出口'}
              </button>
            )}
            {!missing && (
              <button
                type="button"
                className="btn"
                disabled={testable.length === 0 || testing > 0}
                onClick={test}
              >
                {testing > 0 ? (
                  <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />
                ) : (
                  <Zap aria-hidden size={16} />
                )}
                {testing > 0
                  ? `测速中 ${String(testable.length - testing)} / ${String(testable.length)}`
                  : '测速'}
              </button>
            )}
          </div>
          {(isAll || isGlobal || selected !== null) && (
            <div className="bar">
              <SearchField
                label="搜索节点"
                placeholder="名称或地区"
                value={query}
                onChange={setQuery}
                className="-ml-1 flex-[0_1_240px]"
              />
              <span className="flex-1" />
              <span id="proxy-sort" className="sr-only">
                排序
              </span>
              <SegmentedControl
                labelledBy="proxy-sort"
                options={SORT_OPTIONS}
                value={sortBy}
                onChange={setSortBy}
              />
            </div>
          )}
          {actionError !== null && (
            <p role="alert" className="flex items-start gap-2 px-1 text-danger">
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
            {missing && <p className="px-1 text-fg-muted">这个组已经不在当前配置里。</p>}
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
              <p className="px-1 text-xs text-fg-muted">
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
