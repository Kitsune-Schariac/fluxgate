import { CircleCheck, Pencil, Plus, RotateCw, Search, Trash2, X, type LucideIcon } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useState,
  type SyntheticEvent,
  type ReactNode,
} from 'react';

import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { useSubscriptions } from '../hooks/useSubscriptions';
import {
  addLocalSubscription,
  addRemoteSubscription,
  deleteSubscription,
  editSubscription,
  errorMessage,
  getOrchestration,
  onDefaultTemplateApplied,
  onSubscriptionsChanged,
  refreshSubscription,
  replaceLocalContent,
  setRoutingMode,
  type CompilerSettings,
  type Node,
  type Subscription,
  type SubscriptionPatch,
  type TemplateSummary,
} from '../lib/ipc';
import { BUTTON, CONTROL, ICON_BUTTON, INPUT, PANEL_PRIMARY_BUTTON } from '../lib/styles';
import {
  expireText,
  formatBytes,
  hostOf,
  INTERVAL_OPTIONS,
  intervalText,
  regionName,
  relativeTime,
  usageOf,
} from '../lib/subscription';

interface SubscriptionsPageProps {
  summary: string;
}

type DialogState =
  | { kind: 'add' }
  | { kind: 'edit'; sub: Subscription }
  | { kind: 'delete'; sub: Subscription }
  | null;

const DEFAULT_INTERVAL_MIN = 1440;


export function SubscriptionsPage({ summary }: SubscriptionsPageProps) {
  const { state, reload } = useSubscriptions();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [template, setTemplate] = useState<TemplateSummary | null>(null);
  const [compilerSettings, setCompilerSettings] = useState<CompilerSettings | null>(null);
  const now = useNow();

  const reloadCompilerSettings = () => {
    getOrchestration()
      .then((model) => {
        setCompilerSettings(model.settings);
      })
      .catch(() => undefined);
  };

  // 第一次添加订阅时后端会自动生成默认编排。那是在别的页面才看得到的变化，这里说一声生成了什么、去哪里改
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onDefaultTemplateApplied((summary) => {
      if (!cancelled) setTemplate(summary);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      // 订阅不上只是少一条提示，不影响订阅页本身
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    reloadCompilerSettings();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onSubscriptionsChanged(() => {
      if (!cancelled) reloadCompilerSettings();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const closeDialog = () => {
    setDialog(null);
  };
  const finishDialog = () => {
    setDialog(null);
    reload();
    reloadCompilerSettings();
  };

  const refresh = (id: number) => {
    setActionError(null);
    // 失败原因已由后端写进 lastError，卡片上会显示；这里只需回读
    refreshSubscription(id).then(reload, reload);
  };

  const toggle = (sub: Subscription, enabled: boolean) => {
    setActionError(null);
    editSubscription(sub.id, { enabled }).then(reload, (e: unknown) => {
      setActionError(errorMessage(e));
    });
  };

  return (
    <>
      <PageHeader title="订阅" summary={summary} />
      {template !== null && (
        <div
          role="status"
          className="mb-4 flex items-start gap-2 rounded-lg border border-accent/40 bg-accent-soft px-4 py-2.5 text-sm"
        >
          <CircleCheck aria-hidden size={16} className="mt-0.5 shrink-0 text-accent" />
          <p className="min-w-0 flex-1">
            已生成默认编排：{template.groups} 个组、{template.rules} 条规则。国内直连，国外走「节点选择」，可以在编排页和规则页调整。
          </p>
          <button
            type="button"
            aria-label="关闭提示"
            className={ICON_BUTTON}
            onClick={() => {
              setTemplate(null);
            }}
          >
            <X aria-hidden size={15} />
          </button>
        </div>
      )}
      <div className="flex flex-col gap-4">
        {state.status === 'ready' && compilerSettings !== null && (
          <RoutingSourcePanel
            subscriptions={state.subscriptions}
            settings={compilerSettings}
            onChanged={(next) => {
              setCompilerSettings(next);
            }}
          />
        )}
        <Panel
          title="订阅"
          actions={
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setDialog({ kind: 'add' });
              }}
            >
              <Plus aria-hidden size={15} />
              添加订阅
            </button>
          }
        >
          {state.status === 'loading' && <p className="text-sm text-fg-muted">读取中…</p>}
          {state.status === 'error' && (
            <p role="alert" className="text-sm text-danger">
              读取订阅失败：{state.message}
            </p>
          )}
          {state.status === 'ready' && state.subscriptions.length === 0 && (
            <p className="text-sm text-fg-muted">
              还没有订阅。点击右上角「添加订阅」，导入订阅链接或直接粘贴分享链接。
            </p>
          )}
          {state.status === 'ready' && state.subscriptions.length > 0 && (
            <ul className="flex flex-col divide-y divide-line">
              {state.subscriptions.map((sub) => (
                <SubscriptionRow
                  key={sub.id}
                  sub={sub}
                  now={now}
                  onRefresh={() => {
                    refresh(sub.id);
                  }}
                  onToggle={(enabled) => {
                    toggle(sub, enabled);
                  }}
                  onEdit={() => {
                    setDialog({ kind: 'edit', sub });
                  }}
                  onDelete={() => {
                    setDialog({ kind: 'delete', sub });
                  }}
                />
              ))}
            </ul>
          )}
          {actionError !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {actionError}
            </p>
          )}
        </Panel>

        {state.status === 'ready' && state.subscriptions.length > 0 && (
          <NodesPanel subscriptions={state.subscriptions} nodes={state.nodes} />
        )}
      </div>

      {dialog?.kind === 'add' && <AddDialog onClose={closeDialog} onDone={finishDialog} />}
      {dialog?.kind === 'edit' && (
        <EditDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />
      )}
    </>
  );
}

/** 当前 Unix 秒，每分钟刷新一次，让「5 分钟前」「剩 N 天」跟着走。 */
function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
    }, 60_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  return now;
}

