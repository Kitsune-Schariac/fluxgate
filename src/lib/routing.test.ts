import { describe, expect, it } from 'vitest';

import type { Node, Target } from './ipc';
import {
  defaultRule,
  nodesBySubscription,
  pageOfIssue,
  parseBaseRule,
  ruleTypeInfo,
  targetKey,
  targetLabel,
} from './routing';

const nodes: Node[] = [
  { id: 1, name: '东京 01', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: 'A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 2, subscriptionName: 'B' },
  { id: 4, name: '大阪 02', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: 'A' },
];

describe('targets', () => {
  it('labels every target shape, including ones that disappeared from the base', () => {
    expect(targetLabel({ kind: 'direct' })).toBe('直连');
    expect(targetLabel({ kind: 'reject' })).toBe('拒绝');
    expect(targetLabel({ kind: 'group', name: '节点选择' })).toBe('节点选择');
    // 失效的组不会在底里出现，仍显示保存时的名称，方便用户认出来
    expect(targetLabel({ kind: 'group', name: '已删掉的组' })).toBe('已删掉的组');
    expect(targetLabel({ kind: 'node', id: 1, name: '东京 01' })).toBe('东京 01');
    // 智能组被删后规则里只剩名称快照，照样显示出来
    expect(targetLabel({ kind: 'smart', id: 3, name: '美国稳定' })).toBe('美国稳定');
  });

  it('keys smart groups by id, apart from base groups and nodes of the same name or id', () => {
    const smart: Target = { kind: 'smart', id: 1, name: '东京 01' };
    expect(targetKey(smart)).not.toBe(targetKey({ kind: 'node', id: 1, name: '东京 01' }));
    expect(targetKey(smart)).not.toBe(targetKey({ kind: 'group', name: '东京 01' }));
    // 改名不换 id，选择器里仍认得出是同一个
    expect(targetKey(smart)).toBe(targetKey({ kind: 'smart', id: 1, name: '改过的名字' }));
  });

  it('keys node targets by id so same-name nodes do not collapse', () => {
    const a: Target = { kind: 'node', id: 1, name: '东京 01' };
    const b: Target = { kind: 'node', id: 2, name: '东京 01' };
    const group: Target = { kind: 'group', name: '东京 01' };
    expect(targetKey(a)).not.toBe(targetKey(b));
    expect(targetKey(a)).not.toBe(targetKey(group));
    expect(targetKey({ kind: 'direct' })).toBe('direct');
  });

  it('defaults new rules to direct', () => {
    expect(defaultRule()).toEqual({
      ruleType: 'DOMAIN-SUFFIX',
      payload: '',
      target: { kind: 'direct' },
      noResolve: false,
      enabled: true,
    });
  });
});

describe('parseBaseRule', () => {
  it('splits type, payload and target', () => {
    expect(parseBaseRule('DOMAIN-SUFFIX,google.com,节点选择')).toEqual({
      kind: 'split',
      text: 'DOMAIN-SUFFIX,google.com,节点选择',
      type: 'DOMAIN-SUFFIX',
      payload: 'google.com',
      target: '节点选择',
    });
    expect(parseBaseRule('RULE-SET,广告,REJECT')).toMatchObject({ payload: '广告', target: 'REJECT' });
  });

  it('treats MATCH as a type plus target without payload', () => {
    expect(parseBaseRule('MATCH,DIRECT')).toMatchObject({
      kind: 'split',
      type: 'MATCH',
      payload: '',
      target: 'DIRECT',
    });
  });

  it('keeps modifiers with the payload', () => {
    expect(parseBaseRule('IP-CIDR,10.0.0.0/8,DIRECT,no-resolve')).toMatchObject({
      payload: '10.0.0.0/8,no-resolve',
      target: 'DIRECT',
    });
  });

  it('keeps composite rules whole', () => {
    for (const line of [
      'AND,((DOMAIN,a.com),(NETWORK,tcp)),DIRECT',
      'OR,((DOMAIN-SUFFIX,a.com),(DOMAIN-SUFFIX,b.com)),REJECT',
      'NOT,((DOMAIN-SUFFIX,a.com)),DIRECT',
      'SUB-RULE,(NETWORK,tcp),DIRECT',
    ]) {
      expect(parseBaseRule(line)).toEqual({ kind: 'raw', text: line });
    }
  });

  it('keeps lines it cannot split whole', () => {
    expect(parseBaseRule('  MATCH  ')).toEqual({ kind: 'raw', text: 'MATCH' });
    expect(parseBaseRule('')).toEqual({ kind: 'raw', text: '' });
  });
});

describe('shared helpers', () => {
  it('knows which rule types support no-resolve', () => {
    expect(ruleTypeInfo('IP-CIDR').noResolve).toBe(true);
    expect(ruleTypeInfo('DOMAIN').noResolve).toBe(false);
  });

  it('routes issues to pages', () => {
    expect(pageOfIssue('group')).toBe('proxy');
    expect(pageOfIssue('chain')).toBe('chain');
    expect(pageOfIssue('rule')).toBe('rules');
    expect(pageOfIssue('settings')).toBe('rules');
    expect(pageOfIssue('override')).toBe('settings');
  });

  it('groups nodes by subscription in first-seen order', () => {
    expect(nodesBySubscription(nodes).map((g) => [g.name, g.nodes.map((n) => n.id)])).toEqual([
      ['A', [1, 4]],
      ['B', [2]],
    ]);
  });
});
