import { Pencil, Plus, RotateCw, Star, Trash2, type LucideIcon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useState,
  type SyntheticEvent,
  type ReactNode,
} from 'react';

import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
import {
  addLocalSubscription,
  addRemoteSubscription,
  deleteSubscription,
  editSubscription,
  errorMessage,
  getRouting,
  onSubscriptionsChanged,
  refreshSubscription,
  replaceLocalContent,
  updateCompilerSettings,
  type Routing,
  type Subscription,
  type SubscriptionPatch,
} from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';
import { BUTTON, CONTROL, ICON_BUTTON, INPUT, PRIMARY_BUTTON } from '../lib/styles';
import {
  expireText,
  formatBytes,
  hostOf,
  INTERVAL_OPTIONS,
  intervalText,
  relativeTime,
  usageOf,
} from '../lib/subscription';

type DialogState =
  | { kind: 'add'; url: string }
  | { kind: 'edit'; sub: Subscription }
  | { kind: 'delete'; sub: Subscription }
  | null;

const DEFAULT_INTERVAL_MIN = 1440;

const CARD = 'rounded-xl bg-surface shadow-sm';

export function SubscriptionsPage() {
  const { state, reload } = useSubscriptions();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [routing, setRouting] = useState<Routing | null>(null);
  const [mainBusy, setMainBusy] = useState(false);
  const now = useNow();

  // 主订阅是谁由后端的回退规则决定（指定的订阅停用或删除后落到 id 最小的启用订阅），
  // 所以读 source.subscriptionId，而不是设置里可能已经失效的 id
  const reloadRouting = useCallback(() => {
    getRouting()
      .then((next) => {
        setRouting(next);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    reloadRouting();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onSubscriptionsChanged(() => {
      if (!cancelled) reloadRouting();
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
  }, [reloadRouting]);

  // 复制了订阅链接就直接在这一页 Ctrl+V：剪贴板是 http(s) 链接时打开「添加订阅」并填好。
  // 焦点在输入框里、或者已经有对话框开着时不拦截，粘贴照常进输入框
  const dialogOpen = dialog !== null;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (dialogOpen || isEditable(e.target)) return;
      const text = e.clipboardData?.getData('text').trim() ?? '';
      if (!/^https?:\/\/\S+$/i.test(text)) return;
      e.preventDefault();
      setDialog({ kind: 'add', url: text });
    };
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('paste', onPaste);
    };
  }, [dialogOpen]);

  const closeDialog = () => {
    setDialog(null);
  };
  const finishDialog = () => {
    setDialog(null);
    reload();
    reloadRouting();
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

  const setMain = (id: number) => {
    if (routing === null) return Promise.resolve();
    setActionError(null);
    setMainBusy(true);
    return updateCompilerSettings({ ...routing.settings, mainSubscriptionId: id })
      .then(reloadRouting)
      .catch((e: unknown) => {
        setActionError(errorMessage(e));
      })
      .finally(() => {
        setMainBusy(false);
      });
  };

  const openAdd = () => {
    setDialog({ kind: 'add', url: '' });
  };

  const subs = state.status === 'ready' ? state.subscriptions : [];
  // 只有一个订阅时不提「主订阅」：没有可比的，说了反而让人困惑
  const mainId =
    subs.length > 1 ? (routing?.source.subscriptionId ?? null) : (subs[0]?.id ?? null);
  const main = subs.find((s) => s.id === mainId) ?? null;
  const others = subs.filter((s) => s.id !== main?.id);
  const actions = (sub: Subscription) => ({
    onRefresh: () => {
      refresh(sub.id);
    },
    onToggle: (enabled: boolean) => {
      toggle(sub, enabled);
    },
    onEdit: () => {
      setDialog({ kind: 'edit', sub });
    },
    onDelete: () => {
      setDialog({ kind: 'delete', sub });
    },
  });

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-fg-muted">
          {subs.length > 1
            ? '主订阅决定代理组和规则的来源；其他订阅的节点并入节点库，可以在智能组和规则里使用。'
            : IS_ANDROID
              ? '导入订阅链接，或直接粘贴分享链接。'
              : '导入订阅链接，或直接粘贴分享链接。复制了链接？在这一页按 Ctrl+V 就能添加。'}
        </p>
        <button type="button" className={PRIMARY_BUTTON} onClick={openAdd}>
          <Plus aria-hidden size={15} />
          添加订阅
        </button>
      </div>

      {state.status === 'loading' && <p className="text-sm text-fg-muted">读取中…</p>}
      {state.status === 'error' && (
        <p role="alert" className="text-sm text-danger">
          读取订阅失败：{state.message}
        </p>
      )}
      {state.status === 'ready' && subs.length === 0 && (
        <section className={[CARD, 'p-6 text-sm text-fg-muted'].join(' ')}>
          {IS_ANDROID
            ? '还没有订阅。点「添加订阅」导入订阅链接或粘贴分享链接。'
            : '还没有订阅。点「添加订阅」导入订阅链接或粘贴分享链接；复制了链接也可以直接按 Ctrl+V。'}
        </section>
      )}
      {actionError !== null && (
        <p role="alert" className="mb-3 text-xs text-danger">
          {actionError}
        </p>
      )}

      <div className="flex flex-col gap-4">
        {main !== null && (
          <MainCard sub={main} now={now} isMain={subs.length > 1} {...actions(main)} />
        )}

        {others.length > 0 && (
          <section aria-labelledby="other-subs" className={[CARD, 'p-2'].join(' ')}>
            <h2 id="other-subs" className="px-2.5 pt-2 pb-1 text-base font-semibold">
              其他订阅
            </h2>
            <ul aria-label="其他订阅" className="flex flex-col">
              {others.map((sub) => (
                <OtherRow
                  key={sub.id}
                  sub={sub}
                  now={now}
                  mainBusy={mainBusy}
                  canSetMain={routing !== null}
                  onSetMain={() => {
                    const previous = mainId;
                    void setMain(sub.id).then(() => {
                      toast.show(`主订阅已改为「${sub.name}」，代理组和规则改由它提供`, {
                        undo:
                          previous === null
                            ? undefined
                            : () => {
                                void setMain(previous);
                              },
                      });
                    });
                  }}
                  {...actions(sub)}
                />
              ))}
            </ul>
          </section>
        )}
      </div>

      {dialog?.kind === 'add' && (
        <AddDialog initialUrl={dialog.url} onClose={closeDialog} onDone={finishDialog} />
      )}
      {dialog?.kind === 'edit' && (
        <EditDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />
      )}
    </>
  );
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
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

interface RowActions {
  onRefresh: () => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}

/** 订阅的次要信息：节点数、跳过 / 过滤、更新时间、更新间隔、拉取方式 */
function metaOf(sub: Subscription, now: number): string {
  return [
    `${String(sub.nodeCount)} 个节点`,
    sub.skipped > 0 ? `跳过 ${String(sub.skipped)} 条` : null,
    sub.filtered > 0 ? `过滤 ${String(sub.filtered)} 条信息节点` : null,
    sub.updatedAt === null ? '尚未更新' : `更新于 ${relativeTime(sub.updatedAt, now)}`,
    sub.kind === 'remote' ? intervalText(sub.intervalMin) : null,
    sub.viaProxy ? '经代理拉取' : null,
  ]
    .filter((part) => part !== null)
    .join(' · ');
}

/** 主订阅：流量、到期、节点数是主信息，放大；来源和更新信息降为一行说明 */
function MainCard({
  sub,
  now,
  isMain,
  onRefresh,
  onToggle,
  onEdit,
  onDelete,
}: { sub: Subscription; now: number; isMain: boolean } & RowActions) {
  const usage = usageOf(sub);
  const days = sub.expireAt === null ? null : Math.ceil((sub.expireAt - now) / 86_400);
  return (
    <section aria-label={`订阅 ${sub.name}`} className={[CARD, 'flex flex-col gap-4 p-5'].join(' ')}>
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        {isMain && (
          <span className="rounded-md bg-accent px-1.5 text-xs leading-5 font-semibold text-accent-fg">
            主订阅
          </span>
        )}
        <h2
          className={['text-xl font-semibold tracking-tight', sub.enabled ? '' : 'text-fg-muted'].join(' ')}
        >
          {sub.name}
        </h2>
        {sub.kind === 'local' ? (
          <Badge>本地</Badge>
        ) : (
          <span className="truncate font-mono text-xs text-fg-muted">{hostOf(sub.url ?? '')}</span>
        )}
        {!sub.enabled && <Badge>已停用</Badge>}
        <span className="flex-1" />
        <RowButtons sub={sub} onRefresh={onRefresh} onToggle={onToggle} onEdit={onEdit} onDelete={onDelete} />
      </header>

      <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
        <Stat
          label={usage !== null && usage.total > 0 ? '剩余流量' : '已用流量'}
          value={
            usage === null
              ? '—'
              : usage.total > 0
                ? formatBytes(Math.max(0, usage.total - usage.used))
                : formatBytes(usage.used)
          }
          accent
        />
        <Stat
          label="到期"
          value={days === null ? '长期' : days <= 0 ? '已到期' : `${String(days)} 天`}
          danger={days !== null && days <= 7}
        />
        <Stat label="节点" value={String(sub.nodeCount)} />
      </dl>

      {usage !== null && (
        <div className="flex flex-col gap-1.5">
          {usage.ratio !== null && (
            <span
              role="meter"
              aria-label="已用流量"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(usage.ratio * 100)}
              className="h-1.5 overflow-hidden rounded-full bg-surface-2"
            >
              <span
                className={[
                  'block h-full rounded-full',
                  // 用量超过九成才换成警示色
                  usage.ratio >= 0.9 ? 'bg-danger' : 'bg-accent',
                ].join(' ')}
                style={{ width: `${String(Math.max(usage.ratio * 100, 2))}%` }}
              />
            </span>
          )}
          <p className="flex flex-wrap gap-x-4 text-xs text-fg-muted tabular-nums">
            <span>
              已用 {formatBytes(usage.used)}
              {usage.total > 0 && ` / ${formatBytes(usage.total)}`}
            </span>
            {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
          </p>
        </div>
      )}

      <p className="text-xs text-fg-muted">
        {[sub.hasConfig ? '机场完整配置托管' : '按默认模板生成代理组', metaOf(sub, now)].join(' · ')}
      </p>
      {sub.lastError !== null && (
        <p role="alert" className="text-xs text-danger">
          最近一次更新失败：{sub.lastError}（已保留上次的节点）
        </p>
      )}
    </section>
  );
}

function Stat({
  label,
  value,
  accent = false,
  danger = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="rounded-lg bg-surface-2 px-3.5 py-2.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd
        className={[
          'text-xl font-semibold tabular-nums',
          danger ? 'text-danger' : accent ? 'text-accent-text' : '',
        ].join(' ')}
      >
        {value}
      </dd>
    </div>
  );
}

function OtherRow({
  sub,
  now,
  mainBusy,
  canSetMain,
  onSetMain,
  onRefresh,
  onToggle,
  onEdit,
  onDelete,
}: {
  sub: Subscription;
  now: number;
  mainBusy: boolean;
  canSetMain: boolean;
  onSetMain: () => void;
} & RowActions) {
  const usage = usageOf(sub);
  return (
    <li className="flex flex-col gap-1.5 rounded-lg px-2.5 py-2.5 hover:bg-surface-2/50">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={['truncate text-sm font-semibold', sub.enabled ? '' : 'text-fg-muted'].join(' ')}>
          {sub.name}
        </span>
        {sub.kind === 'local' ? (
          <Badge>本地</Badge>
        ) : (
          <span className="truncate font-mono text-xs text-fg-muted">{hostOf(sub.url ?? '')}</span>
        )}
        {!sub.enabled && <Badge>已停用</Badge>}
        <span className="flex-1" />
        {canSetMain && (
          <button type="button" className={BUTTON} disabled={mainBusy} onClick={onSetMain}>
            <Star aria-hidden size={14} />
            设为主订阅
          </button>
        )}
        <RowButtons sub={sub} onRefresh={onRefresh} onToggle={onToggle} onEdit={onEdit} onDelete={onDelete} />
      </div>
      <p className="flex flex-wrap gap-x-3 text-xs text-fg-muted tabular-nums">
        <span>{metaOf(sub, now)}</span>
        {usage !== null && (
          <span>
            {usage.total > 0
              ? `剩余 ${formatBytes(Math.max(0, usage.total - usage.used))} / ${formatBytes(usage.total)}`
              : `已用 ${formatBytes(usage.used)}`}
          </span>
        )}
        {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
      </p>
      {sub.lastError !== null && (
        <p role="alert" className="text-xs text-danger">
          最近一次更新失败：{sub.lastError}（已保留上次的节点）
        </p>
      )}
    </li>
  );
}

/** 每个订阅都有的一排操作：启用、更新（本地订阅没有，占位保持对齐）、编辑、删除 */
function RowButtons({ sub, onRefresh, onToggle, onEdit, onDelete }: { sub: Subscription } & RowActions) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <Switch label={`启用订阅 ${sub.name}`} checked={sub.enabled} onChange={onToggle} />
      {sub.kind === 'remote' ? (
        <IconButton
          icon={RotateCw}
          label={sub.updating ? `正在更新 ${sub.name}` : `更新 ${sub.name}`}
          spinning={sub.updating}
          disabled={sub.updating}
          onClick={onRefresh}
        />
      ) : (
        <span aria-hidden className="size-7" />
      )}
      <IconButton icon={Pencil} label={`编辑 ${sub.name}`} onClick={onEdit} />
      <IconButton icon={Trash2} label={`删除 ${sub.name}`} onClick={onDelete} />
    </span>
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
      className={ICON_BUTTON}
    >
      <Icon aria-hidden size={15} className={spinning ? 'motion-safe:animate-spin' : undefined} />
    </button>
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

function AddDialog({
  initialUrl,
  onClose,
  onDone,
}: {
  /** 在订阅页粘贴链接打开时带进来 */
  initialUrl: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<'remote' | 'local'>('remote');
  const [remote, setRemote] = useState<RemoteFormValue>({
    url: initialUrl,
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
