import { describe, expect, it } from 'vitest';

import { formatRate, formatScore, formatTime, isAlertState, sortNodes } from './engine';
import type { NodeEval, NodeStatus } from './ipc';

function node(name: string, status: NodeStatus, score: number | null): NodeEval {
  return {
    nodeId: 0,
    name,
    status,
    score,
    metrics: {
      latencyLast: 0,
      latencyP50: 0,
      latencyAvg: 0,
      jitter: 0,
      failRate10m: 0,
      failRate1h: 0,
      samples1h: 0,
      consecutiveFails: 0,
    },
  };
}

describe('sortNodes', () => {
  it('puts available nodes first by ascending score and keeps pool order for the rest', () => {
    const nodes = [
      node('down', 'down', 1),
      node('b', 'ok', 200),
      node('none', 'noData', null),
      node('a', 'ok', 100),
      node('err', 'scoreError', null),
    ];
    expect(sortNodes(nodes).map((n) => n.name)).toEqual(['a', 'b', 'down', 'none', 'err']);
    expect(nodes[0]?.name).toBe('down');
  });
});

describe('formatting', () => {
  it('formats rates, scores and times', () => {
    expect(formatRate(0)).toBe('0%');
    expect(formatRate(1)).toBe('100%');
    expect(formatRate(0.0234)).toBe('2.3%');
    expect(formatScore(null)).toBe('—');
    expect(formatScore(120)).toBe('120');
    expect(formatScore(120.456)).toBe('120.46');

    const now = new Date(2026, 10, 9, 15, 0, 0);
    const today = new Date(2026, 10, 9, 9, 5, 7).getTime() / 1000;
    const earlier = new Date(2026, 10, 1, 9, 5, 7).getTime() / 1000;
    expect(formatTime(today, now)).toBe('09:05:07');
    expect(formatTime(earlier, now)).toBe('11月1日 09:05:07');
  });

  it('marks states that need attention', () => {
    expect(isAlertState('allDown')).toBe(true);
    expect(isAlertState('coreStopped')).toBe(true);
    expect(isAlertState('running')).toBe(false);
    expect(isAlertState('coldStart')).toBe(false);
  });
});
