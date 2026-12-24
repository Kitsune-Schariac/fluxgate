import { Pencil, Plus, RotateCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Switch } from '../components/Switch';
import { useNow } from '../hooks/useNow';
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
import { expireText, formatBytes, hostOf, intervalText, relativeTime, usageOf } from '../lib/subscription';
import { AddDialog, DeleteDialog, EditDialog } from '../pages/subs/dialogs';
import { BigValue, Meter } from '../components/ui';

type DialogState =
  | { kind: 'add'; url: string }
  | { kind: 'edit'; sub: Subscription }
  | { kind: 'delete'; sub: Subscription }
  | null;

/** 订阅：主订阅一张大卡（还剩多少、什么时候到期），其他的排成行 */
export function SubscriptionsPage() {
  const { state, reload } = useSubscriptions();
  const toast = useToast();
  const now = useNow();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const [routing, setRouting] = useState<Routing | null>(null);
  const [mainBusy, setMainBusy] = useState(false);

  // 主订阅是谁由后端的回退规则决定（指定的订阅停用或删除后落到 id 最小的启用订阅），
  // 所以读 source.subscriptionId，而不是设置里可能已经失效的 id
  const reloadRouting = useCallback(() => {
    getRouting()
      .then(setRouting)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    reloadRouting();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onSubscriptionsChanged(reloadRouting)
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

  // 复制了订阅链接就直接在这一页 Ctrl+V。焦点在输入框里、或者已经有对话框开着时不拦截
  const dialogOpen = dialog !== null;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const typing = e.target instanceof HTMLElement && e.target.closest('input, textarea, select') !== null;
      if (dialogOpen || typing) return;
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
  const setMain = (id: number) => {
    if (routing === null) return Promise.resolve(false);
    setError(null);
    setMainBusy(true);
    return updateCompilerSettings({ ...routing.settings, mainSubscriptionId: id })
      .then(() => {
        reloadRouting();
        return true;
      })
      .catch((e: unknown) => {
        setError(errorMessage(e));
        return false;
      })
      .finally(() => {
        setMainBusy(false);
      });
  };

  const subs = state.status === 'ready' ? state.subscriptions : [];
  // 只有一个订阅时不提「主订阅」：没有可比的，说了反而让人困惑
  const several = subs.length > 1;
  const mainId = several ? (routing?.source.subscriptionId ?? null) : (subs[0]?.id ?? null);
  const main = subs.find((s) => s.id === mainId) ?? null;
  const others = subs.filter((s) => s.id !== main?.id);

  const actions = (sub: Subscription) => (
    <span className="flex shrink-0 items-center">
      {sub.kind === 'remote' && (
        <button
          type="button"
          className="icon-btn"
          aria-label={sub.updating ? `正在更新 ${sub.name}` : `更新 ${sub.name}`}
          title="更新"
          disabled={sub.updating}
          onClick={() => {
            setError(null);
            // 失败原因已由后端写进 lastError，行上会显示；这里只需回读
            refreshSubscription(sub.id).then(reload, reload);
          }}
        >
          <RotateCw aria-hidden size={16} className={sub.updating ? 'motion-safe:animate-spin' : ''} />
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-label={`编辑 ${sub.name}`}
        title="编辑"
        onClick={() => {
          setDialog({ kind: 'edit', sub });
        }}
      >
        <Pencil aria-hidden size={16} />
      </button>
      <button
        type="button"
        className="icon-btn mr-3"
        aria-label={`删除 ${sub.name}`}
        title="删除"
        onClick={() => {
          setDialog({ kind: 'delete', sub });
        }}
      >
        <Trash2 aria-hidden size={16} />
      </button>
      <Switch
        label={`启用订阅 ${sub.name}`}
        checked={sub.enabled}
        onChange={(enabled) => {
          setError(null);
          editSubscription(sub.id, { enabled }).then(reload, (e: unknown) => {
            setError(errorMessage(e));
          });
        }}
      />
    </span>
  );

  return (
    <>
      <div className="bar">
        <h1 className="title">订阅</h1>
        <span className="min-w-0 truncate text-xs text-fg-muted">
          复制了链接？在这一页按 Ctrl+V 就能添加
        </span>
        <span className="flex-1" />
        <button
          type="button"
          className="btn btn-main"
          onClick={() => {
            setDialog({ kind: 'add', url: '' });
          }}
        >
          <Plus aria-hidden size={16} />
          添加订阅
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="px-1 text-danger">
          {error}
        </p>
      )}
      <div className="page-scroll stack">
        {state.status === 'loading' && <p className="px-1 text-fg-muted">正在读取…</p>}
        {state.status === 'error' && (
          <p role="alert" className="px-1 text-danger">
            读取订阅失败：{state.message}
          </p>
        )}
        {state.status === 'ready' && subs.length === 0 && (
          <section className="card">
            <p className="font-semibold">还没有订阅</p>
            <p className="mt-1 text-fg-muted">
              点右上角「添加订阅」，填机场给的订阅链接，或者粘贴 ss、vmess、vless 这类分享链接。
            </p>
          </section>
        )}
        {main !== null && (
          <MainCard sub={main} now={now} several={several}>
            {actions(main)}
          </MainCard>
        )}
        {others.length > 0 && (
          <section aria-labelledby="other-subs" className="card pt-3 pb-1">
            <h2 id="other-subs" className="font-semibold">
              其他订阅
            </h2>
            <p className="text-xs text-fg-muted">只提供节点，可以在智能组和规则里使用</p>
            <ul aria-label="其他订阅">
              {others.map((sub) => {
                const usage = usageOf(sub);
                return (
                  <li key={sub.id} className="sub-row">
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-2">
                        <span
                          className={['truncate font-semibold', sub.enabled ? '' : 'text-fg-muted'].join(' ')}
                          title={sub.name}
                        >
                          {sub.name}
                        </span>
                        {sub.kind === 'local' && <span className="tag">本地</span>}
                        {!sub.enabled && <span className="tag">已停用</span>}
                        {sub.kind === 'remote' && (
                          <span className="truncate text-xs text-fg-muted">{hostOf(sub.url ?? '')}</span>
                        )}
                      </p>
                      <p className="mt-0.5 text-xs text-fg-muted">
                        <Meta
                          parts={[
                            ...metaOf(sub, now),
                            sub.expireAt === null ? null : expireText(sub.expireAt, now),
                          ]}
                        />
                      </p>
                      <LastError sub={sub} />
                    </div>
                    <div className="sub-side">
                      {usage !== null && (
                        <div>
                          <p className="text-right text-xs whitespace-nowrap text-fg-muted">
                            {usage.total > 0
                              ? `剩 ${formatBytes(Math.max(0, usage.total - usage.used))} / ${formatBytes(usage.total)}`
                              : `已用 ${formatBytes(usage.used)}`}
                          </p>
                          {usage.ratio !== null && (
                            <Meter label={`${sub.name} 已用流量`} ratio={usage.ratio} className="mt-1 h-1" />
                          )}
                        </div>
                      )}
                      <span className="reveal">
                        <button
                          type="button"
                          className="btn btn-quiet"
                          disabled={mainBusy || routing === null || !sub.enabled}
                          onClick={() => {
                            const previous = mainId;
                            void setMain(sub.id).then((done) => {
                              if (!done) return;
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
                        >
                          设为主订阅
                        </button>
                      </span>
                    </div>
                    {actions(sub)}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>

      {dialog?.kind === 'add' && (
        <AddDialog initialUrl={dialog.url} onClose={closeDialog} onDone={finishDialog} />
      )}
      {dialog?.kind === 'edit' && <EditDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />}
      {dialog?.kind === 'delete' && (
        <DeleteDialog sub={dialog.sub} onClose={closeDialog} onDone={finishDialog} />
      )}
    </>
  );
}

function MainCard({
  sub,
  now,
  several,
  children,
}: {
  sub: Subscription;
  now: number;
  several: boolean;
  children: React.ReactNode;
}) {
  const usage = usageOf(sub);
  const days = sub.expireAt === null ? null : Math.floor((sub.expireAt - now) / 86_400);
  return (
    <section aria-label={`订阅 ${sub.name}`} className="card p-5">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2">
            <span className={['title truncate', sub.enabled ? '' : 'text-fg-muted'].join(' ')}>{sub.name}</span>
            {several && <span className="tag tag-main font-normal">主订阅</span>}
            {sub.kind === 'local' && <span className="tag font-normal">本地</span>}
            {!sub.enabled && <span className="tag font-normal">已停用</span>}
          </h2>
          <p className="mt-1 text-xs text-fg-muted">
            <Meta
              parts={[
                sub.hasConfig ? '代理组和规则由它提供' : '按默认模板生成代理组',
                sub.kind === 'remote' ? hostOf(sub.url ?? '') : null,
                ...metaOf(sub, now),
              ]}
            />
          </p>
          <LastError sub={sub} />
        </div>
        {children}
      </div>
      <div className="mt-5 flex items-end gap-8">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-fg-muted">{usage !== null && usage.total === 0 ? '已用流量' : '剩余流量'}</p>
          {usage === null ? (
            <p className="py-2 text-fg-muted">订阅没有提供流量信息</p>
          ) : (
            <p className="flex">
              <BigValue
                text={formatBytes(usage.total > 0 ? Math.max(0, usage.total - usage.used) : usage.used)}
              />
            </p>
          )}
        </div>
        <dl className="facts">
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
      </div>
      {usage !== null && usage.ratio !== null && (
        <>
          <Meter label="已用流量" ratio={usage.ratio} className="mt-3" />
          <p className="mt-2 flex justify-between text-xs text-fg-muted">
            <span>
              已用 {formatBytes(usage.used)} / {formatBytes(usage.total)}
            </span>
            {sub.expireAt !== null && <span>{expireText(sub.expireAt, now)}</span>}
          </p>
        </>
      )}
    </section>
  );
}

function LastError({ sub }: { sub: Subscription }) {
  if (sub.lastError === null) return null;
  return (
    <p role="alert" className="mt-1 text-xs break-words text-danger">
      最近一次更新失败：{sub.lastError}（已保留上次的节点）
    </p>
  );
}

/** 一串次要信息。只在两项之间换行：日期、「每 1 天」这种从中间断开很难读 */
function Meta({ parts }: { parts: readonly (string | null)[] }) {
  const shown = parts.filter((part) => part !== null);
  return shown.map((part, i) => (
    <span key={part} className="inline-block">
      {part}
      {i < shown.length - 1 && '，'}
    </span>
  ));
}

/** 节点数、跳过 / 过滤、更新时间、更新间隔、拉取方式 */
function metaOf(sub: Subscription, now: number): (string | null)[] {
  return [
    `${String(sub.nodeCount)} 个节点`,
    sub.skipped > 0 ? `跳过 ${String(sub.skipped)} 条` : null,
    sub.filtered > 0 ? `过滤 ${String(sub.filtered)} 条信息节点` : null,
    sub.updatedAt === null ? '尚未更新' : `${relativeTime(sub.updatedAt, now)}更新`,
    sub.kind === 'remote'
      ? `${intervalText(sub.intervalMin)}${sub.intervalMin > 0 ? '自动更新' : ''}`
      : null,
    sub.viaProxy ? '经代理拉取' : null,
  ];
}
