import { useMemo, useState } from 'react';

import { AppIcon } from '../components/AppList';
import { HeaderActions } from '../components/HeaderActions';
import { Modal } from '../components/Modal';
import { SearchField } from '../components/ui';
import { useAndroidApps } from '../hooks/useAndroidApps';
import { useConnections } from '../hooks/useConnections';
import { closeConnection, errorMessage, type ConnectionView } from '../lib/ipc';
import { chainText, filterConnections, formatSpeed, keyText } from '../lib/stats';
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
  const infoOf = useAndroidApps(useMemo(() => [...new Set((connections ?? []).map((c) => c.process))], [connections]));

  const close = (id: string) => {
    setActionError(null);
    // 列表以下一份推送为准，不做乐观删除：内核对不存在的 id 也回成功，只有推送能说明真断了
    closeConnection(id).catch((e: unknown) => {
      setActionError(errorMessage(e));
    });
  };

  return (
    <>
      <HeaderActions>
        <button
          type="button"
          className="btn btn-danger"
          disabled={connections === null || connections.length === 0}
          onClick={() => {
            setActionError(null);
            setConfirmAll(true);
          }}
        >
          断开全部
        </button>
      </HeaderActions>
      {/* 搜索框钉在上面，列表再长也随时能筛 */}
      <div className="sticky -top-2 z-10 -mx-4 -mt-2 bg-canvas px-4 pt-2 pb-3">
        <SearchField label="搜索连接" placeholder="域名、应用、规则或节点" value={query} onChange={setQuery} />
      </div>
      <section aria-labelledby="active-connections" className="card card-list">
        <div className="card-head">
          <h2 id="active-connections">
            {connections === null
              ? '活动连接'
              : query.trim() === ''
                ? `活动连接（${String(connections.length)}）`
                : `活动连接（${String(rows.length)} / ${String(connections.length)}）`}
          </h2>
        </div>
        {(error ?? actionError) !== null && (
          <p role="alert" className="pb-3 text-xs text-danger">
            {error !== null ? `读取连接失败：${error}` : `断开失败：${actionError ?? ''}`}
          </p>
        )}
        {connections === null ? (
          <p className="pb-3 text-fg-muted">正在读取…（内核未运行时不会有数据）</p>
        ) : rows.length === 0 ? (
          <p className="pb-3 text-fg-muted">
            {connections.length === 0 ? '当前没有活动连接' : '没有匹配的连接'}
          </p>
        ) : (
          <ul aria-label="连接列表">
            {rows.map((c) => {
              const { label = keyText(c.process), icon } = infoOf(c.process);
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    className="row-btn h-14"
                    onClick={() => {
                      setSelected(c);
                    }}
                  >
                    <AppIcon name={c.process} label={label} icon={icon} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{keyText(c.host)}</span>
                      <span className="block truncate text-xs text-fg-muted">
                        {[label, chainText(c.chains)].join(' · ')}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-fg-muted">{formatSpeed(c.downloadSpeed)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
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
          app={infoOf(selected.process).label ?? keyText(selected.process)}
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
  app,
  onClose,
  onDisconnect,
  onAddRule,
  onOpenGroup,
}: {
  connection: ConnectionView;
  /** 应用名；查不到时是包名 */
  app: string;
  onClose: () => void;
  onDisconnect: () => void;
  onAddRule?: () => void;
  onOpenGroup?: () => void;
}) {
  return (
    <Modal title={keyText(connection.host)} busy={false} onClose={onClose}>
      <dl className="flex flex-col gap-2">
        <div className="flex gap-2">
          <dt className="w-16 shrink-0 text-xs leading-5 text-fg-muted">应用</dt>
          <dd className="min-w-0 flex-1 break-words">{app}</dd>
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
      <div className="mt-4 flex flex-wrap gap-3">
        {onAddRule !== undefined && (
          <button type="button" className="btn flex-1" onClick={onAddRule}>
            为它加规则
          </button>
        )}
        {onOpenGroup !== undefined && (
          <button type="button" className="btn flex-1" onClick={onOpenGroup}>
            打开所在组
          </button>
        )}
        <button type="button" className="btn btn-danger flex-1" onClick={onDisconnect}>
          断开
        </button>
      </div>
    </Modal>
  );
}
