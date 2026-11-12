import { describe, expect, it } from 'vitest';

import type { Group, Node, Provider } from './ipc';
import {
  defaultRule,
  groupIdOf,
  memberKernelName,
  memberLabel,
  moveItem,
  nodesBySubscription,
  pageOfIssue,
  rulePayloadText,
  ruleTypeInfo,
  targetLabel,
} from './orchestration';

const groups: Group[] = [
  { id: 3, name: '日本', definition: { kind: 'manual', members: [], pool: null } },
];
const nodes: Node[] = [
  { id: 1, name: '东京 01', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: 'A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 2, subscriptionName: 'B' },
  { id: 4, name: '大阪 02', type: 'ss', region: 'JP', subscriptionId: 1, subscriptionName: 'A' },
];
const providers: Provider[] = [
  {
    id: 10,
    name: '广告',
    url: 'https://example.com/a.yaml',
    behavior: 'domain',
    format: 'yaml',
    intervalSec: 0,
    via: null,
  },
];

describe('orchestration helpers', () => {
  it('parses group references', () => {
    expect(groupIdOf('group:12')).toBe(12);
    expect(groupIdOf('node:12')).toBeNull();
    expect(groupIdOf('DIRECT')).toBeNull();
  });

  it('labels targets and members, including deleted references', () => {
    expect(targetLabel('DIRECT', groups)).toBe('直连');
    expect(targetLabel('REJECT', groups)).toBe('拒绝');
    expect(targetLabel('group:3', groups)).toBe('日本');
    expect(targetLabel('group:99', groups)).toBe('已删除的组');
    expect(memberLabel('node:1', nodes, groups)).toBe('东京 01');
    expect(memberLabel('node:404', nodes, groups)).toBe('已不在订阅里的节点');
    expect(memberLabel('group:3', nodes, groups)).toBe('日本');
  });

  it('maps members to kernel names', () => {
    expect(memberKernelName('DIRECT', nodes, groups)).toBe('DIRECT');
    expect(memberKernelName('node:2', nodes, groups)).toBe('新加坡 01');
    expect(memberKernelName('group:3', nodes, groups)).toBe('日本');
    expect(memberKernelName('node:404', nodes, groups)).toBeNull();
  });

  it('shows provider name for RULE-SET payloads', () => {
    expect(rulePayloadText({ ...defaultRule(), ruleType: 'RULE-SET', payload: '10' }, providers)).toBe(
      '广告',
    );
    expect(rulePayloadText({ ...defaultRule(), ruleType: 'RULE-SET', payload: '11' }, providers)).toBe(
      '已删除的规则集',
    );
    expect(rulePayloadText({ ...defaultRule(), payload: 'a.com' }, providers)).toBe('a.com');
  });

  it('knows which rule types support no-resolve', () => {
    expect(ruleTypeInfo('IP-CIDR').noResolve).toBe(true);
    expect(ruleTypeInfo('DOMAIN').noResolve).toBe(false);
  });

  it('routes issues to pages', () => {
    expect(pageOfIssue('group')).toBe('orchestration');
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

  it('moves items within bounds only', () => {
    expect(moveItem(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
    expect(moveItem(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
  });
});
