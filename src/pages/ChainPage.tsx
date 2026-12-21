import { ChevronRight, CircleAlert, Link2, Pencil, Plus, RotateCw, Trash2, Unlink, Zap } from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';

import { LatencyDot } from '../components/LatencyDot';
import { RegionBadge } from '../components/RegionBadge';
import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import { useRouting } from '../hooks/useRouting';
import { useToast } from '../hooks/useToast';
import {
  clearNodeFront,
  errorMessage,
  type ChainView,
  type Issue,
  type Node,
} from '../lib/ipc';
import { chainFlows, type FlowState, type Hop, type HopKind } from '../lib/chain';
import { BUTTON, ICON_BUTTON, PRIMARY_BUTTON } from '../lib/styles';
import { ChainDialog } from './proxy/ChainDialog';

interface ChainPageProps {
  /** 从状态栏定位过来的链式问题：id 是落地的 nodeId */
  focus: Issue['location'] | null;
  delays: DelaysController;
  main: MainExitController;
}

type DialogState = { kind: 'new' } | { kind: 'edit'; chain: ChainView } | null;

const HOP_KIND_TEXT: Record<HopKind, string> = {
  node: '节点',
  smart: '智能组',
  group: '代理组',
  unknown: '未知',
};

/** 连线颜色就是状态：生效实线，被拦截 / 落地缺失虚线 */
const FLOW_LINE: Record<FlowState, string> = {
  ok: 'border-accent-text',
  blocked: 'border-danger border-dashed',
  missing: 'border-warn border-dashed',
};

const FLOW_STATUS: Record<FlowState, { text: string; className: string }> = {
  ok: { text: '生效', className: 'text-ok' },
  blocked: { text: '已拦截', className: 'text-danger' },
  missing: { text: '不下发', className: 'text-warn' },
};

/** 箭头与连线同色：指向落地的那一小段线末端的箭头 */
const FLOW_ARROW: Record<FlowState, string> = {
  ok: 'text-accent-text',
  blocked: 'text-danger',
  missing: 'text-warn',
};

function landingState(chain: ChainView): FlowState {
  if (chain.nodeMissing) return 'missing';
  return chain.blocked !== null ? 'blocked' : 'ok';
}

/**
 * 链式代理页：按中转分组画「本机 → 中转 → 落地」。桌面专用，手机仍在代理页的链式面板里
 * （navigation.ts 的 NAV_ITEMS_ANDROID 去掉了这一页）。
 */