function RoutingSourcePanel({
  subscriptions,
  settings,
  onChanged,
}: {
  subscriptions: Subscription[];
  settings: CompilerSettings;
  onChanged: (settings: CompilerSettings) => void;
}) {
  const sources = subscriptions.filter((sub) => sub.hasConfig);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveSelectedId =
    selectedId !== null && sources.some((sub) => sub.id === selectedId)
      ? selectedId
      : settings.managedSubscriptionId ?? sources[0]?.id ?? null;

  if (sources.length === 0) return null;

  const managedName = sources.find((sub) => sub.id === settings.managedSubscriptionId)?.name;
  const switchMode = (mode: 'managed' | 'custom') => {
    setBusy(true);
    setError(null);
    setRoutingMode(mode, mode === 'managed' ? effectiveSelectedId : null)
      .then((next) => {
        onChanged(next);
      })
      .catch((reason: unknown) => {
        setError(errorMessage(reason));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <Panel title="配置来源">
      <div className="flex flex-col gap-3">
        {settings.routingMode === 'managed' && managedName !== undefined ? (
          <p className="text-sm text-fg-muted">
            当前使用「{managedName}」提供的规则、规则集和代理组，导入后可以直接使用。
          </p>
        ) : (
          <p className="text-sm text-fg-muted">
            当前由 FluxGate 生成规则和编排；机场完整配置仍保存在订阅里，可以随时切回。
          </p>
        )}
        {sources.length > 1 && (
          <label className="flex flex-col gap-1 text-sm">
            <span>机场主配置</span>
            <select
              className={CONTROL}
              aria-label="机场主配置"
              value={effectiveSelectedId === null ? '' : String(effectiveSelectedId)}
              disabled={busy}
              onChange={(event) => {
                setSelectedId(Number(event.target.value));
              }}
            >
              {sources.map((sub) => (
                <option key={sub.id} value={sub.id}>
                  {sub.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {settings.routingMode === 'managed' ? (
            <>
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                onClick={() => {
                  switchMode('custom');
                }}
              >
                改用 FluxGate 自定义规则
              </button>
              {sources.length > 1 && effectiveSelectedId !== settings.managedSubscriptionId && (
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => {
                    switchMode('managed');
                  }}
                >
                  使用选中的机场配置
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className={PANEL_PRIMARY_BUTTON}
              disabled={busy || effectiveSelectedId === null}
              onClick={() => {
                switchMode('managed');
              }}
            >
              使用机场规则
            </button>
          )}
          {busy && <span className="text-xs text-fg-muted">正在切换…</span>}
        </div>
        {error !== null && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
    </Panel>
  );
}

function SubscriptionRow({
  sub,
  now,
  onRefresh,
  onToggle,
  onEdit,
  onDelete,
}: {
  sub: Subscription;
  now: number;
  onRefresh: () => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const usage = usageOf(sub);
  const meta = [
    `${sub.nodeCount} 个节点`,
    sub.hasConfig ? '机场完整配置' : null,
    sub.skipped > 0 ? `跳过 ${sub.skipped} 条` : null,
    sub.filtered > 0 ? `过滤 ${sub.filtered} 条信息节点` : null,
    sub.updatedAt === null ? '尚未更新' : `更新于 ${relativeTime(sub.updatedAt, now)}`,
    sub.kind === 'remote' ? intervalText(sub.intervalMin) : null,
    sub.viaProxy ? '经代理拉取' : null,
  ].filter((part) => part !== null);

  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-2 text-sm">
            <span className={['truncate font-medium', sub.enabled ? '' : 'text-fg-muted'].join(' ')}>
              {sub.name}
            </span>
            {sub.kind === 'local' ? (
              <Badge>本地</Badge>
            ) : (
              <span className="truncate text-xs text-fg-muted">{hostOf(sub.url ?? '')}</span>
            )}
            {!sub.enabled && <Badge>已停用</Badge>}
          </p>
          <p className="mt-1 text-xs text-fg-muted">{meta.join(' · ')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Switch
            label={`启用订阅 ${sub.name}`}
            checked={sub.enabled}
            onChange={onToggle}
          />
          {sub.kind === 'remote' ? (
            <IconButton
              icon={RotateCw}
              label={sub.updating ? `正在更新 ${sub.name}` : `更新 ${sub.name}`}
              spinning={sub.updating}
              disabled={sub.updating}
              onClick={onRefresh}
            />
          ) : (
            // 本地订阅没有「更新」，占位保持各行开关对齐
            <span aria-hidden className="size-7" />
          )}
          <IconButton icon={Pencil} label={`编辑 ${sub.name}`} onClick={onEdit} />
          <IconButton icon={Trash2} label={`删除 ${sub.name}`} onClick={onDelete} />
        </div>
      </div>

      {(usage !== null || sub.expireAt !== null) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
          {usage?.ratio != null && (
            <span
              role="meter"
              aria-label="已用流量"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(usage.ratio * 100)}
              className="h-1.5 w-32 overflow-hidden rounded-full bg-surface-2"
            >
              <span
                className={[
                  'block h-full rounded-full',
                  // 用量超过九成才用强调色以外的颜色提醒
                  usage.ratio >= 0.9 ? 'bg-danger' : 'bg-accent',
                ].join(' ')}
                style={{ width: `${String(Math.max(usage.ratio * 100, 2))}%` }}
              />
            </span>
          )}
          {usage !== null && (
            <span>
              已用 {formatBytes(usage.used)}
              {usage.total > 0 && ` / ${formatBytes(usage.total)}`}
            </span>
          )}
          {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
        </div>
      )}

      {sub.lastError !== null && (
        <p role="alert" className="mt-2 text-xs text-danger">
          最近一次更新失败：{sub.lastError}（已保留上次的节点）
        </p>
      )}
    </li>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded border border-line px-1.5 text-xs leading-5 text-fg-muted">
      {children}
    </span>
  );
}

function IconButton({
  icon: Icon,
  label,
  onClick,
  disabled = false,
  spinning = false,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  spinning?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={[
        'flex size-7 items-center justify-center rounded-md text-fg-muted outline-none',
        'hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent',
        'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
      ].join(' ')}
    >
      <Icon aria-hidden size={15} className={spinning ? 'motion-safe:animate-spin' : undefined} />
    </button>
  );
}

function NodesPanel({ subscriptions, nodes }: { subscriptions: Subscription[]; nodes: Node[] }) {
  const [subFilter, setSubFilter] = useState('all');
  const [regionFilter, setRegionFilter] = useState('all');
  const [query, setQuery] = useState('');

  // 地区下拉只列出实际出现过的地区，按节点数从多到少
  const regions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of nodes) {
      const key = node.region ?? 'none';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [nodes]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return nodes.filter(
      (node) =>
        (subFilter === 'all' || String(node.subscriptionId) === subFilter) &&
        (regionFilter === 'all' || (node.region ?? 'none') === regionFilter) &&
        (q === '' || node.name.toLowerCase().includes(q)),
    );
  }, [nodes, subFilter, regionFilter, query]);

  return (
    <Panel title="节点">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select
          aria-label="按订阅筛选"
          className={CONTROL}
          value={subFilter}
          onChange={(e) => {
            setSubFilter(e.target.value);
          }}
        >
          <option value="all">全部订阅</option>
          {subscriptions.map((sub) => (
            <option key={sub.id} value={String(sub.id)}>
              {sub.name}
            </option>
          ))}
        </select>
        <select
          aria-label="按地区筛选"
          className={CONTROL}
          value={regionFilter}
          onChange={(e) => {
            setRegionFilter(e.target.value);
          }}
        >
          <option value="all">全部地区</option>
          {regions.map(([code, count]) => (
            <option key={code} value={code}>
              {regionName(code === 'none' ? null : code)}（{count}）
            </option>
          ))}
        </select>
        <label className="relative min-w-40 flex-1">
          <Search
            aria-hidden
            size={15}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted"
          />
          <input
            type="search"
            aria-label="搜索节点名称"
            placeholder="搜索节点名称"
            className={[INPUT, 'pl-8'].join(' ')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
        </label>
        <span className="text-xs text-fg-muted">
          {visible.length === nodes.length
            ? `共 ${nodes.length} 个`
            : `${visible.length} / ${nodes.length} 个`}
        </span>
      </div>

      {visible.length === 0 ? (
        <p className="text-sm text-fg-muted">没有符合条件的节点。</p>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-surface text-left text-xs text-fg-muted">
              <tr>
                <th className="py-1.5 pr-3 font-normal">名称</th>
                <th className="py-1.5 pr-3 font-normal">类型</th>
                <th className="py-1.5 pr-3 font-normal">地区</th>
                <th className="py-1.5 font-normal">订阅</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((node) => (
                <tr key={node.id} className="border-t border-line">
                  <td className="max-w-72 truncate py-1.5 pr-3 select-text">{node.name}</td>
                  <td className="py-1.5 pr-3 font-mono text-xs text-fg-muted">{node.type}</td>
                  <td
                    className={[
                      'py-1.5 pr-3 whitespace-nowrap',
                      node.region === null ? 'text-fg-muted' : '',
                    ].join(' ')}
                  >
                    {regionName(node.region)}
                  </td>
                  <td className="max-w-40 truncate py-1.5 text-fg-muted">{node.subscriptionName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}




interface RemoteFormValue {
  url: string;
  name: string;
  userAgent: string;
  viaProxy: boolean;
  intervalMin: number;
}

const FETCH_OPTIONS: readonly SegmentOption<'direct' | 'proxy'>[] = [
  { value: 'direct', label: '直连' },
  { value: 'proxy', label: '经代理' },
];

function RemoteFields({
  value,
  onChange,
  disabled,
  nameHint,
}: {
  value: RemoteFormValue;
  onChange: (patch: Partial<RemoteFormValue>) => void;
  disabled: boolean;
  nameHint?: string;
}) {
  const fetchLabelId = useId();
  // 已保存的间隔不在预设里时（旧版本或手改），也要能显示出来
  const intervals = INTERVAL_OPTIONS.includes(value.intervalMin)
    ? INTERVAL_OPTIONS
    : [...INTERVAL_OPTIONS, value.intervalMin].sort((a, b) => a - b);

  return (
    <>
      <Field label="订阅链接">
        <input
          required
          type="url"
          className={INPUT}
          placeholder="https://"
          value={value.url}
          disabled={disabled}
          onChange={(e) => {
            onChange({ url: e.target.value });
          }}
        />
      </Field>
      <Field label="名称" hint={nameHint}>
        <input
          className={INPUT}
          value={value.name}
          disabled={disabled}
          onChange={(e) => {
            onChange({ name: e.target.value });
          }}
        />
      </Field>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <span id={fetchLabelId} className="text-sm">
            拉取方式
          </span>
          <SegmentedControl
            labelledBy={fetchLabelId}
            options={FETCH_OPTIONS}
            value={value.viaProxy ? 'proxy' : 'direct'}
            disabled={disabled}
            onChange={(next) => {
              onChange({ viaProxy: next === 'proxy' });
            }}
          />
        </div>
        <Field label="自动更新">
          <select
            className={CONTROL}
            value={value.intervalMin}
            disabled={disabled}
            onChange={(e) => {
              onChange({ intervalMin: Number(e.target.value) });
            }}
          >
            {intervals.map((minutes) => (
              <option key={minutes} value={minutes}>
                {intervalText(minutes)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {value.viaProxy && (
        <p className="text-xs text-fg-muted">
          经 FluxGate 自己的混合端口拉取，需要内核正在运行；直连拉不到订阅时再选它。
        </p>
      )}
      <Field label="User-Agent" hint="部分机场按 UA 返回不同格式，一般保持默认即可">
        <input
          className={[INPUT, 'font-mono text-xs'].join(' ')}
          placeholder="clash.meta"
          value={value.userAgent}
          disabled={disabled}
          onChange={(e) => {
            onChange({ userAgent: e.target.value });
          }}
        />
      </Field>
    </>
  );
}

const ADD_MODES: readonly SegmentOption<'remote' | 'local'>[] = [
  { value: 'remote', label: '订阅链接' },
  { value: 'local', label: '粘贴内容' },
];

const CONTENT_HINT = '支持 Clash/mihomo YAML，或每行一条 ss / vmess / vless / trojan / hysteria2 / tuic 分享链接（可整体 Base64）';

function AddDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<'remote' | 'local'>('remote');
  const [remote, setRemote] = useState<RemoteFormValue>({
    url: '',
    name: '',
    userAgent: '',
    viaProxy: false,
    intervalMin: DEFAULT_INTERVAL_MIN,
  });
  const [localName, setLocalName] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modeLabelId = useId();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const request =
      mode === 'remote'
        ? addRemoteSubscription({
            url: remote.url.trim(),
            name: remote.name.trim() || undefined,
            userAgent: remote.userAgent.trim() || undefined,
            viaProxy: remote.viaProxy,
            intervalMin: remote.intervalMin,
          })
        : addLocalSubscription({ name: localName.trim() || undefined, content });
    request.then(onDone, (err: unknown) => {
      setError(errorMessage(err));
      setBusy(false);
    });
  };

  return (
    <Modal title="添加订阅" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex items-center gap-3">
          <span id={modeLabelId} className="sr-only">
            来源
          </span>
          <SegmentedControl
            labelledBy={modeLabelId}
            options={ADD_MODES}
            value={mode}
            disabled={busy}
            onChange={(next) => {
              setMode(next);
              setError(null);
            }}
          />
        </div>
        {mode === 'remote' ? (
          <RemoteFields
            value={remote}
            disabled={busy}
            nameHint="留空则使用订阅提供的名称"
            onChange={(patch) => {
              setRemote((prev) => ({ ...prev, ...patch }));
            }}
          />
        ) : (
          <>
            <Field label="名称">
              <input
                className={INPUT}
                placeholder="本地订阅"
                value={localName}
                disabled={busy}
                onChange={(e) => {
                  setLocalName(e.target.value);
                }}
              />
            </Field>
            <Field label="内容" hint={CONTENT_HINT}>
              <textarea
                required
                rows={8}
                className={[INPUT, 'h-auto py-2 font-mono text-xs'].join(' ')}
                value={content}
                disabled={busy}
                onChange={(e) => {
                  setContent(e.target.value);
                }}
              />
            </Field>
          </>
        )}
        <DialogActions
          busy={busy}
          busyText={mode === 'remote' ? '正在拉取…' : '正在解析…'}
          submitText="添加"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

function EditDialog({
  sub,
  onClose,
  onDone,
}: {
  sub: Subscription;
  onClose: () => void;
  onDone: () => void;
}) {
  const [remote, setRemote] = useState<RemoteFormValue>({
    url: sub.url ?? '',
    name: sub.name,
    userAgent: sub.userAgent,
    viaProxy: sub.viaProxy,
    intervalMin: sub.intervalMin,
  });
  const [localName, setLocalName] = useState(sub.name);
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    // 只提交改过的字段
    const patch: SubscriptionPatch = {};
    if (sub.kind === 'remote') {
      if (remote.name.trim() !== sub.name) patch.name = remote.name.trim();
      if (remote.url.trim() !== sub.url) patch.url = remote.url.trim();
      if (remote.userAgent.trim() !== sub.userAgent) patch.userAgent = remote.userAgent.trim();
      if (remote.viaProxy !== sub.viaProxy) patch.viaProxy = remote.viaProxy;
      if (remote.intervalMin !== sub.intervalMin) patch.intervalMin = remote.intervalMin;
    } else if (localName.trim() !== sub.name) {
      patch.name = localName.trim();
    }
    const replace = sub.kind === 'local' && content.trim() !== '';
    editSubscription(sub.id, patch)
      .then(() => (replace ? replaceLocalContent(sub.id, content) : undefined))
      .then(onDone, (err: unknown) => {
        setError(errorMessage(err));
        setBusy(false);
      });
  };

  return (
    <Modal title={`编辑「${sub.name}」`} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {sub.kind === 'remote' ? (
          <RemoteFields
            value={remote}
            disabled={busy}
            onChange={(patch) => {
              setRemote((prev) => ({ ...prev, ...patch }));
            }}
          />
        ) : (
          <>
            <Field label="名称">
              <input
                required
                className={INPUT}
                value={localName}
                disabled={busy}
                onChange={(e) => {
                  setLocalName(e.target.value);
                }}
              />
            </Field>
            <Field label="替换内容" hint={`留空则保留现有节点。${CONTENT_HINT}`}>
              <textarea
                rows={8}
                className={[INPUT, 'h-auto py-2 font-mono text-xs'].join(' ')}
                value={content}
                disabled={busy}
                onChange={(e) => {
                  setContent(e.target.value);
                }}
              />
            </Field>
          </>
        )}
        <DialogActions
          busy={busy}
          busyText="正在保存…"
          submitText="保存"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

function DeleteDialog({
  sub,
  onClose,
  onDone,
}: {
  sub: Subscription;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    deleteSubscription(sub.id).then(onDone, (err: unknown) => {
      setError(errorMessage(err));
      setBusy(false);
    });
  };

  return (
    <Modal title="删除订阅" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          确定删除「{sub.name}」吗？它的 {sub.nodeCount} 个节点会一起删除，此操作无法撤销。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在删除…"
          submitText="删除"
          error={error}
          onClose={onClose}
          danger
        />
      </form>
    </Modal>
  );
}
