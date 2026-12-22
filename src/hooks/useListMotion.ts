import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

import { EASE, reducedMotion } from '../desktop/motion';
import { currentShift } from '../lib/paneTransition';

const MOVE_MS = 320;
/** 挪动超过这么远就不整段滑：几十行同时横穿屏幕，文字会叠成一团 */
const FAR = 240;

/** el 变高变矮了 shift 像素（变矮为正）：它后面的兄弟从旧位置平移过来，不跳 */
export function slideFollowers(el: Element | null, shift: number): void {
  if (shift === 0 || reducedMotion()) return;
  let next = el?.nextElementSibling ?? null;
  while (next !== null) {
    // 挨着上一次还没停稳就又变了：从现在的位置接着走
    const start = currentShift(next).y + shift;
    next.animate([{ transform: `translateY(${start}px)` }, { transform: 'none' }], {
      duration: MOVE_MS,
      easing: EASE,
    });
    next = next.nextElementSibling;
  }
}

/**
 * 列表重排：顺序变了就让每一行从旧位置平移到新位置，新增的行淡入。
 * 行上要有 `data-motion-key`，列表自己要是定位元素（offsetTop 才以它为准）。
 * `orderKey` 不变时什么都不量，几百行的列表平时没有开销。
 *
 * 返回的 capture 在松手前调用：记下各行此刻看得见的位置，下一次重排从那里出发。
 */
export function useListMotion(
  listRef: RefObject<HTMLElement | null>,
  orderKey: string,
  /** 列表变高变矮时，后面的卡片也跟着平移，不跳 */
  moveFollowers = false,
): () => void {
  const last = useRef<{ tops: Map<string, number>; height: number } | null>(null);
  const captured = useRef<Map<string, number> | null>(null);
  const running = useRef(new WeakMap<Element, Animation>());

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) {
      last.current = null;
      return;
    }
    const rows = [...list.children].filter((el): el is HTMLElement => el instanceof HTMLElement);
    const tops = new Map(rows.map((row) => [row.dataset.motionKey ?? '', row.offsetTop]));
    const height = list.offsetHeight;
    const previous = last.current;
    const visual = captured.current;
    last.current = { tops, height };
    captured.current = null;
    if (previous === null || typeof list.animate !== 'function' || reducedMotion()) return;

    const listTop = list.getBoundingClientRect().top;
    const screen = window.innerHeight;
    // 读完所有旧位置再开始写动画，中间不触发重排
    const moves: { row: HTMLElement; from: number | null }[] = [];
    for (const row of rows) {
      const key = row.dataset.motionKey ?? '';
      const top = row.offsetTop;
      const before = visual?.get(key) ?? previous.tops.get(key);
      const inView = (y: number) => listTop + y > -100 && listTop + y < screen + 100;
      if (before === undefined) {
        if (inView(top)) moves.push({ row, from: null });
        continue;
      }
      const active = running.current.get(row);
      // 上一轮还没停稳：从它现在的位置接着走
      const drift = visual === null && active?.playState === 'running' ? currentShift(row).y : 0;
      const from = before + drift - top;
      if (Math.abs(from) < 1 || (!inView(top) && !inView(before))) continue;
      moves.push({ row, from });
    }
    for (const { row, from } of moves) {
      running.current.get(row)?.cancel();
      const animation =
        from === null
          ? row.animate([{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], MOVE_MS)
          : row.animate(
              Math.abs(from) > FAR
                ? // 走得远的只滑最后一小段，边滑边出现
                  [
                    { transform: `translateY(${Math.sign(from) * 48}px)`, opacity: 0 },
                    { transform: 'none', opacity: 1 },
                  ]
                : [{ transform: `translateY(${from}px)` }, { transform: 'none' }],
              { duration: MOVE_MS, easing: EASE },
            );
      running.current.set(row, animation);
    }

    if (moveFollowers) slideFollowers(list.closest('section'), previous.height - height);
  }, [listRef, orderKey, moveFollowers]);

  return useCallback(() => {
    const list = listRef.current;
    if (list === null) return;
    const origin = list.getBoundingClientRect().top;
    captured.current = new Map(
      [...list.children].map((row) => [
        (row as HTMLElement).dataset.motionKey ?? '',
        row.getBoundingClientRect().top - origin,
      ]),
    );
  }, [listRef]);
}