export function ChainPage({ focus, delays, main }: ChainPageProps) {
  const { state, reload } = useRouting();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const highlighted = focus?.kind === 'chain' ? focus.id : null;
  const ready = state.status === 'ready';

  // 定位到某个落地：数据到位后再滚（首次渲染还在读取中，卡片不存在）。依赖 focus 对象本身：
  // 同一个落地被再次定位时 App 会给一个新对象，数字依赖不会重跑，页面就停在旧位置
  useEffect(() => {
    if (focus?.kind !== 'chain' || !ready) return;
    const el = document.querySelector(`[data-landing="${String(focus.id)}"]`);
    // jsdom 没有 scrollIntoView：测试环境跳过，真实窗口里把落地点带进视区
    if (el !== null && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [focus, ready]);

  if (state.status === 'loading') return <p className="text-sm text-fg-muted">正在读取…</p>;
  if (state.status === 'error') {
    return (
      <p role="alert" className="text-sm text-danger">
        读取链式代理失败：{state.message}
      </p>
    );
  }

  const { routing, nodes } = state;
  const nodesByName = new Map(nodes.map((node) => [node.name, node]));
  const flows = chainFlows(
    routing.chains,
    nodes,
    routing.groups.map((group) => group.name),
    routing.smartGroups.map((smart) => smart.name),
  );
  // 测整条链：落地挂了 dialer-proxy，测速会走完中转；中转节点也一并测，方便看是哪一段慢
  const testable = [
    ...new Set(
      flows.flatMap((flow) => [
        ...(flow.state === 'ok' ? flow.landings.map((chain) => chain.nodeName) : []),
        ...flow.hops.filter((hop) => hop.kind === 'node').map((hop) => hop.name),
      ]),
    ),
  ];
  const testingCount = testable.filter((name) => delays.testing.has(name)).length;

  const clear = (chain: ChainView) => {
    setBusy(chain.nodeId);
    setError(null);
    clearNodeFront(chain.nodeId)
      .then(() => {
        reload();
      })
      .catch((err: unknown) => {
        setError(errorMessage(err));
      })
      .finally(() => {
        setBusy(null);
      });
  };

  const test = () => {
    delays.test(testable).catch((e: unknown) => {
      toast.show(errorMessage(e), { tone: 'error' });
    });
  };

  const renderHop = (hop: Hop) => {
    const node = nodesByName.get(hop.name);
    const current = main.selections[hop.name] ?? null;
    return (
      <div
        key={hop.name}
        className="flex h-14 w-44 min-w-28 shrink flex-col justify-center rounded-lg bg-surface px-3 shadow-sm"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {hop.kind === 'node' && <RegionBadge region={node?.region ?? null} />}
          <span className="truncate text-sm font-semibold" title={hop.name}>
            {hop.name}
          </span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-fg-muted">
          <span className="shrink-0">{HOP_KIND_TEXT[hop.kind]}</span>
          {hop.kind === 'node' ? (
            <LatencyDot delay={delays.delays[hop.name]} testing={delays.testing.has(hop.name)} />
          ) : current !== null ? (
            <span className="truncate" title={`当前 ${current}`}>
              当前 {current}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  const renderLanding = (chain: ChainView, index: number, count: number) => {
    const node: Node | undefined = nodesByName.get(chain.nodeName);
    const landing = landingState(chain);
    const status = FLOW_STATUS[landing];
    const source =
      chain.target !== null
        ? chain.subscriptionFront !== null
          ? `自己设置，覆盖订阅自带的「${chain.subscriptionFront}」`
          : '自己设置'
        : '订阅自带';
    const line = ['w-0 border-l', FLOW_LINE[landing]].join(' ');
    return (
      <li
        key={String(chain.nodeId)}
        data-landing={String(chain.nodeId)}
        aria-current={highlighted === chain.nodeId ? 'true' : undefined}
        className="relative pl-8"
      >
        {/* 分叉：上半段接上一行、下半段接下一行，中间在卡片中心（h-14 的一半）交点；
            只有一条时两段都不画，横线直接连到卡片 */}
        {index > 0 && <span aria-hidden className={['absolute top-0 left-0 h-7', line].join(' ')} />}
        {index < count - 1 && (
          // 伸进 8px 的行间距：落地列用 gap-2 隔开，不跨过去竖线就断了
          <span aria-hidden className={['absolute top-7 -bottom-2 left-0 h-auto', line].join(' ')} />
        )}
        {/* 分叉横线：从竖线伸到卡片，末端带一个箭头指进卡片；落地列左侧留 32px 给它 */}
        <span aria-hidden className={['absolute top-7 left-0 w-4 border-t', FLOW_LINE[landing]].join(' ')} />
        <ChevronRight
          aria-hidden
          size={14}
          className={['absolute top-7 left-4 -translate-y-1/2', FLOW_ARROW[landing]].join(' ')}
        />

        <div
          className={[
            'group flex h-14 min-w-0 flex-1 items-center gap-2 rounded-lg bg-surface px-3 shadow-sm',
            'max-w-96',
            highlighted === chain.nodeId ? 'ring-2 ring-accent' : '',
          ].join(' ')}
        >
          <RegionBadge region={node?.region ?? null} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-semibold" title={chain.nodeName}>
              {chain.nodeName}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs">
              <span className="truncate text-fg-muted" title={source}>
                {source}
              </span>
              <span className={['shrink-0', status.className].join(' ')}>{status.text}</span>
            </span>
          </div>
          <span className="shrink-0" title="整条链路的延迟（经中转）">
            <LatencyDot
              delay={chain.nodeMissing ? undefined : delays.delays[chain.nodeName]}
              testing={delays.testing.has(chain.nodeName)}
            />
          </span>
          <span
            className={[
              'flex shrink-0 items-center gap-0.5',
              // 指针设备上平时收起，悬停或焦点进来才出现；触屏没有悬停，常显
              'pointer-fine:pointer-events-none pointer-fine:opacity-0',
              'pointer-fine:group-hover:pointer-events-auto pointer-fine:group-hover:opacity-100',
              'pointer-fine:group-focus-within:pointer-events-auto pointer-fine:group-focus-within:opacity-100',
              'motion-safe:transition-opacity',
            ].join(' ')}
          >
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

        {chain.excludedFrom.length > 0 && (
          <p className="mt-1 text-xs text-fg-muted">
            已从{chain.excludedFrom.map((name) => `「${name}」`).join('、')}剔除
          </p>
        )}
        {chain.directInFront && (
          <p className="mt-1 text-xs text-warn">前置组里有 DIRECT，选中它时落地会直连</p>
        )}
        {chain.blocked !== null && (
          <p className="mt-1 flex items-start gap-1.5 text-xs text-danger">
            <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{chain.blocked}</span>
          </p>
        )}
        {chain.nodeMissing && (
          <p className="mt-1 text-xs text-warn">落地节点已不在订阅里，这条链不下发</p>
        )}
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={PRIMARY_BUTTON}
          onClick={() => {
            setDialog({ kind: 'new' });
          }}
        >
          <Plus aria-hidden size={15} />
          新增链式代理
        </button>
        <button
          type="button"
          className={BUTTON}
          disabled={testable.length === 0 || testingCount > 0}
          onClick={test}
        >
          {testingCount > 0 ? (
            <RotateCw aria-hidden size={14} className="motion-safe:animate-spin" />
          ) : (
            <Zap aria-hidden size={14} />
          )}
          {testingCount > 0
            ? `测速中 ${String(testable.length - testingCount)} / ${String(testable.length)}`
            : '测速'}
        </button>
        <span className="flex-1" />
        <span className="text-xs text-fg-muted">共 {String(routing.chains.length)} 条</span>
      </div>

      {error !== null && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      {flows.length === 0 ? (
        <p className="flex items-start gap-1.5 text-sm text-fg-muted">
          <Link2 aria-hidden size={14} className="mt-0.5 shrink-0" />
          还没有链式代理。给自建或住宅 IP 节点设一个前置，流量先经前置再从它出去。
        </p>
      ) : (
        <ul aria-label="链式代理列表" className="flex flex-col gap-4">
          {flows.map((flow) => (
            <li key={flow.key} className="flex min-w-0 items-start">
              {/* 本机和中转在一条横线上，高度与落地卡片一致，连线正好落在卡片中心。
                  中转段可以收缩：多跳时先压缩中转宽度，落地列有下限，名字和延迟才不会被挤扁 */}
              <div className="flex h-14 min-w-0 shrink items-center">
                <span className="shrink-0 rounded-md bg-surface-2 px-2 text-xs leading-6 font-medium whitespace-nowrap text-fg-muted">
                  本机
                </span>
                {flow.hops.map((hop) => (
                  <Fragment key={`${flow.key}:${hop.name}`}>
                    <Connector state={flow.state} />
                    {renderHop(hop)}
                  </Fragment>
                ))}
                {/* 中转之后只画线，不画箭头：箭头统一画在分叉横线末端，指进各自的落地。
                    不留 gap，这条线要和落地列 left-0 的分叉竖线接上 */}
                <span
                  aria-hidden
                  className={['h-0 w-3 shrink-0 border-t', FLOW_LINE[flow.state]].join(' ')}
                />
              </div>
              <ul className="flex min-w-68 flex-1 flex-col gap-2">
                {flow.landings.map((chain, index) =>
                  renderLanding(chain, index, flow.landings.length),
                )}
              </ul>
            </li>
          ))}
        </ul>
      )}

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
    </div>
  );
}

/** 两个卡片之间的连线：生效是强调色实线，被拦截断开（危险色虚线 + 断链图标），缺失是警示色虚线 */
function Connector({ state }: { state: FlowState }) {
  const line = ['h-0 w-4 shrink-0 border-t', FLOW_LINE[state]].join(' ');
  if (state === 'blocked') {
    return (
      <>
        <span aria-hidden className={line} />
        <Unlink aria-hidden size={14} className="shrink-0 text-danger" />
      </>
    );
  }
  return (
    <>
      <span aria-hidden className={line} />
      <ChevronRight
        aria-hidden
        size={14}
        className={['shrink-0', state === 'ok' ? 'text-accent-text' : 'text-warn'].join(' ')}
      />
    </>
  );
}
