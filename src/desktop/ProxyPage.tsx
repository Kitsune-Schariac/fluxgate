import { Layers, Pin, PinOff, Plus, RotateCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Flip } from '../components/Flip';
import { GroupList, Members, SmartDefinition, SwitchStatus } from '../components/ProxyParts';
import { SearchField } from '../components/ui';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import { ALL_KEY, focusKeyOf, useProxyGroups, type SortBy } from '../hooks/useProxyGroups';
import type { RoutingController } from '../hooks/useRouting';
import type { CoreMode, GroupView, Issue, RoutingSource, SmartGroupView } from '../lib/ipc';
import { DeleteSmartGroup } from '../pages/proxy/DeleteSmartGroup';
import { SmartGroupDialog } from '../pages/proxy/SmartGroupDialog';
import { SmartRuntime } from './SmartRuntime';

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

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
  const view = useProxyGroups({ focusKey: focusKeyOf(focus, openGroup), state, mode, delays, main });
  const [dialog, setDialog] = useState<DialogState>(null);
  const listRef = useRef<HTMLElement>(null);

  // 从首页、命令面板跳过来时，选中的组可能在列表的可视区外面
  const ready = state.status === 'ready';
  useEffect(() => {
    const el = listRef.current?.querySelector('[aria-current="true"]');
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [view.activeKey, ready]);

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
  const { selected, smart, heading, subtitle, isAll, missing } = view;
  const closeDialog = () => {
    setDialog(null);
  };

  return (
    <>
      <h1 className="sr-only">代理</h1>
      <div className="split">
        <aside ref={listRef} aria-label="代理组" className="card group-list">
          <p className="shrink-0 truncate px-3 py-1 text-xs text-fg-muted" title={sourceDetail(routing.source)}>
            {sourceText(routing.source)}
          </p>
          <GroupList view={view} selections={main.selections} delays={delays} onPick={view.open} />
          <div aria-hidden className="mx-3 my-1 shrink-0 border-t border-rule" />
          <button
            type="button"
            aria-current={isAll ? 'true' : undefined}
            className="nav-item"
            onClick={() => {
              view.open(ALL_KEY);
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
            {view.isExit && <span className="tag tag-main">主出口</span>}
            {selected?.takenOver && (
              <span className="tag">{selected.smartId === null ? '引擎接管' : '引擎选节点'}</span>
            )}
            <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" title={subtitle}>
              {subtitle}
            </span>
            {view.hasMembers && (
              <SearchField
                label="搜索节点"
                placeholder="名称或地区"
                value={view.query}
                onChange={view.setQuery}
                className="min-w-32 flex-[0_1_192px]"
              />
            )}
            {selected !== null && view.pinnable && (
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
                disabled={view.testable === 0 || view.testing > 0}
                onClick={view.test}
              >
                {view.testing > 0 && <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />}
                {view.testing > 0
                  ? `测速中 ${String(view.testable - view.testing)} / ${String(view.testable)}`
                  : '测速'}
              </button>
            )}
          </div>
          {view.total > 1 && (
            <div className="flex flex-none items-start gap-2">
              <div role="group" aria-label="按地区筛选" className="flex min-w-0 flex-1 flex-wrap gap-2">
                {view.regions.map(({ key, label, count }) => (
                  <button
                    key={key ?? ''}
                    type="button"
                    aria-pressed={key === view.region}
                    className="chip"
                    onClick={() => {
                      view.setRegion(key);
                    }}
                  >
                    {label} {count}
                  </button>
                ))}
              </div>
              <select
                aria-label="排序"
                className="input h-7 shrink-0 text-xs"
                value={view.sortBy}
                onChange={(e) => {
                  view.setSortBy(e.target.value as SortBy);
                }}
              >
                <option value="region">按地区</option>
                <option value="latency">按延迟</option>
                <option value="name">按名称</option>
              </select>
            </div>
          )}
          <SwitchStatus view={view} />
          <div className="page-scroll stack">
            {missing && <p className="text-fg-muted">这个组已经不在当前配置里。</p>}
            {smart !== null && view.query === '' && (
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
            {selected?.takenOver && view.query === '' && (
              // 换一个组就重建：不让上一个组的分数和切换记录多显示一瞬间
              <SmartRuntime key={selected.name} groupName={selected.name} note={takeoverNote(selected)} />
            )}
            {view.hasMembers && <Members view={view} delays={delays} />}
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
            view.open(null);
            reload();
          }}
        />
      )}
    </>
  );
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
