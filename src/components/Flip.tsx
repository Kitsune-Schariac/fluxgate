import { useLayoutEffect, useRef } from 'react';

import { EASE, reducedMotion } from '../lib/motion';

interface FlipProps {
  /** 同一个 id 前后只挂一个：旧的卸载、新的挂上，看起来是同一块东西滑了过去 */
  id: string;
  className: string;
  duration?: number;
  /** 同级内容先隐去、过半再出（两块大小差很多时，字跟着缩放会拉扁） */
  fadeSiblings?: boolean;
  /** 前缘先走、后缘跟上，途中拉长压扁一点（手机底部标签的胶囊） */
  stretch?: boolean;
}

/** 刚卸载的元素在屏幕上的位置。取的是动画中途的实际位置，所以连点几下也接得住 */
const left = new Map<string, { rect: DOMRect; at: number }>();
// 旧的卸载和新的挂上在同一次提交里，隔得久说明不是一次切换
const SAME_COMMIT_MS = 100;

/** 共享元素：选中块、选中框。从上一个同 id 元素的位置滑到自己的位置 */
export function Flip({ id, className, duration = 280, fadeSiblings = false, stretch = false }: FlipProps) {
  const ref = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const from = left.get(id);
    left.delete(id);
    const to = el.getBoundingClientRect();
    if (
      from !== undefined &&
      performance.now() - from.at < SAME_COMMIT_MS &&
      to.width > 0 &&
      from.rect.width > 0 &&
      // 上一个已经滚出屏幕：不从看不见的地方飞过来
      from.rect.bottom > 0 &&
      from.rect.top < window.innerHeight &&
      // 位置没变就不动。开发模式的 StrictMode 会把 effect 跑两遍，第二遍量到的是自己，再播一次会把真的那次盖掉
      Math.abs(from.rect.x - to.x) + Math.abs(from.rect.y - to.y) + Math.abs(from.rect.width - to.width) > 0.5 &&
      !reducedMotion()
    ) {
      const { rect } = from;
      el.style.transformOrigin = '0 0';
      const start = `translate(${rect.x - to.x}px,${rect.y - to.y}px) scale(${rect.width / to.width},${rect.height / to.height})`;
      if (stretch) {
        const x = Math.min(rect.x, to.x);
        const span = Math.max(rect.right, to.right) - x;
        el.animate(
          [
            { transform: start, easing: 'cubic-bezier(.4,0,.6,1)' },
            {
              transform: `translate(${x - to.x}px,${to.height * 0.075}px) scale(${span / to.width},.85)`,
              offset: 0.4,
              easing: EASE,
            },
            { transform: 'none' },
          ],
          { duration },
        );
      } else {
        el.animate([{ transform: start }, { transform: 'none' }], { duration, easing: EASE });
      }
      if (fadeSiblings && Math.abs(rect.width - to.width) > 24) {
        for (const sibling of el.parentElement?.children ?? []) {
          if (sibling === el) continue;
          sibling.animate([{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], { duration });
        }
      }
    }
    return () => {
      left.set(id, { rect: el.getBoundingClientRect(), at: performance.now() });
    };
  }, [id, duration, fadeSiblings, stretch]);

  return <i ref={ref} aria-hidden className={className} />;
}
