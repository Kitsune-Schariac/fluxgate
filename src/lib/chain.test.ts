import { describe, expect, it } from 'vitest';

import { chainFlows } from './chain';
import type { ChainView, Node } from './ipc';

const nodes: Node[] = [
  { id: 1, name: '香港 HKT 01', type: 'vless', region: 'HK', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '东京 IEPL 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 3, name: '美国 洛杉矶 03', type: 'hysteria2', region: 'US', subscriptionId: 2, subscriptionName: '机场B' },
  { id: 4, name: '新加坡 02', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const groups = ['自动选择', '美国出口'];
const smartGroups = ['日本智能', '美国出口'];

function chain(patch: Partial<ChainView> & Pick<ChainView, 'nodeId' | 'nodeName'>): ChainView {
  return {
    nodeMissing: false,
    target: null,
    subscriptionFront: null,
    front: null,
    blocked: null,
    excludedFrom: [],
    directInFront: false,
    ...patch,
  };
}

describe('chainFlows', () => {
  it('keeps a single hop in one row', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 3,
          nodeName: '美国 洛杉矶 03',
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: '香港 HKT 01',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows).toHaveLength(1);
    expect(flows[0]?.state).toBe('ok');
    expect(flows[0]?.hops).toEqual([{ name: '香港 HKT 01', kind: 'node' }]);
    expect(flows[0]?.landings.map((landing) => landing.nodeName)).toEqual(['美国 洛杉矶 03']);
    expect(flows[0]?.reason).toBeNull();
  });

  it('merges landings that share the same front and sorts them by name', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 3,
          nodeName: '美国 洛杉矶 03',
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: '香港 HKT 01',
        }),
        chain({
          nodeId: 2,
          nodeName: '东京 IEPL 01',
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: '香港 HKT 01',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows).toHaveLength(1);
    expect(flows[0]?.landings.map((landing) => landing.nodeName)).toEqual([
      '东京 IEPL 01',
      '美国 洛杉矶 03',
    ]);
  });

  it('expands a multi-hop path with the closest hop last', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 3,
          nodeName: '美国 洛杉矶 03',
          target: { kind: 'node', id: 2, name: '东京 IEPL 01' },
          front: '东京 IEPL 01',
        }),
        chain({
          nodeId: 2,
          nodeName: '东京 IEPL 01',
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: '香港 HKT 01',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    const landingRow = flows.find((flow) =>
      flow.landings.some((landing) => landing.nodeName === '美国 洛杉矶 03'),
    );
    expect(landingRow?.hops).toEqual([
      { name: '香港 HKT 01', kind: 'node' },
      { name: '东京 IEPL 01', kind: 'node' },
    ]);
  });

  it('stops when a chain loops back to an earlier node', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 3,
          nodeName: '美国 洛杉矶 03',
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: '香港 HKT 01',
        }),
        chain({
          nodeId: 1,
          nodeName: '香港 HKT 01',
          target: { kind: 'node', id: 3, name: '美国 洛杉矶 03' },
          front: '美国 洛杉矶 03',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows).toHaveLength(2);
    const usRow = flows.find((flow) =>
      flow.landings.some((landing) => landing.nodeName === '美国 洛杉矶 03'),
    );
    expect(usRow?.hops).toEqual([{ name: '香港 HKT 01', kind: 'node' }]);
    const hkRow = flows.find((flow) =>
      flow.landings.some((landing) => landing.nodeName === '香港 HKT 01'),
    );
    expect(hkRow?.hops).toEqual([{ name: '美国 洛杉矶 03', kind: 'node' }]);
  });

  it('caps a very long path at eight hops', () => {
    // 0 ← 1 ← … ← 10：落地 10 一路往前追，最多画 8 跳
    const chainNodes: Node[] = Array.from({ length: 11 }, (_, index) => ({
      id: index,
      name: `节点 ${String(index)}`,
      type: 'vless',
      region: 'HK',
      subscriptionId: 1,
      subscriptionName: '机场A',
    }));
    const chains = Array.from({ length: 11 }, (_, index) =>
      index === 0
        ? chain({ nodeId: 0, nodeName: '节点 0' })
        : chain({
            nodeId: index,
            nodeName: `节点 ${String(index)}`,
            target: { kind: 'node', id: index - 1, name: `节点 ${String(index - 1)}` },
            front: `节点 ${String(index - 1)}`,
          }),
    );

    const flows = chainFlows(chains, chainNodes, [], []);
    const top = flows.find((flow) =>
      flow.landings.some((landing) => landing.nodeName === '节点 10'),
    );
    expect(top?.hops).toHaveLength(8);
    expect(top?.hops[0]?.name).toBe('节点 2');
  });

  it('keeps the intended front and the reason on a blocked chain', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 4,
          nodeName: '新加坡 02',
          target: { kind: 'group', name: '已经删掉的组' },
          blocked: '前置代理组「已经删掉的组」不存在',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows[0]?.state).toBe('blocked');
    expect(flows[0]?.hops).toEqual([{ name: '已经删掉的组', kind: 'group' }]);
    expect(flows[0]?.reason).toBe('前置代理组「已经删掉的组」不存在');
  });

  it('marks a landing that left the subscription as missing', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 9,
          nodeName: '已经不在的落地',
          nodeMissing: true,
          target: { kind: 'node', id: 1, name: '香港 HKT 01' },
          front: null,
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows[0]?.state).toBe('missing');
    expect(flows[0]?.hops).toEqual([{ name: '香港 HKT 01', kind: 'node' }]);
    expect(flows[0]?.reason).toBe('落地节点已不在订阅里');
  });

  it('guesses the kind of a subscription front by node, smart group, then group', () => {
    const flows = chainFlows(
      [
        chain({ nodeId: 3, nodeName: '美国 洛杉矶 03', subscriptionFront: '香港 HKT 01', front: '香港 HKT 01' }),
        chain({ nodeId: 2, nodeName: '东京 IEPL 01', subscriptionFront: '日本智能', front: '日本智能' }),
        chain({ nodeId: 4, nodeName: '新加坡 02', subscriptionFront: '自动选择', front: '自动选择' }),
        chain({ nodeId: 1, nodeName: '香港 HKT 01', subscriptionFront: '不存在的东西', front: '不存在的东西' }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    // 每条链自己也可能是别人的前置：只看紧挨落地的那一跳（hops 的最后一跳）
    const kindOf = (name: string) =>
      flows.find((flow) => flow.landings.some((landing) => landing.nodeName === name))?.hops.at(-1)?.kind;
    expect(kindOf('美国 洛杉矶 03')).toBe('node');
    expect(kindOf('东京 IEPL 01')).toBe('smart');
    expect(kindOf('新加坡 02')).toBe('group');
    expect(kindOf('香港 HKT 01')).toBe('unknown');
  });

  it('draws a chain without any front as a direct landing', () => {
    const flows = chainFlows([chain({ nodeId: 3, nodeName: '美国 洛杉矶 03' })], nodes, groups, smartGroups);
    expect(flows[0]?.hops).toEqual([]);
  });

  it('does not merge the same front when one of them is blocked', () => {
    const flows = chainFlows(
      [
        chain({
          nodeId: 3,
          nodeName: '美国 洛杉矶 03',
          target: { kind: 'group', name: '自动选择' },
          front: '自动选择',
        }),
        chain({
          nodeId: 4,
          nodeName: '新加坡 02',
          target: { kind: 'group', name: '自动选择' },
          blocked: '前置组「自动选择」里全是失效节点',
        }),
      ],
      nodes,
      groups,
      smartGroups,
    );

    expect(flows).toHaveLength(2);
    expect(flows.map((flow) => flow.state)).toEqual(['ok', 'blocked']);
  });
});
