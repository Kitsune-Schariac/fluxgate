import {
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Gauge,
  ListChecks,
  Plus,
  RotateCw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode, type SyntheticEvent } from 'react';

import { CompileStatusBar } from '../components/CompileStatusBar';
import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import { Switch } from '../components/Switch';
import { Panel } from '../components/Panel';
import { SmartRuntimePanel } from './orchestration/SmartRuntimePanel';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useOrchestration } from '../hooks/useOrchestration';
import {
  createGroup,
  deleteGroup,
  errorMessage,
  getGroupSelections,
  moveGroup,
  previewPool,
  selectGroupMember,
  updateGroup,
  validateScore,
  type CompileStatus,
  type Group,
  type GroupDef,
  type Issue,
  type ManualDef,
  type Member,
  type Node,
  type Orchestration,
  type SmartDef,
  type Subscription,
} from '../lib/ipc';
import {
  defaultManualDef,
  defaultSmartDef,
  memberKernelName,
  memberLabel,
  moveItem,
  nodesBySubscription,
  SCORE_VARIABLES,
} from '../lib/orchestration';
import { BUTTON, CONTROL, INPUT, PRIMARY_BUTTON } from '../lib/styles';
import { regionName } from '../lib/subscription';

interface OrchestrationPageProps {
  summary: string;
  /** 从状态条「定位」过来时要选中的组 */
  focus: Issue['location'] | null;
  onLocate: (location: Issue['location']) => void;
}

/** 右栏正在编辑的对象：已有的组，或新建某一类 */
type Selection = { kind: 'group'; id: number } | { kind: 'new'; def: GroupDef['kind'] } | null;

const ICON_BUTTON = [
  'flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted outline-none',
  'hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-40 motion-safe:transition-colors',
].join(' ');

