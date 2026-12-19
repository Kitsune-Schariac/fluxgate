// 长按拖动排序的位置计算：纯函数，页面和单测共用（frontend/quality-guidelines.md）。
// 只看顺序和坐标，不摸 DOM——jsdom 里量不出元素位置，能测的只有这些计算。

/**
 * 把 dragId 移到下标 to：其余项保持相对顺序。to 超出范围时夹到两端，
 * 拖到列表外也只会落到第一行 / 最后一行。
 */
export function reorderTo(order: readonly number[], dragId: number, to: number): number[] {
  const from = order.indexOf(dragId);
  if (from < 0) return [...order];
  const clamped = Math.min(Math.max(to, 0), order.length - 1);
  const next = order.filter((id) => id !== dragId);
  next.splice(clamped, 0, dragId);
  return next;
}

/**
 * 指针落在第几行：给每行的中心 y 坐标，取最近的一个。
 * 拖动时用它把手指位置换算成落点，比逐行判断 contain 简单，也不会在行间缝隙里落空。
 */
export function indexAtCenters(centers: readonly number[], y: number): number {
  if (centers.length === 0) return 0;
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  centers.forEach((center, index) => {
    const distance = Math.abs(center - y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  });
  return best;
}
