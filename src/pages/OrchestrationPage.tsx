import { CircleAlert, Gauge, ListChecks, RotateCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { CompileStatusBar } from '../components/CompileStatusBar';
import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useRouting } from '../hooks/useRouting';
import {
  errorMessage,
  getGroupSelections,
  selectGroupMember,
  type GroupMember,
  type GroupView,
  type Issue,
  type RoutingSource,
} from '../lib/ipc';
import { SmartRuntimePanel } from './orchestration/SmartRuntimePanel';

interface OrchestrationPageProps {
  summary: string;
  /** 组相关问题没有本地 id，定位只负责把页面切过来 */
  onLocate: (location: Issue['location']) => void;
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

export function OrchestrationPage({ summary, onLocate }: OrchestrationPageProps) {
  const { state } = useRouting();
  const status = useCompileStatus();
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [selections, setSelections] = useState<SelectionsState>({ status: 'loading' });
  const [version, setVersion] = useState(0);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const appliedAt = status?.appliedAt ?? null;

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
        <PageHeader title="代理组" summary={summary} />
        <p className="text-sm text-fg-muted">正在读取…</p>
      </>
    );
  }
  if (state.status === 'error') {
    return (
      <>
        <PageHeader title="代理组" summary={summary} />
        <p role="alert" className="text-sm text-danger">
          读取代理组失败：{state.message}
        </p>
      </>
    );
  }

  const { routing } = state;
  const selected = routing.groups.find((g) => g.name === selectedName) ?? null;
  const current =
    selected === null || selections.status !== 'ready' ? null : (selections.map[selected.name] ?? null);

  return (
    <>
      <PageHeader title="代理组" summary={summary} />
      <CompileStatusBar status={status} onLocate={onLocate} />
      <SourceNotice source={routing.source} />
      <div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <Panel title="代理组">
          {routing.groups.length === 0 ? (
            <p className="text-sm text-fg-muted">当前配置里没有代理组。</p>
          ) : (
            <ul className="-mx-2 flex flex-col gap-0.5" aria-label="代理组列表">
              {routing.groups.map((group) => {
                const active = group.name === selectedName;
                return (
                  <li key={group.name}>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        setSelectedName(group.name);
                        setActionError(null);
                      }}
                      className={[
                        'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left',
                        'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                        active ? 'bg-accent-soft text-accent' : 'hover:bg-surface-2',
                      ].join(' ')}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium">{group.name}</span>
                        {group.takenOver && (
                          <span className="ml-auto shrink-0 rounded bg-surface-2 px-1 text-xs text-fg-muted">
                            智能
                          </span>
                        )}
                      </span>
                      <span className="truncate text-xs text-fg-muted">
                        {group.type} · {group.members.length} 个成员
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <div className="flex min-w-0 flex-col gap-4">
          {selected === null ? (
            <Panel title="详情">
              <p className="text-sm text-fg-muted">从左侧选择一个代理组。</p>
            </Panel>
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
    </>
  );
}

function SourceNotice({ source }: { source: RoutingSource }) {
  const text =
    source.kind === 'airport'
      ? `底来自机场「${source.subscriptionName ?? '未命名订阅'}」：代理组、规则和规则集都由机场提供，只能查看。`
      : source.kind === 'template'
        ? '底由默认模板生成：代理组和规则按当前启用的节点自动生成，只能查看。'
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
  // 只有底里没被接管的 select 组能手动切换；自动组和动态组由内核自己选成员
  const selectable = group.type === 'select' && !group.takenOver;

  return (
    <Panel
      title={group.name}
      actions={
        group.takenOver ? (
          <span className="flex items-center gap-1 rounded bg-surface-2 px-1.5 text-xs text-fg-muted">
            <Gauge aria-hidden size={13} />
            由 FluxGate 引擎接管
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-fg-muted">类型</dt>
          <dd className="font-mono text-xs">{group.type}</dd>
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
            {group.type === 'fallback'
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
                        checked ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-surface-2',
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
                {member.name === current && <span className="shrink-0 text-xs text-accent">当前</span>}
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
