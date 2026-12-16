import { CircleAlert, Link2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { RegionBadge } from '../../components/RegionBadge';
import {
  clearNodeFront,
  errorMessage,
  type ChainView,
  type GroupView,
  type Node,
} from '../../lib/ipc';
import { targetLabel } from '../../lib/routing';
import { BUTTON, ICON_BUTTON } from '../../lib/styles';
import { ChainDialog } from './ChainDialog';

interface ChainPanelProps {
  chains: readonly ChainView[];
  nodes: readonly Node[];
  groups: readonly GroupView[];
  onChanged: () => void;
}

type DialogState = { kind: 'new' } | { kind: 'edit'; chain: ChainView } | null;

/** 代理页右栏的链式面板：集中列出所有链，改设置不用在几百个节点里翻 */
export function ChainPanel({ chains, nodes, groups, onChanged }: ChainPanelProps) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nodesByName = new Map(nodes.map((n) => [n.name, n]));

  const clear = (chain: ChainView) => {
    setBusy(chain.nodeId);
    setError(null);
    clearNodeFront(chain.nodeId)
      .then(onChanged)
      .catch((err: unknown) => {
        setError(errorMessage(err));
      })
      .finally(() => {
        setBusy(null);
      });
  };

  return (
    <section
      aria-label="链式代理"
      className="flex flex-col gap-3 rounded-xl bg-surface p-4 shadow-sm"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-base font-semibold">链式代理</h2>
        <span className="text-xs text-fg-muted">{chains.length} 条</span>
        <span className="flex-1" />
        <button
          type="button"
          className={BUTTON}
          onClick={() => {
            setDialog({ kind: 'new' });
          }}
        >
          <Plus aria-hidden size={14} />
          新增
        </button>
      </header>

      {error !== null && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      {chains.length === 0 ? (
        <p className="flex items-start gap-1.5 text-sm text-fg-muted">
          <Link2 aria-hidden size={14} className="mt-0.5 shrink-0" />
          给自建或住宅 IP 节点设一个前置，流量先经前置再从它出去。
        </p>
      ) : (
        <ul className="flex flex-col gap-0.5" aria-label="链式代理列表">
          {chains.map((chain) => {
            const node = nodesByName.get(chain.nodeName) ?? null;
            const blocked = chain.blocked !== null;
            const frontText =
              chain.front ??
              (chain.target !== null
                ? targetLabel(chain.target)
                : (chain.subscriptionFront ?? '—'));
            const source =
              chain.target !== null
                ? chain.subscriptionFront !== null
                  ? `自己设置，覆盖订阅自带的「${chain.subscriptionFront}」`
                  : '自己设置'
                : '订阅自带';
            return (
              <li
                key={String(chain.nodeId)}
                className="flex flex-col gap-1 rounded-lg px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <RegionBadge region={node?.region ?? null} />
                  <span className="min-w-0 truncate text-sm font-semibold">{chain.nodeName}</span>
                  <span aria-hidden className="text-fg-muted">
                    →
                  </span>
                  <span
                    className={[
                      'min-w-0 truncate text-sm',
                      blocked ? 'text-danger' : '',
                      chain.nodeMissing ? 'text-fg-muted' : '',
                    ].join(' ')}
                  >
                    {chain.nodeMissing ? '落地节点已不在订阅里' : frontText}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-1">
                    {!chain.nodeMissing && (
                      <button
                        type="button"
                        aria-label={`修改「${chain.nodeName}」的链式代理`}
                        title="修改"
                        className={ICON_BUTTON}
                        disabled={busy !== null}
                        onClick={() => {
                          setDialog({ kind: 'edit', chain });
                        }}
                      >
                        <Pencil aria-hidden size={15} />
                      </button>
                    )}
                    {chain.target !== null && (
                      <button
                        type="button"
                        aria-label={`清除「${chain.nodeName}」的链式代理设置`}
                        title="清除设置"
                        className={ICON_BUTTON}
                        disabled={busy !== null}
                        onClick={() => {
                          clear(chain);
                        }}
                      >
                        <Trash2 aria-hidden size={15} />
                      </button>
                    )}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                  <span className="text-fg-muted">{source}</span>
                  {chain.nodeMissing ? (
                    <span className="text-warn">不下发</span>
                  ) : blocked ? (
                    <span className="text-danger">已拦截</span>
                  ) : (
                    <span className="text-ok">生效</span>
                  )}
                  {chain.excludedFrom.length > 0 && (
                    <span className="text-fg-muted">
                      已从{chain.excludedFrom.map((name) => `「${name}」`).join('、')}剔除
                    </span>
                  )}
                  {chain.directInFront && (
                    <span className="text-warn">前置组里有 DIRECT，选中它时落地会直连</span>
                  )}
                </div>
                {chain.blocked !== null && (
                  <p className="flex items-start gap-1.5 text-xs text-danger">
                    <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 break-words">{chain.blocked}</span>
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {dialog !== null && (
        <ChainDialog
          chain={dialog.kind === 'edit' ? dialog.chain : null}
          nodes={nodes}
          groups={groups}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={() => {
            setDialog(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}
