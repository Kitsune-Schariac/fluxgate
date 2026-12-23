import { CircleAlert, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { Region } from '../../components/ui';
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

/** 手机代理页选「链式代理」时的面板：集中列出所有链，改设置不用在几百个节点里翻 */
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
    <section aria-label="链式代理" className="card card-list">
      <header className="card-head">
        <h2>{chains.length} 条链</h2>
        <button
          type="button"
          className={BUTTON}
          onClick={() => {
            setDialog({ kind: 'new' });
          }}
        >
          <Plus aria-hidden size={16} />
          新增
        </button>
      </header>

      {error !== null && (
        <p role="alert" className="flex items-start gap-2 pb-3 text-xs text-danger">
          <CircleAlert aria-hidden size={16} className="shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      {chains.length === 0 ? (
        <p className="pb-3 text-fg-muted">
          给自建或住宅 IP 节点设一个前置，流量先经前置再从它出去。
        </p>
      ) : (
        <ul aria-label="链式代理列表">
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
              <li key={String(chain.nodeId)} className="flex flex-col gap-1 border-t border-rule py-2">
                <div className="flex items-center gap-3">
                  <Region code={node?.region} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{chain.nodeName}</span>
                    <span
                      className={['block truncate text-xs', blocked ? 'text-danger' : 'text-fg-muted'].join(' ')}
                    >
                      {chain.nodeMissing ? '落地节点已不在订阅里' : `先经 ${frontText}`}
                    </span>
                  </span>
                  {chain.nodeMissing ? (
                    <span className="tag tag-warn">不下发</span>
                  ) : blocked ? (
                    <span className="tag tag-bad">已拦截</span>
                  ) : null}
                  <span className="-mr-3 flex shrink-0">
                    {!chain.nodeMissing && (
                      <button
                        type="button"
                        aria-label={`修改「${chain.nodeName}」的链式代理`}
                        className={ICON_BUTTON}
                        disabled={busy !== null}
                        onClick={() => {
                          setDialog({ kind: 'edit', chain });
                        }}
                      >
                        <Pencil aria-hidden size={16} />
                      </button>
                    )}
                    {chain.target !== null && (
                      <button
                        type="button"
                        aria-label={`清除「${chain.nodeName}」的链式代理设置`}
                        className={ICON_BUTTON}
                        disabled={busy !== null}
                        onClick={() => {
                          clear(chain);
                        }}
                      >
                        <Trash2 aria-hidden size={16} />
                      </button>
                    )}
                  </span>
                </div>
                {/* 和名称对齐：地区代码 28 加间距 12 */}
                <div className="flex flex-col gap-1 pl-10 text-xs break-words text-fg-muted">
                  <p>
                    {source}
                    {!chain.nodeMissing && !blocked && <span className="ml-2 text-ok">生效</span>}
                  </p>
                  {chain.excludedFrom.length > 0 && (
                    <p>已从{chain.excludedFrom.map((name) => `「${name}」`).join('、')}剔除</p>
                  )}
                  {chain.directInFront && (
                    <p className="text-warn">前置组里有 DIRECT，选中它时落地会直连</p>
                  )}
                  {chain.blocked !== null && <p className="text-danger">{chain.blocked}</p>}
                </div>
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
