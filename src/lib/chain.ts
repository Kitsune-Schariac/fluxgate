// 链式代理的流向整理：把一条条链解成「本机 → 中转…… → 落地」，中转相同的落地合成一组。
// 纯函数，不引用 React，页面只负责画（frontend/directory-structure.md「lib」）。

import type { ChainView, Node, Target } from './ipc';
import { targetLabel } from './routing';

export type HopKind = 'node' | 'smart' | 'group' | 'unknown';

export interface Hop {
  name: string;
  kind: HopKind;
}

export type FlowState = 'ok' | 'blocked' | 'missing';

export interface ChainFlow {
  key: string;
  /** 从本机出发的第一跳在前：落地 ← 前置 ← 前置的前置…… */
  hops: Hop[];
  state: FlowState;
  /** 拦截原因 / 落地缺失说明 */
  reason: string | null;
  landings: ChainView[];
}

/** 往前追前置的上限：再长的链也只画这么多跳，剩下的当环处理 */
const MAX_HOPS = 8;

const MISSING_REASON = '落地节点已不在订阅里';

function targetKind(target: Target): HopKind {
  switch (target.kind) {
    case 'node':
      return 'node';
    case 'smart':
      return 'smart';
    case 'group':
      return 'group';
    // 前置只会是节点 / 智能组 / 代理组，直连和拒绝只出现在规则目标里
    case 'direct':
    case 'reject':
      return 'unknown';
  }
}

/**
 * 把链按「状态 + 中转路径」分组。chains 里已包含用户设置的、订阅自带的、落地已不在订阅里的三种，
 * 一条链一行；路径完全相同（共用同一个前置）的落地合成一行，页面只画一条流向。
 */
export function chainFlows(
  chains: readonly ChainView[],
  nodes: readonly Node[],
  groupNames: readonly string[],
  smartNames: readonly string[],
): ChainFlow[] {
  const nodeNames = new Set(nodes.map((node) => node.name));
  const groups = new Set(groupNames);
  const smarts = new Set(smartNames);
  // 节点名唯一：用它找「这个节点自己也挂了什么前置」
  const byLanding = new Map<string, ChainView>();
  for (const chain of chains) {
    if (!byLanding.has(chain.nodeName)) byLanding.set(chain.nodeName, chain);
  }

  // 用户设置过的前置知道自己的类型；订阅自带的只有名字，按节点 → 智能组 → 代理组猜
  const kindOf = (name: string, target: Target | null): HopKind => {
    if (target !== null) return targetKind(target);
    if (nodeNames.has(name)) return 'node';
    if (smarts.has(name)) return 'smart';
    if (groups.has(name)) return 'group';
    return 'unknown';
  };

  // 实际下发的值优先；被拦截 / 缺失时用意图中的前置，让人看出原本想经谁出去
  const frontOf = (chain: ChainView): string | null =>
    chain.front ?? (chain.target !== null ? targetLabel(chain.target) : chain.subscriptionFront);

  const hopsOf = (chain: ChainView, state: FlowState): Hop[] => {
    const front = frontOf(chain);
    if (front === null) return [];
    const hops: Hop[] = [{ name: front, kind: kindOf(front, chain.target) }];
    if (state !== 'ok') return hops;

    // 落地自己也算已访问：A → B、B → A 这种成环要停在第一跳
    const visited = new Set([chain.nodeName, front]);
    while (hops.length < MAX_HOPS) {
      const current = hops[0];
      if (current === undefined || current.kind !== 'node') break;
      // 前置本身也是一条链的落地时，流量还要先经它的前置：继续往前追
      const upstream = byLanding.get(current.name);
      if (upstream === undefined || upstream.front === null) break;
      // 它自己的链没生效（被拦截 / 节点缺失）时不会下发 dialer-proxy，追到这里为止
      if (upstream.blocked !== null || upstream.nodeMissing) break;
      if (visited.has(upstream.front)) break;
      visited.add(upstream.front);
      hops.unshift({ name: upstream.front, kind: kindOf(upstream.front, upstream.target) });
    }
    return hops;
  };

  const flows = new Map<string, ChainFlow>();
  for (const chain of chains) {
    const state: FlowState = chain.nodeMissing
      ? 'missing'
      : chain.blocked !== null
        ? 'blocked'
        : 'ok';
    const hops = hopsOf(chain, state);
    // 状态也进分组键：同样是「经香港出去」，被拦截的那条要单独画一条虚线
    const key = [state, ...hops.map((hop) => hop.name)].join('\u0000');
    const reason = state === 'missing' ? MISSING_REASON : chain.blocked;
    const flow = flows.get(key);
    if (flow === undefined) {
      flows.set(key, { key, hops, state, reason, landings: [chain] });
    } else {
      flow.landings.push(chain);
      if (flow.reason === null && reason !== null) flow.reason = reason;
    }
  }

  return [...flows.values()].map((flow) => ({
    ...flow,
    landings: [...flow.landings].sort((a, b) => a.nodeName.localeCompare(b.nodeName, 'zh-CN')),
  }));
}
