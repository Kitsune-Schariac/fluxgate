import { describe, expect, it } from 'vitest';

import { followSelection, matchTarget, resolveMainExit } from './mainExit';

const groups = [{ name: '节点选择' }, { name: '流媒体' }, { name: 'AI' }];
const baseRules = ['GEOSITE,openai,AI', 'GEOIP,CN,DIRECT', 'MATCH,节点选择'];

describe('mainExit', () => {
  it('uses the group that MATCH points to by default', () => {
    expect(resolveMainExit({ groups, baseRules, pinned: null, mode: 'rule' })).toEqual({
      kind: 'group',
      name: '节点选择',
      pinned: false,
      pinBroken: false,
    });
  });

  it('prefers a pinned group that still exists', () => {
    expect(resolveMainExit({ groups, baseRules, pinned: '流媒体', mode: 'rule' })).toEqual({
      kind: 'group',
      name: '流媒体',
      pinned: true,
      pinBroken: false,
    });
  });

  it('falls back to MATCH and reports a pin that disappeared', () => {
    expect(resolveMainExit({ groups, baseRules, pinned: '已删除', mode: 'rule' })).toEqual({
      kind: 'group',
      name: '节点选择',
      pinned: false,
      pinBroken: true,
    });
  });

  it('is direct when MATCH goes to DIRECT or there is no base', () => {
    expect(
      resolveMainExit({ groups, baseRules: ['MATCH,DIRECT'], pinned: null, mode: 'rule' }),
    ).toEqual({ kind: 'direct', pinBroken: false });
    expect(resolveMainExit({ groups: [], baseRules: [], pinned: null, mode: 'direct' })).toEqual({
      kind: 'direct',
      pinBroken: false,
    });
  });

  it('is GLOBAL in global mode regardless of pin', () => {
    expect(resolveMainExit({ groups, baseRules, pinned: '流媒体', mode: 'global' })).toEqual({
      kind: 'global',
    });
  });

  it('reads the last MATCH rule and tolerates spaces', () => {
    expect(matchTarget(['MATCH,旧', 'DOMAIN,a.com,AI', ' match , 新组 '])).toBe('新组');
    expect(matchTarget(['DOMAIN,a.com,AI'])).toBeNull();
  });
});

describe('followSelection', () => {
  it('walks nested groups down to the node', () => {
    const selections = { 节点选择: '自动选择', 自动选择: '东京 01' };
    expect(followSelection(selections, '节点选择')).toBe('东京 01');
    expect(followSelection(selections, '东京 01')).toBe('东京 01');
  });

  it('stops when groups select each other', () => {
    expect(followSelection({ A: 'B', B: 'A' }, 'A')).toBe('A');
  });
});
