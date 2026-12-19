import { ListPlus, Search, Unplug, X } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';

import { DialogActions, Modal } from '../components/Modal';
import { Panel } from '../components/Panel';
import { useConnections } from '../hooks/useConnections';
import {
  closeAllConnections,
  closeConnection,
  errorMessage,
  type ConnectionView,
} from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';
import { chainText, filterConnections, formatDuration, formatSpeed, keyText } from '../lib/stats';
import { BUTTON, BUTTON_TALL, ICON_BUTTON, INPUT } from '../lib/styles';
import { formatBytes } from '../lib/subscription';
import type { RulePrefill } from '../lib/routing';

interface ConnectionsPageProps {
  /** 「为它加规则」：跳到规则页并预填域名和出口 */
  onAddRule?: (prefill: RulePrefill) => void;
  /** 点链路里的组名：跳到代理页并选中它 */
  onOpenGroup?: (name: string) => void;
}

// 内置出站不是代理组，链路里遇到它们不给跳转
const BUILTIN = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL']);

export function ConnectionsPage({ onAddRule, onOpenGroup }: ConnectionsPageProps) {
  const { connections, receivedAt, error } = useConnections();
  const [query, setQuery] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // 手机上点卡片打开的那条连接：弹层里放断开 / 加规则 / 打开组
  const [selected, setSelected] = useState<ConnectionView | null>(null);

  const rows = connections === null ? [] : filterConnections(connections, query);

  const close = (id: string) => {
    setActionError(null);
    // 列表以下一份推送为准，不做乐观删除：内核对不存在的 id 也回成功，只有推送能说明真断了
    closeConnection(id).catch((e: unknown) => {
      setActionError(errorMessage(e));
    });
  };

  return (
    <>
      <Panel
        title={
          connections === null
            ? '活动连接'
            : query.trim() === ''
              ? `活动连接（${String(connections.length)}）`
              : `活动连接（${String(rows.length)} / ${String(connections.length)}）`
        }
        actions={
          <button
            type="button"
            className={[IS_ANDROID ? BUTTON_TALL : BUTTON, 'text-danger'].join(' ')}
            disabled={connections === null || connections.length === 0}
            onClick={() => {
              setActionError(null);
              setConfirmAll(true);
            }}
          >
            <Unplug aria-hidden size={15} />
            断开全部
          </button>
        }
      >
        <div className="relative mb-3">
          <Search
            aria-hidden
            size={15}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted"
          />
          <input
            type="search"
            aria-label="搜索连接"
            placeholder="按域名、进程、规则、节点搜索"
            className={[INPUT, 'pl-8'].join(' ')}
            value={query}
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
        </div>
        {(error ?? actionError) !== null && (
          <p role="alert" className="mb-2 text-xs text-danger">
            {error !== null ? `读取连接失败：${error}` : `断开失败：${actionError ?? ''}`}
          </p>
        )}
        {connections === null ? (
          <p className="text-sm text-fg-muted">正在读取…（内核未运行时不会有数据）</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-fg-muted">
            {connections.length === 0 ? '当前没有活动连接' : '没有匹配的连接'}
          </p>
        ) : IS_ANDROID ? (
          // 手机上表格放不下：一条连接一张卡片，点开是底部弹层里的操作
          <ul aria-label="连接列表" className="flex flex-col gap-2">
            {rows.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(c);
                  }}
                  className={[
                    'flex w-full flex-col gap-1 rounded-lg bg-surface-2 px-3 py-2 text-left outline-none',
                    'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                  ].join(' ')}
                >
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm select-text">
                      {keyText(c.host)}
                    </span>
                    <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                      ↓ {formatSpeed(c.downloadSpeed)}
                    </span>
                  </span>
                  <span className="truncate text-xs text-fg-muted">
                    {[keyText(c.process), c.rule, chainText(c.chains)].join(' · ')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          // 表格比面板宽时只在表格内横向滚动，页面本身不出现横向滚动条
          <div className="-mx-4 overflow-x-auto">
            <table className="w-full min-w-[46rem] text-left text-sm">
              <thead className="text-xs text-fg-muted">
                <tr className="border-b border-line">
                  <th scope="col" className="py-1.5 pr-3 pl-4 font-normal">
                    目标
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-normal">
                    进程
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-normal">
                    规则 / 出站
                  </th>
                  <th scope="col" className="py-1.5 pr-3 text-right font-normal">
                    上传 / 下载
                  </th>
                  <th scope="col" className="py-1.5 pr-3 text-right font-normal">
                    时长
                  </th>
                  <th scope="col" className="w-20 py-1.5 pr-4">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr
                    key={c.id}
                    className="border-b border-line last:border-b-0 [content-visibility:auto]"
                  >
                    <td className="max-w-56 py-1.5 pr-3 pl-4">
                      <p className="truncate select-text" title={c.host}>
                        {keyText(c.host)}
                      </p>
                      <p className="text-xs text-fg-muted uppercase">{c.network}</p>
                    </td>
                    <td className="max-w-36 truncate py-1.5 pr-3" title={c.process}>
                      {keyText(c.process)}
                    </td>
                    <td className="max-w-56 py-1.5 pr-3">
                      <p className="truncate" title={c.rule}>
                        {c.rule}
                      </p>
                      <ChainText chains={c.chains} onOpenGroup={onOpenGroup} />
                    </td>
                    <td className="py-1.5 pr-3 text-right whitespace-nowrap tabular-nums">
                      <p>
                        {formatBytes(c.upload)} / {formatBytes(c.download)}
                      </p>
                      <p className="text-xs text-fg-muted">
                        {formatSpeed(c.uploadSpeed)} / {formatSpeed(c.downloadSpeed)}
                      </p>
                    </td>
                    <td className="py-1.5 pr-3 text-right whitespace-nowrap tabular-nums text-fg-muted">
                      {formatDuration(c.start, receivedAt)}
                    </td>
                    <td className="py-1.5 pr-4 whitespace-nowrap">
                      {onAddRule !== undefined && c.host !== '' && (
                        <button
                          type="button"
                          aria-label={`为 ${c.host} 加规则`}
                          title="为它加规则"
                          className={[ICON_BUTTON, 'inline-flex'].join(' ')}
                          onClick={() => {
                            onAddRule(prefillOf(c));
                          }}
                        >
                          <ListPlus aria-hidden size={15} />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`断开 ${keyText(c.host)}`}
                        title="断开"
                        className={[ICON_BUTTON, 'inline-flex'].join(' ')}
                        onClick={() => {
                          close(c.id);
                        }}
                      >
                        <X aria-hidden size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {confirmAll && (
        <CloseAllDialog
          count={connections?.length ?? 0}
          onClose={() => {
            setConfirmAll(false);
          }}
        />
      )}
      {selected !== null && (
        <ConnectionSheet
          connection={selected}
          onClose={() => {
            setSelected(null);
          }}
          onDisconnect={() => {
            close(selected.id);
            setSelected(null);
          }}
          onAddRule={
            onAddRule === undefined || selected.host === ''
              ? undefined
              : () => {
                  onAddRule(prefillOf(selected));
                  setSelected(null);
                }
          }
          onOpenGroup={
            onOpenGroup === undefined || outerGroupOf(selected) === null
              ? undefined
              : () => {
                  onOpenGroup(outerGroupOf(selected) as string);
                  setSelected(null);
                }
          }
        />
      )}
    </>
  );
}

/** 链路最外层的组：内置出站和只有一个节点的链路没有可跳的组 */
function outerGroupOf(c: ConnectionView): string | null {
  const outer = c.chains.at(-1) ?? null;
  return outer !== null && !BUILTIN.has(outer) && c.chains.length > 1 ? outer : null;
}

/** 「为它加规则」预填的域名和出口 */
function prefillOf(c: ConnectionView): RulePrefill {
  return { host: c.host, group: outerGroupOf(c) };
}

/** 手机上的连接弹层：断开、为它加规则、打开所在组。底部的「取消」由 Modal 自带 */
function ConnectionSheet({
  connection,
  onClose,
  onDisconnect,
  onAddRule,
  onOpenGroup,
}: {
  connection: ConnectionView;
  onClose: () => void;
  onDisconnect: () => void;
  onAddRule?: () => void;
  onOpenGroup?: () => void;
}) {
  return (
    <Modal title={keyText(connection.host)} busy={false} onClose={onClose}>
      <dl className="flex flex-col gap-1.5 text-sm">
        <div className="flex gap-2">
          <dt className="w-16 shrink-0 text-xs leading-5 text-fg-muted">应用</dt>
          <dd className="min-w-0 flex-1 break-words">{keyText(connection.process)}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-16 shrink-0 text-xs leading-5 text-fg-muted">规则</dt>
          <dd className="min-w-0 flex-1 break-words select-text">{connection.rule}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-16 shrink-0 text-xs leading-5 text-fg-muted">出口</dt>
          <dd className="min-w-0 flex-1 break-words select-text">{chainText(connection.chains)}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-16 shrink-0 text-xs leading-5 text-fg-muted">流量</dt>
          <dd className="min-w-0 flex-1 tabular-nums">
            ↓ {formatBytes(connection.download)} · ↑ {formatBytes(connection.upload)}
          </dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
        <button
          type="button"
          className={[BUTTON_TALL, 'w-full justify-center text-danger'].join(' ')}
          onClick={onDisconnect}
        >
          <Unplug aria-hidden size={15} />
          断开
        </button>
        {onAddRule !== undefined && (
          <button
            type="button"
            className={[BUTTON_TALL, 'w-full justify-center'].join(' ')}
            onClick={onAddRule}
          >
            <ListPlus aria-hidden size={15} />
            为它加规则
          </button>
        )}
        {onOpenGroup !== undefined && (
          <button
            type="button"
            className={[BUTTON_TALL, 'w-full justify-center'].join(' ')}
            onClick={onOpenGroup}
          >
            打开所在组
          </button>
        )}
      </div>
    </Modal>
  );
}

/** 出站链：外层的组可以点，跳到代理页；最终节点和内置出站只是文字 */
function ChainText({
  chains,
  onOpenGroup,
}: {
  chains: readonly string[];
  onOpenGroup: ((name: string) => void) | undefined;
}) {
  const outerFirst = [...chains].reverse();
  return (
    <p className="truncate text-xs text-fg-muted" title={chainText(chains)}>
      {outerFirst.map((name, i) => {
        const isGroup = i < outerFirst.length - 1 && !BUILTIN.has(name);
        return (
          <span key={`${name}-${String(i)}`}>
            {i > 0 && ' → '}
            {isGroup && onOpenGroup !== undefined ? (
              <button
                type="button"
                onClick={() => {
                  onOpenGroup(name);
                }}
                className="rounded text-accent-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                {name}
              </button>
            ) : (
              name
            )}
          </span>
        );
      })}
    </p>
  );
}

function CloseAllDialog({ count, onClose }: { count: number; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    closeAllConnections()
      .then(onClose)
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title="断开全部连接" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          将断开当前全部 {count} 条连接。正在进行的下载、视频、远程会话会中断，程序通常会自动重连。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在断开…"
          submitText="断开全部"
          error={error}
          onClose={onClose}
          danger
        />
      </form>
    </Modal>
  );
}
