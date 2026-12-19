import { describe, expect, it } from 'vitest';

import { indexAtCenters, reorderTo } from './reorder';

describe('reorderTo', () => {
  const order = [10, 20, 30, 40];

  it('moves an item down and keeps the others in order', () => {
    expect(reorderTo(order, 10, 2)).toEqual([20, 30, 10, 40]);
  });

  it('moves an item up', () => {
    expect(reorderTo(order, 40, 0)).toEqual([40, 10, 20, 30]);
  });

  it('keeps the order when the item lands where it already was', () => {
    expect(reorderTo(order, 20, 1)).toEqual([10, 20, 30, 40]);
  });

  it('clamps a drop outside the list to the ends', () => {
    expect(reorderTo(order, 10, -3)).toEqual([10, 20, 30, 40]);
    expect(reorderTo(order, 10, 99)).toEqual([20, 30, 40, 10]);
  });

  it('ignores an unknown id and never mutates the input', () => {
    expect(reorderTo(order, 999, 0)).toEqual([10, 20, 30, 40]);
    reorderTo(order, 10, 3);
    expect(order).toEqual([10, 20, 30, 40]);
  });
});

describe('indexAtCenters', () => {
  const centers = [40, 80, 120];

  it('picks the nearest row', () => {
    expect(indexAtCenters(centers, 0)).toBe(0);
    expect(indexAtCenters(centers, 70)).toBe(1);
    expect(indexAtCenters(centers, 200)).toBe(2);
  });

  it('prefers the upper row on a tie', () => {
    expect(indexAtCenters(centers, 60)).toBe(0);
  });

  it('falls back to the first row for an empty list', () => {
    expect(indexAtCenters([], 100)).toBe(0);
  });
});