export function OrchestrationPage({ summary, focus, onLocate }: OrchestrationPageProps) {
  const { state, reload } = useOrchestration();
  const status = useCompileStatus();
  const [selection, setSelection] = useState<Selection>(
    focus?.kind === 'group' && focus.id !== null ? { kind: 'group', id: focus.id } : null,
  );
  const [error, setError] = useState<string | null>(null);

  // 状态条在本页点「定位」时 focus 会换成新对象：在渲染期间跟着改选中项（React 推荐的「随 props 调整状态」写法）
  const [prevFocus, setPrevFocus] = useState(focus);
  if (focus !== prevFocus) {
    setPrevFocus(focus);
    if (focus?.kind === 'group' && focus.id !== null) setSelection({ kind: 'group', id: focus.id });
  }

  const issuesByGroup = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of status?.state === 'invalid' ? status.issues : []) {
      if (issue.location.kind !== 'group' || issue.location.id === null) continue;
      map.set(issue.location.id, [...(map.get(issue.location.id) ?? []), issue.message]);
    }
    return map;
  }, [status]);

  if (state.status === 'loading') {
    return (
      <>
        <PageHeader title="编排" summary={summary} />
        <p className="text-sm text-fg-muted">正在读取…</p>
      </>
    );
  }
  if (state.status === 'error') {
    return (
      <>
        <PageHeader title="编排" summary={summary} />
        <p role="alert" className="text-sm text-danger">
          读取编排失败：{state.message}
        </p>
      </>
    );
  }

  const { model, nodes, subscriptions } = state;
  const editing =
    selection?.kind === 'group' ? model.groups.find((g) => g.id === selection.id) : undefined;

  const move = (id: number, delta: -1 | 1) => {
    setError(null);
    moveGroup(id, delta)
      .then(reload)
      .catch((e: unknown) => {
        setError(errorMessage(e));
      });
  };

  return (
    <>
      <PageHeader title="编排" summary={summary} />
      <CompileStatusBar status={status} onLocate={onLocate} />
      <div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <Panel
          title="组"
          actions={
            <>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  setSelection({ kind: 'new', def: 'smart' });
                }}
              >
                <Plus aria-hidden size={15} />
                智能组
              </button>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  setSelection({ kind: 'new', def: 'manual' });
                }}
              >
                <Plus aria-hidden size={15} />
                手动组
              </button>
            </>
          }
        >
          {model.groups.length === 0 ? (
            <p className="text-sm text-fg-muted">还没有组。智能组按条件自动筛选节点，手动组由你挑选成员。</p>
          ) : (
            <ul className="-mx-2 flex flex-col gap-0.5" aria-label="组列表">
              {model.groups.map((g, index) => {
                const active = selection?.kind === 'group' && selection.id === g.id;
                const Icon = g.definition.kind === 'smart' ? Gauge : ListChecks;
                return (
                  <li key={g.id} className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        setSelection({ kind: 'group', id: g.id });
                      }}
                      className={[
                        'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm outline-none',
                        'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                        active ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-surface-2',
                      ].join(' ')}
                    >
                      <Icon aria-hidden size={15} className="shrink-0" />
                      <span className="truncate">{g.name}</span>
                      {issuesByGroup.has(g.id) && (
                        <CircleAlert aria-label="有问题" size={14} className="ml-auto shrink-0 text-danger" />
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={`上移 ${g.name}`}
                      className={ICON_BUTTON}
                      disabled={index === 0}
                      onClick={() => {
                        move(g.id, -1);
                      }}
                    >
                      <ChevronUp aria-hidden size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label={`下移 ${g.name}`}
                      className={ICON_BUTTON}
                      disabled={index === model.groups.length - 1}
                      onClick={() => {
                        move(g.id, 1);
                      }}
                    >
                      <ChevronDown aria-hidden size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {error !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {error}
            </p>
          )}
        </Panel>

        <div className="flex min-w-0 flex-col gap-4">
          {editing?.definition.kind === 'smart' && (
            <SmartRuntimePanel key={editing.id} groupId={editing.id} />
          )}
          {selection === null || (selection.kind === 'group' && editing === undefined) ? (
            <Panel title="编辑">
              <p className="text-sm text-fg-muted">从左侧选择一个组，或新建一个。</p>
            </Panel>
          ) : (
            <GroupEditor
              // 切换编辑对象时整体重建表单，不残留上一个组的草稿
              key={editing ? `g${String(editing.id)}` : `new-${selection.kind === 'new' ? selection.def : ''}`}
              group={editing ?? null}
              newKind={selection.kind === 'new' ? selection.def : 'smart'}
              model={model}
              nodes={nodes}
              subscriptions={subscriptions}
              issues={editing ? (issuesByGroup.get(editing.id) ?? []) : []}
              onSaved={(saved) => {
                setSelection({ kind: 'group', id: saved.id });
                reload();
              }}
              onDeleted={() => {
                setSelection(null);
                reload();
              }}
            />
          )}
          {editing?.definition.kind === 'manual' && (
            <SelectionPanel
              group={editing}
              members={editing.definition.members}
              nodes={nodes}
              groups={model.groups}
              status={status}
            />
          )}
        </div>
      </div>
    </>
  );
}

function GroupEditor({
  group,
  newKind,
  model,
  nodes,
  subscriptions,
  issues,
  onSaved,
  onDeleted,
}: {
  group: Group | null;
  newKind: GroupDef['kind'];
  model: Orchestration;
  nodes: Node[];
  subscriptions: Subscription[];
  issues: string[];
  onSaved: (group: Group) => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(group?.name ?? '');
  const [def, setDef] = useState<GroupDef>(
    group?.definition ?? (newKind === 'smart' ? defaultSmartDef() : defaultManualDef()),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const input = { name, definition: def };
    (group ? updateGroup(group.id, input) : createGroup(input))
      .then((saved) => {
        setBusy(false);
        onSaved(saved);
      })
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  const title = group
    ? `${def.kind === 'smart' ? '智能组' : '手动组'}「${group.name}」`
    : def.kind === 'smart'
      ? '新建智能组'
      : '新建手动组';

  return (
    <Panel
      title={title}
      actions={
        group && (
          <button
            type="button"
            className={[BUTTON, 'text-danger'].join(' ')}
            onClick={() => {
              setConfirmDelete(true);
            }}
          >
            <Trash2 aria-hidden size={15} />
            删除
          </button>
        )
      }
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {issues.length > 0 && (
          <ul role="alert" className="flex flex-col gap-1 text-xs text-danger">
            {issues.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        <Field label="名称">
          <input
            className={INPUT}
            value={name}
            maxLength={64}
            required
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        {def.kind === 'smart' ? (
          <SmartFields def={def} onChange={setDef} nodes={nodes} subscriptions={subscriptions} />
        ) : (
          <ManualFields
            def={def}
            onChange={setDef}
            nodes={nodes}
            groups={model.groups.filter((g) => g.id !== group?.id)}
          />
        )}
        {error !== null && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
            {busy ? (
              <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />
            ) : (
              <Save aria-hidden size={15} />
            )}
            {busy ? '正在保存' : '保存'}
          </button>
        </div>
      </form>
      {confirmDelete && group && (
        <DeleteGroupDialog
          group={group}
          onClose={() => {
            setConfirmDelete(false);
          }}
          onDeleted={onDeleted}
        />
      )}
    </Panel>
  );
}

function DeleteGroupDialog({
  group,
  onClose,
  onDeleted,
}: {
  group: Group;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="删除组" busy={busy} onClose={onClose}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          deleteGroup(group.id)
            .then(onDeleted)
            .catch((err: unknown) => {
              setBusy(false);
              setError(errorMessage(err));
            });
        }}
      >
        <p className="text-sm">确定删除「{group.name}」吗？被其他组、规则引用时不能删除。</p>
        <DialogActions
          busy={busy}
          busyText="正在删除"
          submitText="删除"
          error={error}
          onClose={onClose}
          danger
        />
      </form>
    </Modal>
  );
}

/** 多选标签：原生 checkbox，键盘和读屏都不用额外处理。 */
function ChipGroup<T extends string | number>({
  label,
  options,
  selected,
  onChange,
  empty,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  empty: string;
}) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <span id={labelId} className="text-sm">
        {label}
        <span className="ml-2 text-xs text-fg-muted">
          {selected.length === 0 ? '不限' : `已选 ${String(selected.length)} 项`}
        </span>
      </span>
      {options.length === 0 ? (
        <span className="text-xs text-fg-muted">{empty}</span>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => {
            const checked = selected.includes(o.value);
            return (
              <label
                key={o.value}
                className={[
                  'flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs',
                  'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent',
                  checked ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-surface-2',
                ].join(' ')}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={checked}
                  onChange={() => {
                    onChange(checked ? selected.filter((v) => v !== o.value) : [...selected, o.value]);
                  }}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (next: number) => void;
}) {
  return (
    <Field label={label} hint={`${String(min)}–${String(max)}`}>
      <input
        type="number"
        className={INPUT}
        value={value}
        min={min}
        max={max}
        onChange={(e) => {
          onChange(Number(e.target.value));
        }}
      />
    </Field>
  );
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; ids: number[] }
  | { status: 'error'; message: string };

function SmartFields({
  def,
  onChange,
  nodes,
  subscriptions,
}: {
  def: SmartDef;
  onChange: (def: SmartDef) => void;
  nodes: Node[];
  subscriptions: Subscription[];
}) {
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' });
  const [scoreError, setScoreError] = useState<string | null>(null);
  const { pool } = def;

  // 输入防抖 200ms 再预览：打正则时不用每个字符都打一次后端
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      previewPool(pool)
        .then((ids) => {
          if (!cancelled) setPreview({ status: 'ready', ids });
        })
        .catch((e: unknown) => {
          if (!cancelled) setPreview({ status: 'error', message: errorMessage(e) });
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pool, nodes]);

  // 选项从现有节点里统计；已选但当前没有节点的值也保留，免得用户的条件被悄悄丢掉
  const regionOptions = useMemo(() => {
    const codes = new Set(nodes.flatMap((n) => (n.region === null ? [] : [n.region])));
    for (const r of pool.regions) codes.add(r);
    return [...codes].sort().map((code) => ({ value: code, label: `${regionName(code)} ${code}` }));
  }, [nodes, pool.regions]);
  const typeOptions = useMemo(() => {
    const types = new Set(nodes.map((n) => n.type));
    for (const t of pool.types) types.add(t);
    return [...types].sort().map((t) => ({ value: t, label: t }));
  }, [nodes, pool.types]);

  const setPool = (patch: Partial<SmartDef['pool']>) => {
    onChange({ ...def, pool: { ...pool, ...patch } });
  };
  const hits = preview.status === 'ready' ? nodes.filter((n) => preview.ids.includes(n.id)) : [];

  return (
    <>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-xs font-medium text-fg-muted">节点池（条件之间是「并且」，同一条件内是「或者」）</legend>
        <ChipGroup
          label="订阅"
          options={subscriptions.map((s) => ({ value: s.id, label: s.enabled ? s.name : `${s.name}（已停用）` }))}
          selected={pool.subscriptions}
          onChange={(subscriptions) => {
            setPool({ subscriptions });
          }}
          empty="还没有订阅"
        />
        <ChipGroup
          label="地区"
          options={regionOptions}
          selected={pool.regions}
          onChange={(regions) => {
            setPool({ regions });
          }}
          empty="节点里没有识别出地区"
        />
        <ChipGroup
          label="协议类型"
          options={typeOptions}
          selected={pool.types}
          onChange={(types) => {
            setPool({ types });
          }}
          empty="还没有节点"
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="名称包含（正则）" hint="不区分大小写，例如 IPLC|专线">
            <input
              className={[INPUT, 'font-mono text-xs'].join(' ')}
              value={pool.nameInclude}
              onChange={(e) => {
                setPool({ nameInclude: e.target.value });
              }}
            />
          </Field>
          <Field label="名称排除（正则）" hint="例如 过期|剩余|官网">
            <input
              className={[INPUT, 'font-mono text-xs'].join(' ')}
              value={pool.nameExclude}
              onChange={(e) => {
                setPool({ nameExclude: e.target.value });
              }}
            />
          </Field>
        </div>
        <div className="rounded-md border border-line bg-canvas px-3 py-2" aria-live="polite">
          {preview.status === 'loading' && <p className="text-xs text-fg-muted">正在筛选…</p>}
          {preview.status === 'error' && (
            <p role="alert" className="text-xs text-danger">
              {preview.message}
            </p>
          )}
          {preview.status === 'ready' && (
            <>
              <p className={['text-xs', hits.length === 0 ? 'text-danger' : 'text-fg-muted'].join(' ')}>
                {hits.length === 0 ? '没有节点满足这些条件，保存后这个组会让配置无法应用' : `命中 ${String(hits.length)} 个节点`}
              </p>
              {hits.length > 0 && (
                <ul className="mt-1.5 max-h-40 overflow-y-auto text-xs" aria-label="命中的节点">
                  {hits.map((n) => (
                    <li key={n.id} className="flex gap-2 py-0.5">
                      <span className="min-w-0 flex-1 truncate">{n.name}</span>
                      <span className="shrink-0 text-fg-muted">{n.subscriptionName}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-xs font-medium text-fg-muted">打分（越小越好，由切换引擎使用）</legend>
        <Field label="打分表达式">
          <input
            className={[INPUT, 'font-mono text-xs'].join(' ')}
            value={def.score}
            aria-invalid={scoreError !== null}
            onChange={(e) => {
              setScoreError(null);
              onChange({ ...def, score: e.target.value });
            }}
            onBlur={() => {
              validateScore(def.score).catch((e: unknown) => {
                setScoreError(errorMessage(e));
              });
            }}
          />
        </Field>
        {scoreError !== null && (
          <p role="alert" className="-mt-2 text-xs text-danger">
            {scoreError}
          </p>
        )}
        <details className="text-xs text-fg-muted">
          <summary className="cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-accent">
            可用变量与函数
          </summary>
          <ul className="mt-1.5 grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
            {SCORE_VARIABLES.map((v) => (
              <li key={v.name}>
                <code className="font-mono text-fg select-text">{v.name}</code> {v.label}
              </li>
            ))}
          </ul>
          <p className="mt-1.5">
            支持 + - * / 和括号，以及 min、max、abs、sqrt、floor 等函数，例如
            <code className="ml-1 font-mono text-fg select-text">if consecutive_fails &gt; 2.0 {'{'} 99999.0 {'}'} else {'{'} latency_p50 {'}'}</code>
          </p>
        </details>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-3">
        <legend className="mb-2 text-xs font-medium text-fg-muted">探测与切换</legend>
        <div className="sm:col-span-3">
          <Field label="测速地址" hint="留空则使用全局测速地址">
            <input
              className={INPUT}
              value={def.probe.url ?? ''}
              placeholder="https://www.gstatic.com/generate_204"
              onChange={(e) => {
                onChange({ ...def, probe: { ...def.probe, url: e.target.value === '' ? null : e.target.value } });
              }}
            />
          </Field>
        </div>
        <NumberField
          label="探测间隔（秒）"
          value={def.probe.intervalSec}
          min={10}
          max={3600}
          onChange={(intervalSec) => {
            onChange({ ...def, probe: { ...def.probe, intervalSec } });
          }}
        />
        <NumberField
          label="探测超时（毫秒）"
          value={def.probe.timeoutMs}
          min={500}
          max={30000}
          onChange={(timeoutMs) => {
            onChange({ ...def, probe: { ...def.probe, timeoutMs } });
          }}
        />
        <NumberField
          label="冷却时间（秒）"
          value={def.select.cooldownSec}
          min={0}
          max={86400}
          onChange={(cooldownSec) => {
            onChange({ ...def, select: { ...def.select, cooldownSec } });
          }}
        />
        <NumberField
          label="最小改善幅度（%）"
          value={def.select.minImprovePct}
          min={0}
          max={100}
          onChange={(minImprovePct) => {
            onChange({ ...def, select: { ...def.select, minImprovePct } });
          }}
        />
        <NumberField
          label="连续失败几次立即切换"
          value={def.select.failSwitchAfter}
          min={1}
          max={20}
          onChange={(failSwitchAfter) => {
            onChange({ ...def, select: { ...def.select, failSwitchAfter } });
          }}
        />
        <div className="col-span-full flex items-center justify-between gap-4">
          <div>
            <p className="text-sm">故障切换时断开旧连接</p>
            <p className="mt-0.5 text-xs text-fg-muted">
              内核切换节点后，已建立的连接仍走旧节点；旧节点故障时断开它们，让应用重新连接。找到更优节点时的切换不会断开
            </p>
          </div>
          <Switch
            label="故障切换时断开旧连接"
            checked={def.select.disconnectOnFailover}
            onChange={(disconnectOnFailover) => {
              onChange({ ...def, select: { ...def.select, disconnectOnFailover } });
            }}
          />
        </div>
      </fieldset>
    </>
  );
}

function ManualFields({
  def,
  onChange,
  nodes,
  groups,
}: {
  def: ManualDef;
  onChange: (def: ManualDef) => void;
  nodes: Node[];
  /** 可作为成员的组（不含自己） */
  groups: Group[];
}) {
  const [adding, setAdding] = useState<Member | ''>('');
  const addId = useId();
  const members = def.members;
  const taken = new Set<string>(members);

  const setMembers = (next: Member[]) => {
    onChange({ ...def, members: next });
  };

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-2 text-xs font-medium text-fg-muted">成员（按顺序显示在选择列表里）</legend>
      {members.length === 0 ? (
        <p className="text-sm text-fg-muted">还没有成员。成员可以是节点、其他组，或直连 / 拒绝。</p>
      ) : (
        <ol className="flex flex-col gap-0.5" aria-label="成员">
          {members.map((m, index) => (
            <li key={m} className="flex items-center gap-1 rounded-md px-1 hover:bg-surface-2">
              <MemberTag member={m} />
              <span className="min-w-0 flex-1 truncate text-sm">{memberLabel(m, nodes, groups)}</span>
              <button
                type="button"
                aria-label="上移"
                className={ICON_BUTTON}
                disabled={index === 0}
                onClick={() => {
                  setMembers(moveItem(members, index, -1));
                }}
              >
                <ChevronUp aria-hidden size={15} />
              </button>
              <button
                type="button"
                aria-label="下移"
                className={ICON_BUTTON}
                disabled={index === members.length - 1}
                onClick={() => {
                  setMembers(moveItem(members, index, 1));
                }}
              >
                <ChevronDown aria-hidden size={15} />
              </button>
              <button
                type="button"
                aria-label="移除"
                className={ICON_BUTTON}
                onClick={() => {
                  setMembers(members.filter((x) => x !== m));
                }}
              >
                <X aria-hidden size={15} />
              </button>
            </li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={addId} className="text-sm">
          添加成员
        </label>
        <select
          id={addId}
          className={[CONTROL, 'min-w-0 flex-1'].join(' ')}
          value={adding}
          onChange={(e) => {
            setAdding(e.target.value as Member | '');
          }}
        >
          <option value="">选择节点或组…</option>
          <optgroup label="出站">
            {(['DIRECT', 'REJECT'] as const)
              .filter((m) => !taken.has(m))
              .map((m) => (
                <option key={m} value={m}>
                  {m === 'DIRECT' ? '直连 DIRECT' : '拒绝 REJECT'}
                </option>
              ))}
          </optgroup>
          {groups.length > 0 && (
            <optgroup label="组">
              {groups
                .filter((g) => !taken.has(`group:${String(g.id)}`))
                .map((g) => (
                  <option key={g.id} value={`group:${String(g.id)}`}>
                    {g.name}
                  </option>
                ))}
            </optgroup>
          )}
          {nodesBySubscription(nodes).map((sub) => (
            <optgroup key={sub.name} label={`节点 · ${sub.name}`}>
              {sub.nodes
                .filter((n) => !taken.has(`node:${String(n.id)}`))
                .map((n) => (
                  <option key={n.id} value={`node:${String(n.id)}`}>
                    {n.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <button
          type="button"
          className={[BUTTON, 'h-8'].join(' ')}
          disabled={adding === ''}
          onClick={() => {
            if (adding === '') return;
            setMembers([...members, adding]);
            setAdding('');
          }}
        >
          <Plus aria-hidden size={15} />
          添加
        </button>
      </div>
    </fieldset>
  );
}

function MemberTag({ member }: { member: Member }) {
  const text = member.startsWith('node:') ? '节点' : member.startsWith('group:') ? '组' : '出站';
  return (
    <span className="w-9 shrink-0 rounded bg-surface-2 px-1 text-center text-xs text-fg-muted">{text}</span>
  );
}

type SelectionsState =
  | { status: 'loading' }
  | { status: 'ready'; current: string | null }
  | { status: 'error'; message: string };

/** 手动组的当前选择：内核记着（store-selected），这里读出来并允许切换。按已保存的成员显示，而不是表单草稿。 */
function SelectionPanel({
  group,
  members,
  nodes,
  groups,
  status,
}: {
  group: Group;
  members: Member[];
  nodes: Node[];
  groups: Group[];
  status: CompileStatus | null;
}) {
  const [state, setState] = useState<SelectionsState>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const labelId = useId();
  const appliedAt = status?.appliedAt ?? null;

  // 配置每应用一次就重读：新加的成员、改过的组名要等下发后内核才认识
  useEffect(() => {
    let cancelled = false;
    getGroupSelections()
      .then((map) => {
        if (!cancelled) setState({ status: 'ready', current: map[group.name] ?? null });
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [group.name, appliedAt, version]);

  let body: ReactNode;
  if (state.status === 'loading') {
    body = <p className="text-sm text-fg-muted">正在读取…</p>;
  } else if (state.status === 'error') {
    body = (
      <p role="alert" className="text-sm text-danger">
        {state.message}
      </p>
    );
  } else if (state.current === null) {
    body = <p className="text-sm text-fg-muted">内核未运行，或这个组还没有应用到内核，暂时不能切换。</p>;
  } else {
    const current = state.current;
    body = (
      <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-0.5">
        {members.map((m) => {
          const kernelName = memberKernelName(m, nodes, groups);
          if (kernelName === null) return null;
          const selected = kernelName === current;
          return (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busy}
              onClick={() => {
                if (selected) return;
                setBusy(true);
                selectGroupMember(group.id, kernelName)
                  .then(() => {
                    setBusy(false);
                    setVersion((v) => v + 1);
                  })
                  .catch((e: unknown) => {
                    setBusy(false);
                    setState({ status: 'error', message: errorMessage(e) });
                  });
              }}
              className={[
                'flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none',
                'focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 motion-safe:transition-colors',
                selected ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-surface-2',
              ].join(' ')}
            >
              <span
                aria-hidden
                className={[
                  'size-3 shrink-0 rounded-full border',
                  selected ? 'border-accent bg-accent' : 'border-fg-muted',
                ].join(' ')}
              />
              <span className="truncate">{memberLabel(m, nodes, groups)}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <Panel title="当前选择">
      <span id={labelId} className="sr-only">
        {group.name} 当前使用的成员
      </span>
      {body}
    </Panel>
  );
}
