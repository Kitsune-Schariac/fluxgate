import { ListPlus, Search, Unplug, X } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';

import { DialogActions, Modal } from '../components/Modal';
import { Panel } from '../components/Panel';
import { useConnections } from '../hooks/useConnections';
import { closeAllConnections, closeConnection, errorMessage } from '../lib/ipc';
import { chainText, filterConnections, formatDuration, formatSpeed, keyText } from '../lib/stats';
import { BUTTON, ICON_BUTTON, INPUT } from '../lib/styles';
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
            className={[BUTTON, 'text-danger'].join(' ')}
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
                            // 链路从最终节点到最外层的组：规则要指向的是最外层那个组
                            const outer = c.chains.at(-1) ?? null;
                            onAddRule({
                              host: c.host,
                              group: outer !== null && !BUILTIN.has(outer) && c.chains.length > 1 ? outer : null,
                            });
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
    </>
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
