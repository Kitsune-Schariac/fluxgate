import { ListPlus, Search, Unplug } from 'lucide-react';
import { useState } from 'react';

import { Modal } from '../components/Modal';
import { Panel } from '../components/Panel';
import { useConnections } from '../hooks/useConnections';
import { closeConnection, errorMessage, type ConnectionView } from '../lib/ipc';
import { chainText, filterConnections, formatSpeed, keyText } from '../lib/stats';
import { BUTTON_TALL, INPUT } from '../lib/styles';
import { formatBytes } from '../lib/subscription';
import type { RulePrefill } from '../lib/routing';
import { CloseAllDialog } from './connections/CloseAllDialog';

interface ConnectionsPageProps {
  /** 「为它加规则」：跳到规则页并预填域名和出口 */
  onAddRule?: (prefill: RulePrefill) => void;
  /** 点链路里的组名：跳到代理页并选中它 */
  onOpenGroup?: (name: string) => void;
}

// 内置出站不是代理组，链路里遇到它们不给跳转
const BUILTIN = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL']);

export function ConnectionsPage({ onAddRule, onOpenGroup }: ConnectionsPageProps) {
  const { connections, error } = useConnections();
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
            className={[BUTTON_TALL, 'text-danger'].join(' ')}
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
