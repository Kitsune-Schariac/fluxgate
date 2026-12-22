import { describe, expect, it } from 'vitest';

import { matchNode } from './nodes';

describe('matchNode', () => {
  it('matches the name, the Chinese region name and the whole region code', () => {
    expect(matchNode('', '东京 01', 'JP')).toBe(true);
    expect(matchNode(' iepl ', '东京 IEPL 01', null)).toBe(true);
    expect(matchNode('日本', 'Tokyo 01', 'JP')).toBe(true);
    expect(matchNode('jp', 'Tokyo 01', 'JP')).toBe(true);
  });

  it('does not match part of a region code', () => {
    expect(matchNode('s', 'node-1', 'US')).toBe(false);
    expect(matchNode('香港', 'node-1', null)).toBe(false);
  });
});
