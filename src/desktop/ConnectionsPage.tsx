import { ListPlus, Unplug, X } from 'lucide-react';
import { Fragment, useState } from 'react';

import { useConnections } from '../hooks/useConnections';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import { closeConnection, errorMessage, type ConnectionView } from '../lib/ipc';
import type { RulePrefill } from '../lib/routing';
import { chainText, filterConnections, formatDuration, formatSpeed, keyText } from '../lib/stats';
import { formatBytes } from '../lib/subscription';
import { CloseAllDialog } from '../pages/connections/CloseAllDialog';
import { SearchField, TargetMark } from '../components/ui';

// 内置出站不是代理组，链路里遇到它们不给跳转
const BUILTIN = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL']);

const ROW = 52;
/** 可视范围外多渲染几行，滚动时不至于露出空白 */
const OVERSCAN = 6;

/** 连接：谁连到哪、走哪条路、多快。每秒刷新，只渲染看得见的行 */
export function ConnectionsPage({
  core,
  onAddRule,
  onOpenGroup,
}: {
  core: CoreStatusController;
  /** 「为它加规则」：跳到规则页并预填域名和出口 */
  onAddRule: (prefill: RulePrefill) => void;
  onOpenGroup: (name: string) => void;
}) {
  const { connections, receivedAt, error } = useConnections();
  const [query, setQuery] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  // 按速率排的列表每秒都在换位。鼠标停在上面或焦点在里面时先不重排，不然刚要点就点到别的行
  const [held, setHeld] = useState<readonly string[] | null>(null);

  const rows = connections === null ? [] : filterConnections(connections, query);
  if (held === null) rows.sort((a, b) => speedOf(b) - speedOf(a));
  else {
    const order = new Map(held.map((id, i) => [id, i]));
    rows.sort((a, b) => (order.get(a.id) ?? held.length) - (order.get(b.id) ?? held.length));
  }
  const max = Math.max(1, ...rows.map(speedOf));
  const start = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((scrollTop + window.innerHeight) / ROW) + OVERSCAN);
  const settings = core.status?.settings;
  const idle = settings !== undefined && !settings.systemProxy && !settings.tun;

  const hold = () => {
    setHeld((prev) => prev ?? rows.map((c) => c.id));
  };
  const release = () => {
    setHeld(null);
  };
  const close = (id: string) => {
    setActionError(null);
    // 列表以下一份推送为准，不做乐观删除：内核对不存在的 id 也回成功，只有推送能说明真断了
    closeConnection(id).catch((e: unknown) => {
      setActionError(errorMessage(e));
    });
  };

  return (
    <>
      <div className="bar">
        <h1 className="title">连接</h1>
        {connections !== null && (
          <span className="text-xs text-fg-muted">
            {query.trim() === ''
              ? `${String(connections.length)} 条，按速率排`
              : `${String(rows.length)} / ${String(connections.length)} 条，按速率排`}
          </span>
        )}
        <span className="flex-1" />
        <SearchField
          label="搜索连接"
          placeholder="域名、应用、规则或节点"
          value={query}
          onChange={setQuery}
          className="w-60"
        />
        <button
          type="button"
          className="btn btn-quiet btn-danger"
          disabled={connections === null || connections.length === 0}
          onClick={() => {
            setActionError(null);
            setConfirmAll(true);
          }}
        >
          <Unplug aria-hidden size={16} />
          断开全部
        </button>
      </div>
      {(error ?? actionError) !== null && (
        <p role="alert" className="px-1 text-danger">
          {error !== null ? `读取连接失败：${error}` : `断开失败：${actionError ?? ''}`}
        </p>
      )}
      <section aria-label="活动连接" className="card list-card">
        {connections === null ? (
          <p className="px-3 py-1 text-fg-muted">
            {core.status !== null && core.status.core.state !== 'running'
              ? '内核未运行，没有连接。'
              : '正在读取…'}
          </p>
        ) : rows.length === 0 ? (
          connections.length > 0 ? (
            <p className="px-3 py-1 text-fg-muted">没有匹配的连接。</p>
          ) : (
            <div className="px-3 py-1">
              <p className="font-semibold">没有活动连接</p>
              <p className="mt-1 text-fg-muted">
                {idle ? '系统代理和 TUN 都关着，应用不会经过 FluxGate。' : '有应用联网时会列在这里。'}
              </p>
              {idle && (
                <button
                  type="button"
                  className="btn btn-main mt-3"
                  disabled={core.busy}
                  onClick={() => {
                    core.update({ systemProxy: true });
                  }}
                >
                  打开系统代理
                </button>
              )}
            </div>
          )
        ) : (
          <div
            className="page-scroll"
            onScroll={(e) => {
              // 四行一档：同一档里状态不变就不重绘，滚动才跟得上。多渲染的 OVERSCAN 行够盖住这一档
              setScrollTop(Math.floor(e.currentTarget.scrollTop / (ROW * 4)) * ROW * 4);
            }}
          >
            <table className="data conn table-fixed">
              <thead>
                <tr>
                  <th scope="col">目标</th>
                  <th scope="col" className="w-24">
                    应用
                  </th>
                  <th scope="col" className="w-56 max-[1000px]:w-44">
                    去向
                  </th>
                  <th scope="col" className="num w-24">
                    速率
                  </th>
                  <th scope="col" className="num w-24 max-[1000px]:hidden">
                    已传输
                  </th>
                  <th scope="col" className="num w-26">
                    时长
                  </th>
                </tr>
              </thead>
              <tbody
                onMouseEnter={hold}
                onMouseLeave={release}
                onFocus={hold}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) release();
                }}
              >
                {start > 0 && <tr aria-hidden style={{ height: start * ROW }} />}
                {rows.slice(start, end).map((c) => {
                  const speed = speedOf(c);
                  const outer = c.chains.at(-1) ?? 'DIRECT';
                  return (
                    <tr key={c.id}>
                      <td>
                        <span className="block truncate font-semibold select-text" title={c.host}>
                          {keyText(c.host)}
                        </span>
                        <span className="block truncate text-xs text-fg-muted" title={c.rule}>
                          {c.network.toUpperCase()}，{c.rule}
                        </span>
                      </td>
                      <td className="truncate" title={c.process}>
                        {keyText(c.process).replace(/\.exe$/i, '')}
                      </td>
                      <td>
                        <span className="flex items-center gap-2" title={chainText(c.chains)}>
                          <span className="flex max-w-[60%] shrink-0">
                            <TargetMark
                              name={outer}
                              onOpen={
                                BUILTIN.has(outer) || c.chains.length < 2
                                  ? undefined
                                  : () => {
                                      onOpenGroup(outer);
                                    }
                              }
                            />
                          </span>
                          <span className="min-w-0 truncate text-fg-muted">
                            {[...c.chains.slice(0, -1)].reverse().map((name, i, rest) => (
                              <Fragment key={name}>
                                {i > 0 && ' → '}
                                {/* 最后一个是真正出去的节点，前面的都是组 */}
                                {i < rest.length - 1 && !BUILTIN.has(name) ? (
                                  <button
                                    type="button"
                                    className="hover:text-fg hover:underline"
                                    onClick={() => {
                                      onOpenGroup(name);
                                    }}
                                  >
                                    {name}
                                  </button>
                                ) : (
                                  name
                                )}
                              </Fragment>
                            ))}
                          </span>
                        </span>
                      </td>
                      <td
                        className={['num', speed === 0 ? 'text-fg-muted' : ''].join(' ')}
                        title={`下载 ${formatSpeed(c.downloadSpeed)}，上传 ${formatSpeed(c.uploadSpeed)}\n已传输：下载 ${formatBytes(c.download)}，上传 ${formatBytes(c.upload)}`}
                      >
                        {formatSpeed(speed)}
                        <span
                          aria-hidden
                          className={['rate-bar', outer === 'DIRECT' ? 'rate-bar-direct' : ''].join(' ')}
                        >
                          {speed > 0 && <i style={{ width: `${(speed / max) * 100}%` }} />}
                        </span>
                      </td>
                      <td className="num max-[1000px]:hidden">
                        <span className="block">
                          <span className="sr-only">下载 </span>
                          {formatBytes(c.download)}
                        </span>
                        <span className="block text-xs text-fg-muted">上传 {formatBytes(c.upload)}</span>
                      </td>
                      {/* 时长和操作共用一格：平时看时长，悬停或聚焦时换成按钮，不为按钮常年空一列 */}
                      <td className="num conn-end">
                        <span className="text-fg-muted">{formatDuration(c.start, receivedAt)}</span>
                        <span className="reveal">
                          {c.host !== '' && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`为 ${c.host} 加规则`}
                              title="为它加规则"
                              onClick={() => {
                                onAddRule({
                                  host: c.host,
                                  group: BUILTIN.has(outer) || c.chains.length < 2 ? null : outer,
                                });
                              }}
                            >
                              <ListPlus aria-hidden size={16} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`断开 ${keyText(c.host)}`}
                            title="断开"
                            onClick={() => {
                              close(c.id);
                            }}
                          >
                            <X aria-hidden size={16} />
                          </button>
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {end < rows.length && <tr aria-hidden style={{ height: (rows.length - end) * ROW }} />}
              </tbody>
            </table>
          </div>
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
    </>
  );
}

function speedOf(c: ConnectionView): number {
  return c.downloadSpeed + c.uploadSpeed;
}
