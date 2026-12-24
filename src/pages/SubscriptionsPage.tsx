import { Pencil, RotateCw, Trash2, type LucideIcon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useState,
} from 'react';

import { HeaderActions } from '../components/HeaderActions';
import { Switch } from '../components/Switch';
import { Meter } from '../components/ui';
import { useNow } from '../hooks/useNow';
import type { RoutingState } from '../hooks/useRouting';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { useToast } from '../hooks/useToast';
import {
  editSubscription,
  errorMessage,
  getRouting,
  onSubscriptionsChanged,
  refreshSubscription,
  updateCompilerSettings,
  type Routing,
  type Subscription,
} from '../lib/ipc';
import { readPageCache } from '../lib/pageCache';
import { BUTTON, ICON_BUTTON, PRIMARY_BUTTON } from '../lib/styles';
import {
  expireText,
  formatBytes,
  hostOf,
  intervalText,
  relativeTime,
  usageOf,
} from '../lib/subscription';
import { AddDialog, DeleteDialog, EditDialog } from './subs/dialogs';

type DialogState =
  | { kind: 'add'; url: string }
  | { kind: 'edit'; sub: Subscription }
  | { kind: 'delete'; sub: Subscription }
  | null;

export function SubscriptionsPage() {
  const { state, reload } = useSubscriptions();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [routing, setRouting] = useState<Routing | null>(() => {
    const cached = readPageCache('routing') as RoutingState | undefined;
    return cached?.status === 'ready' ? cached.routing : null;
  });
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
      <HeaderActions>
        <button type="button" className={PRIMARY_BUTTON} onClick={openAdd}>
          添加订阅
        </button>
      </HeaderActions>

      {state.status === 'loading' && <p className="text-sm text-fg-muted">读取中…</p>}
      {state.status === 'error' && (
        <p role="alert" className="text-sm text-danger">
          读取订阅失败：{state.message}
        </p>
      )}
      {state.status === 'ready' && subs.length === 0 && (
        <section className="card text-fg-muted">
          还没有订阅。点右上角「添加订阅」，填订阅链接，或者粘贴分享链接。
        </section>
      )}
      {actionError !== null && (
        <p role="alert" className="mb-3 text-xs text-danger">
          {actionError}
        </p>
      )}

      <div className="flex flex-col gap-3">
        {main !== null && (
          <MainCard sub={main} now={now} isMain={subs.length > 1} {...actions(main)} />
        )}

        {others.length > 0 && (
          <section aria-labelledby="other-subs" className="card pb-1">
            <h2 id="other-subs" className="font-semibold">
              其他订阅
            </h2>
            <p className="text-xs text-fg-muted">只提供节点，可以在智能组和规则里使用</p>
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
  const days = sub.expireAt === null ? null : Math.floor((sub.expireAt - now) / 86_400);
  return (
    <section aria-label={`订阅 ${sub.name}`} className="card flex flex-col gap-3">
      <header className="flex items-center gap-2">
        <h2 className={['title truncate', sub.enabled ? '' : 'text-fg-muted'].join(' ')}>{sub.name}</h2>
        {isMain && <span className="tag tag-main">主订阅</span>}
        <Tags sub={sub} />
        <span className="flex-1" />
        <Switch label={`启用订阅 ${sub.name}`} checked={sub.enabled} onChange={onToggle} />
      </header>

      <dl className="facts justify-between">
        <div>
          <dt>{usage !== null && usage.total > 0 ? '剩余流量' : '已用流量'}</dt>
          <dd>
            {usage === null
              ? '—'
              : formatBytes(usage.total > 0 ? Math.max(0, usage.total - usage.used) : usage.used)}
          </dd>
        </div>
        <div>
          <dt>到期</dt>
          <dd className={days !== null && days <= 7 ? 'text-danger' : ''}>
            {days === null ? '长期' : days < 0 ? '已到期' : days === 0 ? '不足 1 天' : `${String(days)} 天`}
          </dd>
        </div>
        <div>
          <dt>节点</dt>
          <dd>{sub.nodeCount}</dd>
        </div>
      </dl>

      {usage !== null && (
        <div className="flex flex-col gap-2">
          {usage.ratio !== null && <Meter label="已用流量" ratio={usage.ratio} />}
          <p className="flex flex-wrap justify-between gap-x-4 text-xs text-fg-muted">
            <span>
              已用 {formatBytes(usage.used)}
              {usage.total > 0 && ` / ${formatBytes(usage.total)}`}
            </span>
            {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
          </p>
        </div>
      )}

      {sub.lastError !== null && (
        <p role="alert" className="text-xs break-words text-danger">
          最近一次更新失败：{sub.lastError}（已保留上次的节点）
        </p>
      )}
      <p className="text-xs text-fg-muted">
        {[sub.hasConfig ? '机场完整配置托管' : '按默认模板生成代理组', metaOf(sub, now)].join(' · ')}
      </p>
      <div className="-my-2 flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs text-fg-muted">
          {sub.kind === 'remote' ? hostOf(sub.url ?? '') : ''}
        </span>
        <RowButtons sub={sub} onRefresh={onRefresh} onEdit={onEdit} onDelete={onDelete} />
      </div>
    </section>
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
    <li className="flex flex-col gap-1 border-t border-rule py-2 first:border-t-0">
      <div className="flex items-center gap-2">
        <span className={['truncate font-semibold', sub.enabled ? '' : 'text-fg-muted'].join(' ')}>
          {sub.name}
        </span>
        <Tags sub={sub} />
        {sub.kind === 'remote' && (
          <span className="min-w-0 truncate text-xs text-fg-muted">{hostOf(sub.url ?? '')}</span>
        )}
        <span className="flex-1" />
        <Switch label={`启用订阅 ${sub.name}`} checked={sub.enabled} onChange={onToggle} />
      </div>
      <p className="text-xs text-fg-muted">{metaOf(sub, now)}</p>
      {(usage !== null || sub.expireAt !== null) && (
        <p className="flex flex-wrap gap-x-3 text-xs text-fg-muted">
          {usage !== null && (
            <span>
              {usage.total > 0
                ? `剩余 ${formatBytes(Math.max(0, usage.total - usage.used))} / ${formatBytes(usage.total)}`
                : `已用 ${formatBytes(usage.used)}`}
            </span>
          )}
          {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
        </p>
      )}
      {sub.lastError !== null && (
        <p role="alert" className="text-xs break-words text-danger">
          最近一次更新失败：{sub.lastError}（已保留上次的节点）
        </p>
      )}
      <div className="flex items-center justify-between">
        {canSetMain ? (
          <button type="button" className={BUTTON} disabled={mainBusy} onClick={onSetMain}>
            设为主订阅
          </button>
        ) : (
          <span />
        )}
        <RowButtons sub={sub} onRefresh={onRefresh} onEdit={onEdit} onDelete={onDelete} />
      </div>
    </li>
  );
}

/** 更新（本地订阅没有）、编辑、删除 */
function RowButtons({
  sub,
  onRefresh,
  onEdit,
  onDelete,
}: { sub: Subscription } & Omit<RowActions, 'onToggle'>) {
  return (
    // 图标比点击区小，往右让出差的 12px，和卡片内容右边对齐
    <span className="-mr-3 flex shrink-0">
      {sub.kind === 'remote' && (
        <IconButton
          icon={RotateCw}
          label={sub.updating ? `正在更新 ${sub.name}` : `更新 ${sub.name}`}
          spinning={sub.updating}
          disabled={sub.updating}
          onClick={onRefresh}
        />
      )}
      <IconButton icon={Pencil} label={`编辑 ${sub.name}`} onClick={onEdit} />
      <IconButton icon={Trash2} label={`删除 ${sub.name}`} onClick={onDelete} />
    </span>
  );
}

function Tags({ sub }: { sub: Subscription }) {
  return (
    <>
      {sub.kind === 'local' && <span className="tag">本地</span>}
      {!sub.enabled && <span className="tag">已停用</span>}
    </>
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
      <Icon aria-hidden size={16} className={spinning ? 'motion-safe:animate-spin' : undefined} />
    </button>
  );
}
