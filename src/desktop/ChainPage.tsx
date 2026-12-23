import { CircleAlert, Pencil, Plus, RotateCw, Trash2, Zap } from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';

import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { RoutingController } from '../hooks/useRouting';
import { useToast } from '../hooks/useToast';
import { chainFlows, type FlowState, type Hop, type HopKind } from '../lib/chain';
import { clearNodeFront, errorMessage, type ChainView, type Issue } from '../lib/ipc';
import { latencyText } from '../lib/latency';
import { followSelection } from '../lib/mainExit';
import { ChainDialog } from '../pages/proxy/ChainDialog';
import { Delay, Region } from '../components/ui';

type DialogState = { kind: 'new' } | { kind: 'edit'; chain: ChainView } | null;

const HOP_KIND_TEXT: Record<HopKind, string> = {
  node: '节点',
  smart: '智能组',
  group: '代理组',
  unknown: '未知',
};

const CHAIN_CLASS: Record<FlowState, string> = { ok: '', blocked: 'chain-bad', missing: 'chain-bad chain-missing' };

/** 落地牌子的高度和行距：分叉的路按它画 */
const ROW = 48;
const ROW_GAP = 12;

/** 链式代理：起点 → 中转 → 落地画成一条路。中转相同的落地画成岔路 */
export function ChainPage({
  focus,
  routing: { state, reload },
  delays,
  main,
}: {
  /** 定位过来的链式问题：id 是落地的 nodeId */
  focus: Issue['location'] | null;
  routing: RoutingController;
  delays: DelaysController;
  main: MainExitController;
}) {
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const highlighted = focus?.kind === 'chain' ? focus.id : null;
  const ready = state.status === 'ready';

  // 依赖 focus 对象本身：同一个落地被再次定位时 App 会给一个新对象，数字依赖不会重跑
  useEffect(() => {
    if (focus?.kind !== 'chain' || !ready) return;
    const el = document.querySelector(`[data-landing="${String(focus.id)}"]`);
    if (el !== null && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [focus, ready]);

  if (state.status !== 'ready') {
    return (
      <>
        <div className="bar">
          <h1 className="title">链式代理</h1>
        </div>
        {state.status === 'loading' ? (
          <p className="px-1 text-fg-muted">正在读取…</p>
        ) : (
          <p role="alert" className="px-1 text-danger">
            读取链式代理失败：{state.message}
          </p>
        )}
      </>
    );
  }

  const { routing, nodes } = state;
  const nodesByName = new Map(nodes.map((n) => [n.name, n]));
  const flows = chainFlows(
    routing.chains,
    nodes,
    routing.groups.map((g) => g.name),
    routing.smartGroups.map((s) => s.name),
  );
  // 测整条链：落地挂了前置，测速会走完中转；中转节点也一并测，方便看是哪一段慢
  const testable = [
    ...new Set(
      flows.flatMap((flow) => [
        ...(flow.state === 'ok' ? flow.landings.map((c) => c.nodeName) : []),
        ...flow.hops.filter((hop) => hop.kind === 'node').map((hop) => hop.name),
      ]),
    ),
  ];
  const testing = testable.filter((name) => delays.testing.has(name)).length;

  const clear = (chain: ChainView) => {
    setBusy(chain.nodeId);
    setError(null);
    clearNodeFront(chain.nodeId)
      .then(reload)
      .catch((e: unknown) => {
        setError(errorMessage(e));
      })
      .finally(() => {
        setBusy(null);
      });
  };

  const renderHop = (hop: Hop) => {
    const current = hop.kind === 'node' ? null : (main.selections[hop.name] ?? null);
    const final = current === null ? hop.name : followSelection(main.selections, current);
    return (
      <div className="hop" title={hop.name}>
        <Region code={nodesByName.get(final)?.region} />
        <span className="min-w-0">
          <span className="block truncate font-semibold">{hop.name}</span>
          <span className="block truncate text-xs text-fg-muted">
            {hop.kind === 'node'
              ? `节点，${delays.testing.has(hop.name) ? '测速中' : latencyText(delays.delays[hop.name])}`
              : current === null
                ? HOP_KIND_TEXT[hop.kind]
                : `现在走 ${current}`}
          </span>
        </span>
      </div>
    );
  };

  const renderLanding = (chain: ChainView, offset: number) => {
    const source =
      chain.target === null
        ? '订阅自带'
        : chain.subscriptionFront === null
          ? '自己设置'
          : `自己设置，覆盖订阅自带的「${chain.subscriptionFront}」`;
    const notes = [
      chain.excludedFrom.length > 0
        ? { tone: 'text-fg-muted', text: `已从${chain.excludedFrom.map((n) => `「${n}」`).join('、')}剔除` }
        : null,
      chain.directInFront
        ? { tone: 'text-warn', text: '前置组里有 DIRECT，选中它时落地会直连' }
        : null,
      chain.blocked === null ? null : { tone: 'text-danger', text: chain.blocked },
      chain.nodeMissing ? { tone: 'text-warn', text: '落地节点已不在订阅里，这条链不下发' } : null,
    ].filter((n) => n !== null);
    return (
      <li key={chain.nodeId} data-landing={String(chain.nodeId)}>
        <div className="flex">
          <Wire width={64} rise={offset} />
          <div
            aria-current={highlighted === chain.nodeId ? 'true' : undefined}
            className={['landing', highlighted === chain.nodeId ? 'located' : ''].join(' ')}
          >
            <Region code={nodesByName.get(chain.nodeName)?.region} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold" title={chain.nodeName}>
                {chain.nodeName}
              </span>
              <span className="block truncate text-xs text-fg-muted" title={source}>
                {source}
                {chain.blocked !== null && '，已拦截'}
                {chain.nodeMissing && '，不下发'}
              </span>
            </span>
            <span className="landing-ms" title="整条链路的延迟（经中转）">
              <Delay
                value={chain.nodeMissing ? undefined : delays.delays[chain.nodeName]}
                testing={delays.testing.has(chain.nodeName)}
              />
            </span>
            <span className="reveal">
              {!chain.nodeMissing && (
                <button
                  type="button"
                  aria-label={`修改「${chain.nodeName}」的链式代理`}
                  title="修改"
                  className="icon-btn"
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
                  title="清除设置"
                  className="icon-btn"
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
        </div>
        {notes.map((note) => (
          <p key={note.text} className={['mt-1 ml-19 text-xs break-words', note.tone].join(' ')}>
            {note.text}
          </p>
        ))}
      </li>
    );
  };

  return (
    <>
      <div className="bar">
        <h1 className="title">链式代理</h1>
        <span className="truncate text-xs text-fg-muted">流量先过中转，再从落地出去</span>
        <span className="flex-1" />
        <button
          type="button"
          className="btn"
          disabled={testable.length === 0 || testing > 0}
          onClick={() => {
            delays.test(testable).catch((e: unknown) => {
              toast.show(errorMessage(e), { tone: 'error' });
            });
          }}
        >
          {testing > 0 ? (
            <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />
          ) : (
            <Zap aria-hidden size={16} />
          )}
          {testing > 0 ? `测速中 ${String(testable.length - testing)} / ${String(testable.length)}` : '测速'}
        </button>
        <button
          type="button"
          className="btn btn-main"
          onClick={() => {
            setDialog({ kind: 'new' });
          }}
        >
          <Plus aria-hidden size={16} />
          新增链式代理
        </button>
      </div>

      {error !== null && (
        <p role="alert" className="flex items-start gap-2 px-1 text-danger">
          <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      <div className="page-scroll">
        {flows.length === 0 ? (
          <p className="px-1 text-fg-muted">
            还没有链式代理。给自建或住宅 IP 节点设一个前置，流量先经前置再从它出去。
          </p>
        ) : (
          <ul aria-label="链式代理列表" className="stack">
            {flows.map((flow) => (
              <li
                key={flow.key}
                className={['card chain', CHAIN_CLASS[flow.state]].join(' ')}
              >
                <div className="chain-path">
                  <span className="origin" title="本机">
                    <span className="sr-only">本机</span>
                  </span>
                  {flow.hops.map((hop) => (
                    <Fragment key={hop.name}>
                      <Wire width={36} rise={0} />
                      {renderHop(hop)}
                    </Fragment>
                  ))}
                </div>
                <ul className="flex min-w-0 flex-col gap-3">
                  {flow.landings.map((chain, i) =>
                    renderLanding(chain, landingOffset(flow.landings, i)),
                  )}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>

      {dialog !== null && (
        <ChainDialog
          chain={dialog.kind === 'edit' ? dialog.chain : null}
          nodes={nodes}
          groups={routing.groups}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={() => {
            setDialog(null);
            reload();
          }}
        />
      )}
    </>
  );
}

/** 第 i 个落地比第一个低多少：牌子高度 + 行距 + 前面各条底下的说明行 */
function landingOffset(landings: readonly ChainView[], index: number): number {
  return landings.slice(0, index).reduce((sum, chain) => {
    const notes =
      Number(chain.excludedFrom.length > 0) +
      Number(chain.directInFront) +
      Number(chain.blocked !== null) +
      Number(chain.nodeMissing);
    return sum + ROW + ROW_GAP + notes * 20;
  }, 0);
}

/** 一段路。rise：起点比终点高多少，用来从中转分岔到下面的落地 */
function Wire({ width, rise }: { width: number; rise: number }) {
  const y = ROW / 2;
  const d =
    rise === 0
      ? `M0 ${y}H${width}`
      : `M0 ${y - rise}C${width * 0.6} ${y - rise} ${width * 0.4} ${y} ${width} ${y}`;
  return (
    <svg aria-hidden width={width} height={ROW} className="wire">
      <path d={d} />
      <path d={d} />
    </svg>
  );
}
