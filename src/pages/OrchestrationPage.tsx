import { CircleAlert, Gauge, ListChecks, Pencil, Plus, RotateCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { DialogActions, Modal } from '../components/Modal';
import { Panel } from '../components/Panel';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useRouting } from '../hooks/useRouting';
import {
  deleteSmartGroup,
  errorMessage,
  getGroupSelections,
  selectGroupMember,
  type GroupMember,
  type GroupView,
  type Issue,
  type RoutingSource,
  type SmartGroupView,
} from '../lib/ipc';
import { BUTTON } from '../lib/styles';
import { regionName } from '../lib/subscription';
import { SmartGroupDialog } from './orchestration/SmartGroupDialog';
import { SmartRuntimePanel } from './orchestration/SmartRuntimePanel';

interface OrchestrationPageProps {
  /** 从状态条定位过来的问题。底的组没有本地 id，只有智能组的问题能定位到具体的组 */
  focus: Issue['location'] | null;
  /** 从首页等处「打开某个组」：按组名选中 */
  openGroup?: string | null;
}

type DialogState =
  | { kind: 'edit'; group: SmartGroupView | null }
  | { kind: 'delete'; group: SmartGroupView }
  | null;

/** 列表里的选中项。底的组按名字、智能组按 id：撞名的智能组和底里那个组同名，只按名字分不开 */
function groupKey(group: GroupView): string {
  return group.smartId === null ? `g:${group.name}` : smartKey(group.smartId);
}

function smartKey(id: number): string {
  return `s:${String(id)}`;
}

const MEMBER_KIND_TEXT: Record<GroupMember['kind'], string> = {
  node: '节点',
  group: '组',
  builtin: '出站',
};

type SelectionsState =
  | { status: 'loading' }
  | { status: 'ready'; map: Record<string, string> }
  | { status: 'error'; message: string };

