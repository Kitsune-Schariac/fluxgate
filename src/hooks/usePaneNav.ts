import { useCallback, useLayoutEffect, useRef, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';

import { transitionPane, type PaneDirection } from '../lib/paneTransition';

/**
 * 手机外壳的切页：过渡、每页各自的滚动位置、焦点交接。
 * `viewKey` 标识当前这一屏（标签 / 二级页 / 页面内的第二级），滚动位置按它记。
 */
export function usePaneNav(viewKey: string) {
  const paneRef = useRef<HTMLDivElement>(null);
  /** 切页时放旧画面的空层 */
  const ghostRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** 最近点的那一行的名字：推入时它要飞到顶栏 */
  const pressedRef = useRef<HTMLElement | null>(null);
  const scrollTops = useRef(new Map<string, number>());
  const viewKeyRef = useRef(viewKey);
  useLayoutEffect(() => {
    viewKeyRef.current = viewKey;
  }, [viewKey]);

  const go = useCallback(
    (direction: PaneDirection, update: () => void, fromTop = direction === 'push') => {
      const pane = paneRef.current;
      const ghostHost = ghostRef.current;
      const title = titleRef.current;
      if (pane === null || ghostHost === null || title === null) {
        update();
        return;
      }
      scrollTops.current.set(viewKeyRef.current, pane.scrollTop);
      const leaving = title.textContent;
      const pressed = pressedRef.current;
      pressedRef.current = null;
      transitionPane({ pane, ghostHost, title }, direction, pressed, () => {
        // 过渡要量新页面的位置，得当场渲染出来
        flushSync(update);
        // 进下一级从头看；返回和换标签回到上次看的地方
        pane.scrollTop = fromTop ? 0 : (scrollTops.current.get(viewKeyRef.current) ?? 0);
      });
      // 触发控件随旧页面一起没了，焦点掉到 body：进下一级交给标题，返回交还给当初点的那一行
      if (document.activeElement !== document.body) return;
      if (direction === 'push') headingRef.current?.focus({ preventScroll: true });
      if (direction === 'pop') {
        const row = [...pane.querySelectorAll('[data-nav-title]')].find(
          (el) => el.textContent === leaving,
        );
        row?.closest<HTMLElement>('button')?.focus({ preventScroll: true });
      }
    },
    [],
  );

  const onPress = useCallback((e: MouseEvent<HTMLElement>) => {
    const button = (e.target as Element).closest('button');
    pressedRef.current = button?.querySelector<HTMLElement>('[data-nav-title]') ?? null;
  }, []);

  const scrollToTop = useCallback(() => {
    const pane = paneRef.current;
    // jsdom 没有 scrollTo
    if (typeof pane?.scrollTo !== 'function') return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    pane.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  }, []);

  return { paneRef, ghostRef, titleRef, headingRef, go, onPress, scrollToTop };
}
