import { ArrowDownUp, ChevronDown, Layers, Link2, Pin, PinOff, Plus, RotateCw } from 'lucide-react';
import { useRef, useState } from 'react';

import { HeaderActions } from '../components/HeaderActions';
import { Modal } from '../components/Modal';
import { GroupList, Members, SmartDefinition, SwitchStatus } from '../components/ProxyParts';
import { Delay, SearchField } from '../components/ui';
import { useBackStack } from '../hooks/useBackStack';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import { ALL_KEY, CHAIN_KEY, focusKeyOf, useProxyGroups, type SortBy } from '../hooks/useProxyGroups';
import { useRouting } from '../hooks/useRouting';
import type { CoreMode, GroupView, Issue, RoutingSource, SmartGroupView } from '../lib/ipc';
import { followSelection } from '../lib/mainExit';
import { reducedMotion } from '../lib/motion';
import { ChainPanel } from './proxy/ChainPanel';
import { DeleteSmartGroup } from './proxy/DeleteSmartGroup';
import { SmartGroupDialog } from './proxy/SmartGroupDialog';
import { SmartRuntimePanel } from './proxy/SmartRuntimePanel';

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

/** 代理：上面是当前组，点它从底部弹出组列表；下面直接是节点 */
export function ProxyPage({
  focus,
  openGroup = null,
  mode,
  delays,
  main,
}: {
  /** 从提醒里定位过来的问题 */
  focus: Issue['location'] | null;
  /** 从首页等处「打开某个组」：按组名选中（`GLOBAL` 表示全局组） */
  openGroup?: string | null;
  mode: CoreMode;
  delays: DelaysController;
  main: MainExitController;
}) {
  const { state, reload } = useRouting();
  const view = useProxyGroups({ focusKey: focusKeyOf(focus, openGroup), state, mode, delays, main });
  const [choosing, setChoosing] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const { back } = useBackStack();

  if (state.status === 'loading') return <p className="text-fg-muted">正在读取…</p>;
  if (state.status === 'error') {
    return (
      <p role="alert" className="text-danger">
        读取代理组失败：{state.message}
      </p>
    );
  }

  const { routing, nodes } = state;
  const { selected, smart } = view;
  const now = view.current;
  const final = now === null ? null : followSelection(main.selections, now);

  // 换了组或地区，列表就是另一份了，从头看
  const toTop = () => {
    const pane = barRef.current?.closest('.pane');
    if (pane) pane.scrollTop = 0;
  };
  const pick = (key: string) => {
    view.open(key);
    toTop();
    // 走返回键那条路关弹层，历史里才不会多留一条，下次按返回不会空按
    back();
  };
  const closeDialog = () => {
    setDialog(null);
  };

  return (
    <>
      {view.hasMembers && (
        <HeaderActions>
          <button
            type="button"
            className="btn btn-main fade-in"
            disabled={view.testable === 0 || view.testing > 0}
            onClick={view.test}
          >
            {view.testing > 0 && <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />}
            {view.testing > 0
              ? `测速中 ${String(view.testable - view.testing)} / ${String(view.testable)}`
              : '测速'}
          </button>
        </HeaderActions>
      )}

      {/* 当前组、搜索、地区钉在上面，几百个节点滚到哪都能换 */}
      <div ref={barRef} className="sticky -top-2 z-10 -mx-4 -mt-2 flex flex-col gap-2 bg-canvas px-4 pt-2 pb-1">
        <div className="card flex items-center gap-1 p-0 pr-2">
          <button
            type="button"
            aria-haspopup="dialog"
            className="flex h-15 min-w-0 flex-1 items-center gap-3 pl-4 text-left"
            onClick={() => {
              setChoosing(true);
            }}
          >
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="truncate font-semibold">{view.heading}</span>
                {view.isExit && <span className="tag tag-main">主出口</span>}
                {selected?.takenOver && (
                  <span className="tag">{selected.smartId === null ? '引擎接管' : '引擎选节点'}</span>
                )}
              </span>
              <span className="block truncate text-xs leading-4 text-fg-muted">{now ?? view.subtitle}</span>
            </span>
            {final !== null && (
              <span className="text-xs">
                <Delay value={delays.delays[final]} testing={delays.testing.has(final)} />
              </span>
            )}
            <span className="sr-only">，换代理组</span>
            <ChevronDown aria-hidden size={16} className="mr-2 shrink-0 text-fg-muted" />
          </button>
          {selected !== null && view.pinnable && (
            <button
              type="button"
              className="icon-btn"
              aria-label={main.pinned === selected.name ? '取消主出口' : '钉为主出口'}
              onClick={() => {
                main.pin(main.pinned === selected.name ? null : selected.name);
              }}
            >
              {main.pinned === selected.name ? <PinOff aria-hidden size={20} /> : <Pin aria-hidden size={20} />}
            </button>
          )}
        </div>
        {view.total > 1 && (
          <>
            <div className="flex items-center">
              <SearchField
                label="搜索节点"
                placeholder="名称或地区"
                value={view.query}
                onChange={view.setQuery}
                className="flex-1"
              />
              {/* 图标下面垫着系统下拉框：点开是系统的选项弹窗，不用自己画菜单 */}
              <label className="icon-btn relative -mr-2 ml-1 has-focus-visible:outline-2 has-focus-visible:outline-accent-line">
                <ArrowDownUp aria-hidden size={20} />
                <select
                  aria-label="排序"
                  className="absolute inset-0 opacity-0"
                  value={view.sortBy}
                  onChange={(e) => {
                    view.setSortBy(e.target.value as SortBy);
                  }}
                >
                  <option value="region">按地区</option>
                  <option value="latency">按延迟</option>
                  <option value="name">按名称</option>
                </select>
              </label>
            </div>
            {view.regions.length > 0 && (
              <div
                role="group"
                aria-label="按地区筛选"
                data-scroll-x
                className="relative -mx-4 flex gap-2 overflow-x-auto px-4 py-1 [scrollbar-width:none]"
              >
                {view.regions.map(({ key, label, count }) => (
                  <button
                    key={key ?? ''}
                    type="button"
                    aria-pressed={key === view.region}
                    className="chip"
                    onClick={(e) => {
                      view.setRegion(key);
                      toTop();
                      // 点到边上的胶囊就把它带到中间，旁边的也露出来
                      const chip = e.currentTarget;
                      const row = chip.parentElement;
                      if (typeof row?.scrollTo !== 'function') return;
                      row.scrollTo({
                        left: chip.offsetLeft - (row.clientWidth - chip.offsetWidth) / 2,
                        behavior: reducedMotion() ? 'auto' : 'smooth',
                      });
                    }}
                  >
                    {label} {count}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div className="flex flex-col gap-3 pt-2">
        <SwitchStatus view={view} />
        {view.missing && <p className="text-fg-muted">这个组已经不在当前配置里。</p>}
        {view.isChain && (
          <ChainPanel chains={routing.chains} nodes={nodes} groups={routing.groups} onChanged={reload} />
        )}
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
        {selected?.takenOver && <p className="text-xs text-fg-muted">{takeoverNote(selected)}</p>}
        {view.hasMembers && <Members view={view} delays={delays} />}
        {selected?.takenOver && (
          // 换一个组就重建运行状态面板：不让上一个组的分数和切换记录多显示一瞬间
          <SmartRuntimePanel key={selected.name} groupName={selected.name} />
        )}
      </div>

      {choosing && (
        <Modal
          title="代理组"
          busy={false}
          onClose={() => {
            setChoosing(false);
          }}
        >
          <p className="pb-2 text-xs text-fg-muted">{sourceText(routing.source)}</p>
          <div className="-mx-2">
            <GroupList view={view} selections={main.selections} delays={delays} onPick={pick} />
            <div aria-hidden className="mx-3 my-1 border-t border-rule" />
            {[
              { key: ALL_KEY, icon: Layers, name: '全部节点', note: `${String(nodes.length)} 个` },
              {
                key: CHAIN_KEY,
                icon: Link2,
                name: '链式代理',
                note: routing.chains.length === 0 ? '未设置' : `${String(routing.chains.length)} 条`,
              },
            ].map(({ key, icon: Icon, name, note }) => (
              <button
                key={key}
                type="button"
                aria-current={key === view.activeKey ? 'true' : undefined}
                className="flex h-11 w-full items-center gap-3 rounded-md px-3 text-left aria-[current]:bg-accent-soft aria-[current]:text-accent-text"
                onClick={() => {
                  pick(key);
                }}
              >
                <Icon aria-hidden size={16} className="shrink-0" />
                {name}
                <span className="ml-auto text-xs text-fg-muted">{note}</span>
              </button>
            ))}
            {/* 新建框叠在组列表上面：存完回到列表，正好看到新的组 */}
            <button
              type="button"
              className="flex h-11 w-full items-center gap-3 rounded-md px-3 text-left"
              onClick={() => {
                setDialog({ kind: 'edit', group: null });
              }}
            >
              <Plus aria-hidden size={16} className="shrink-0" />
              新建智能组
            </button>
          </div>
        </Modal>
      )}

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
            routing.overrideRules.filter((r) => r.target.kind === 'smart' && r.target.id === dialog.group.id).length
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
  if (group.smartId !== null) return '这个智能组由引擎在池内按打分选节点，不受「接管自动组」开关影响。';
  return group.type === 'fallback'
    ? '这个 fallback 组由引擎按打分选节点，不再按成员顺序取第一个可用的；关闭接管后退回内核原生行为。'
    : '这个自动选择组由引擎按打分选节点，关闭接管后退回内核原生行为。';
}

function sourceText(source: RoutingSource): string {
  if (source.kind === 'airport') {
    return `底来自机场「${source.subscriptionName ?? '未命名订阅'}」：代理组、规则和规则集都由机场提供，只能查看；自建的智能组可以编辑。`;
  }
  return source.kind === 'template'
    ? '底由默认模板生成：代理组和规则按当前启用的节点自动生成，只能查看；自建的智能组可以编辑。'
    : '还没有启用任何订阅，当前配置全部直连。';
}