export function OrchestrationPage({ focus, openGroup = null }: OrchestrationPageProps) {
  const { state, reload } = useRouting();
  const status = useCompileStatus();
  // 按名字打开时还不知道它是底的组还是智能组，先记成 n:名字，读到 routing 后再对上
  const focusKey =
    focus?.kind === 'group' && focus.id !== null
      ? smartKey(focus.id)
      : openGroup !== null
        ? `n:${openGroup}`
        : null;
  const [selectedKey, setSelectedKey] = useState<string | null>(focusKey);
  const [seenFocus, setSeenFocus] = useState(focusKey);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [selections, setSelections] = useState<SelectionsState>({ status: 'loading' });
  const [version, setVersion] = useState(0);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const appliedAt = status?.appliedAt ?? null;

  // 已经在这一页时又点了一次「定位」：页面不会重新挂载，要跟着新的定位换选中项
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusKey !== null) setSelectedKey(focusKey);
  }

  // 配置每下发一次就重读当前选中：新组、改名后的组要等内核重新加载才认识
  useEffect(() => {
    let cancelled = false;
    getGroupSelections()
      .then((map) => {
        if (!cancelled) setSelections({ status: 'ready', map });
      })
      .catch((e: unknown) => {
        if (!cancelled) setSelections({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [appliedAt, version]);

  if (state.status === 'loading') {
    return (
      <>
        <p className="text-sm text-fg-muted">正在读取…</p>
      </>
    );
  }
  if (state.status === 'error') {
    return (
      <>
        <p role="alert" className="text-sm text-danger">
          读取代理组失败：{state.message}
        </p>
      </>
    );
  }

  const { routing, nodes } = state;
  const byName = selectedKey?.startsWith('n:') ? selectedKey.slice(2) : null;
  const selected =
    routing.groups.find((g) => groupKey(g) === selectedKey || g.name === byName) ?? null;
  const selectedSmart =
    routing.smartGroups.find(
      (s) => smartKey(s.id) === selectedKey || (byName !== null && s.id === selected?.smartId),
    ) ?? null;
  const activeKey = selected !== null ? groupKey(selected) : selectedKey;
  // 没进配置的智能组（重名，或还没有启用任何订阅）不在 groups 里，单独列在后面，否则没有地方编辑和删除它
  const inactiveSmart = routing.smartGroups.filter((s) => !s.inConfig);
  const current =
    selected === null || selections.status !== 'ready' ? null : (selections.map[selected.name] ?? null);
  const closeDialog = () => {
    setDialog(null);
  };

  return (
    <>
      <SourceNotice source={routing.source} />
      <div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <Panel
          title="代理组"
          actions={
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setDialog({ kind: 'edit', group: null });
              }}
            >
              <Plus aria-hidden size={15} />
              新建智能组
            </button>
          }
        >
          {routing.groups.length === 0 && inactiveSmart.length === 0 ? (
            <p className="text-sm text-fg-muted">当前配置里没有代理组。</p>
          ) : (
            <ul className="-mx-2 flex flex-col gap-0.5" aria-label="代理组列表">
              {routing.groups.map((group) => {
                const key = groupKey(group);
                const active = key === activeKey;
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        setSelectedKey(key);
                        setActionError(null);
                      }}
                      className={[
                        'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left',
                        'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                        active ? 'bg-accent-soft text-accent-text' : 'hover:bg-surface-2',
                      ].join(' ')}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium">{group.name}</span>
                        {(group.takenOver || group.smartId !== null) && (
                          <span className="ml-auto shrink-0 rounded bg-surface-2 px-1 text-xs text-fg-muted">
                            {group.smartId !== null ? '自建' : '智能'}
                          </span>
                        )}
                      </span>
                      <span className="truncate text-xs text-fg-muted">
                        {group.smartId === null
                          ? `${group.type} · ${String(group.members.length)} 个成员`
                          : group.takenOver
                            ? `智能组 · ${String(group.members.length)} 个节点`
                            : '智能组 · 节点池为空'}
                      </span>
                    </button>
                  </li>
                );
              })}
              {inactiveSmart.map((smart) => {
                const key = smartKey(smart.id);
                const active = key === activeKey;
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        setSelectedKey(key);
                        setActionError(null);
                      }}
                      className={[
                        'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left',
                        'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                        active ? 'bg-accent-soft text-accent-text' : 'hover:bg-surface-2',
                      ].join(' ')}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium">{smart.name}</span>
                        <span className="ml-auto shrink-0 rounded bg-surface-2 px-1 text-xs text-fg-muted">
                          自建
                        </span>
                      </span>
                      <span className="truncate text-xs text-fg-muted">智能组 · 未生效</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <div className="flex min-w-0 flex-col gap-4">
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
          {selected === null ? (
            selectedSmart === null && (
              <Panel title="详情">
                <p className="text-sm text-fg-muted">从左侧选择一个代理组。</p>
              </Panel>
            )
          ) : (
            <GroupDetail
              group={selected}
              current={current}
              selections={selections}
              busyMember={busyMember}
              actionError={actionError}
              onSelect={(member) => {
                setBusyMember(member);
                setActionError(null);
                selectGroupMember(selected.name, member)
                  .then(() => {
                    setBusyMember(null);
                    setVersion((v) => v + 1);
                  })
                  .catch((e: unknown) => {
                    setBusyMember(null);
                    setActionError(errorMessage(e));
                  });
              }}
            />
          )}
          {selected !== null && selected.takenOver && (
            // 换一个组就重建运行状态面板：不让上一个组的分数和切换记录多显示一瞬间
            <SmartRuntimePanel key={selected.name} groupName={selected.name} />
          )}
        </div>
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
            routing.overrideRules.filter(
              (r) => r.target.kind === 'smart' && r.target.id === dialog.group.id,
            ).length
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
    <Panel
      title={`智能组「${smart.name}」`}
      actions={
        <>
          <button type="button" className={BUTTON} onClick={onEdit}>
            <Pencil aria-hidden size={14} />
            编辑
          </button>
          <button type="button" className={BUTTON} onClick={onDelete}>
            <Trash2 aria-hidden size={14} />
            删除
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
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
      </div>
    </Panel>
  );
}

function DeleteSmartGroup({
  smart,
  ruleCount,
  onClose,
  onDone,
}: {
  smart: SmartGroupView;
  ruleCount: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="删除智能组" busy={busy} onClose={onClose}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          deleteSmartGroup(smart.id)
            .then(onDone)
            .catch((err: unknown) => {
              setBusy(false);
              setError(errorMessage(err));
            });
        }}
      >
        <p className="text-sm">
          删除智能组「{smart.name}」？
          {ruleCount > 0 && `有 ${String(ruleCount)} 条覆盖规则指向它，删除后这些规则会失效。`}
          选中了它的代理组会回到各自的第一个成员。
        </p>
        <DialogActions busy={busy} busyText="正在删除" submitText="删除" error={error} onClose={onClose} danger />
      </form>
    </Modal>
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

function GroupDetail({
  group,
  current,
  selections,
  busyMember,
  actionError,
  onSelect,
}: {
  group: GroupView;
  current: string | null;
  selections: SelectionsState;
  busyMember: string | null;
  actionError: string | null;
  onSelect: (member: string) => void;
}) {
  // 只有底里没被接管的 select 组能手动切换；自动组和动态组由内核自己选成员，智能组由引擎选（池空时成员只有 REJECT）
  const selectable = group.type === 'select' && !group.takenOver && group.smartId === null;

  return (
    <Panel
      title={group.name}
      actions={
        group.takenOver ? (
          <span className="flex items-center gap-1 rounded bg-surface-2 px-1.5 text-xs text-fg-muted">
            <Gauge aria-hidden size={13} />
            {group.smartId === null ? '由 FluxGate 引擎接管' : '由 FluxGate 引擎选节点'}
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-fg-muted">类型</dt>
          <dd className="font-mono text-xs">{group.smartId === null ? group.type : '智能组'}</dd>
          <dt className="text-fg-muted">成员</dt>
          <dd>{group.members.length} 个</dd>
          <dt className="text-fg-muted">当前选中</dt>
          <dd className="min-w-0 truncate select-text">{current ?? '—'}</dd>
        </dl>

        {group.dynamic && (
          <p className="flex items-start gap-1.5 text-xs text-fg-muted">
            <ListChecks aria-hidden size={13} className="mt-0.5 shrink-0" />
            成员由内核按 use / include-all* 动态展开，下面列出的可能不全。
          </p>
        )}

        {group.takenOver ? (
          <p className="text-xs text-fg-muted">
            {group.smartId !== null
              ? '这个智能组由引擎在池内按打分选节点，不受「接管自动组」开关影响。'
              : group.type === 'fallback'
                ? '这个 fallback 组由引擎按打分选节点，不再按成员顺序取第一个可用的；关闭接管后退回内核原生行为。'
                : '这个自动选择组由引擎按打分选节点，关闭接管后退回内核原生行为。'}
          </p>
        ) : group.members.length === 0 ? (
          <p className="text-sm text-fg-muted">
            {group.dynamic ? '成员由内核展开，这里没有固定成员。' : '这个组没有成员。'}
          </p>
        ) : selectable ? (
          <div className="flex flex-col gap-1">
            {selections.status === 'error' ? (
              <p role="alert" className="text-sm text-danger">
                读取当前选择失败：{selections.message}
              </p>
            ) : selections.status !== 'ready' || Object.keys(selections.map).length === 0 ? (
              <p className="text-sm text-fg-muted">内核未运行，或配置还没有下发，暂时不能切换。</p>
            ) : (
              // 成员可能很多：限高滚动，内边距给焦点环留位置
              <div
                role="radiogroup"
                aria-label={`${group.name} 的成员`}
                className="-m-1 flex max-h-96 flex-col gap-0.5 overflow-y-auto p-1"
              >
                {group.members.map((member) => {
                  const checked = member.name === current;
                  return (
                    <button
                      key={member.name}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={busyMember !== null}
                      onClick={() => {
                        if (!checked) onSelect(member.name);
                      }}
                      className={[
                        'flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none',
                        'focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 motion-safe:transition-colors',
                        checked ? 'bg-accent-soft font-medium text-accent-text' : 'hover:bg-surface-2',
                      ].join(' ')}
                    >
                      <span
                        aria-hidden
                        className={[
                          'size-3 shrink-0 rounded-full border',
                          checked ? 'border-accent bg-accent' : 'border-fg-muted',
                        ].join(' ')}
                      />
                      <span className="min-w-0 flex-1 truncate">{member.name}</span>
                      <span className="shrink-0 text-xs text-fg-muted">
                        {MEMBER_KIND_TEXT[member.kind]}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <ul aria-label={`${group.name} 的成员`} className="-mx-2 flex flex-col gap-0.5">
            {group.members.map((member) => (
              <li
                key={member.name}
                className="flex h-8 items-center gap-2 rounded-md px-2 text-sm"
              >
                <span
                  aria-hidden
                  className={[
                    'size-3 shrink-0 rounded-full border',
                    member.name === current ? 'border-accent bg-accent' : 'border-fg-muted',
                  ].join(' ')}
                />
                <span className="min-w-0 flex-1 truncate select-text">{member.name}</span>
                {member.name === current && <span className="shrink-0 text-xs text-accent-text">当前</span>}
                <span className="shrink-0 text-xs text-fg-muted">
                  {MEMBER_KIND_TEXT[member.kind]}
                </span>
              </li>
            ))}
          </ul>
        )}

        {actionError !== null && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
            <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">切换失败：{actionError}</span>
          </p>
        )}
        {selectable && busyMember !== null && (
          <p className="flex items-center gap-1.5 text-xs text-fg-muted" role="status">
            <RotateCw aria-hidden size={13} className="motion-safe:animate-spin" />
            正在切换到「{busyMember}」…
          </p>
        )}
      </div>
    </Panel>
  );
}
