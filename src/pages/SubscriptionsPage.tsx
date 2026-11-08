import { Pencil, Plus, RotateCw, Search, Trash2, type LucideIcon } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type SyntheticEvent,
  type ReactNode,
} from 'react';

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
  refreshSubscription,
  replaceLocalContent,
  type Node,
  type Subscription,
  type SubscriptionPatch,
} from '../lib/ipc';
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

const BUTTON = [
  'flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 text-sm',
  'outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
].join(' ');

const PRIMARY_BUTTON = [
  'flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-fg',
  'outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2',
  'focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-opacity',
].join(' ');

// 不含宽度：文本框各自加 w-full，筛选下拉保持内容宽度（w-full 与 w-auto 同时出现时谁生效取决于 CSS 顺序，不可靠）
const CONTROL = [
  'h-8 rounded-md border border-line bg-surface px-2.5 text-sm select-text',
  'outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50',
].join(' ');
const INPUT = [CONTROL, 'w-full'].join(' ');

export function SubscriptionsPage({ summary }: SubscriptionsPageProps) {
  const { state, reload } = useSubscriptions();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const now = useNow();

  const closeDialog = () => {
    setDialog(null);
  };
  const finishDialog = () => {
    setDialog(null);
    reload();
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
      <div className="flex flex-col gap-4">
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

/** 原生 <dialog>：showModal 自带焦点约束、Esc 关闭和背景遮罩，不引入组件库。 */
function Modal({
  title,
  busy,
  onClose,
  children,
}: {
  title: string;
  /** 进行中时不允许 Esc 关闭，避免请求还在跑界面就消失 */
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      className={[
        'm-auto w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-line bg-surface p-0 text-fg',
        'shadow-lg backdrop:bg-scrim',
      ].join(' ')}
    >
      <h2 id={titleId} className="border-b border-line px-4 py-2.5 text-sm font-medium">
        {title}
      </h2>
      <div className="px-4 py-3">{children}</div>
    </dialog>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm">{label}</span>
      {children}
      {hint !== undefined && <span className="text-xs text-fg-muted">{hint}</span>}
    </label>
  );
}

function DialogActions({
  busy,
  busyText,
  submitText,
  error,
  onClose,
  danger = false,
}: {
  busy: boolean;
  busyText: string;
  submitText: string;
  error: string | null;
  onClose: () => void;
  danger?: boolean;
}) {
  return (
    <>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className={[BUTTON, 'h-8 px-3'].join(' ')} disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          disabled={busy}
          className={
            danger
              ? [BUTTON, 'h-8 border-danger px-3 text-danger'].join(' ')
              : PRIMARY_BUTTON
          }
        >
          {busy && <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />}
          {busy ? busyText : submitText}
        </button>
      </div>
    </>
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
