import { useEffect, useState } from 'react';

import { IS_ANDROID } from '../lib/platform';

/** 从 CSS 变量原文里解析像素值；空串、带单位以外的脏值都按 0 处理 */
export function parseImeBottom(raw: string): number {
  const px = Number.parseFloat(raw);
  return Number.isFinite(px) && px > 0 ? px : 0;
}

/** 当前软键盘高度（CSS px）。MainActivity 把它写成 `--ime-bottom`（design §4） */
export function readImeBottom(): number {
  return parseImeBottom(getComputedStyle(document.documentElement).getPropertyValue('--ime-bottom'));
}

/**
 * 键盘高度：MainActivity 每次 WindowInsets 变化都会写 `--ime-bottom` 并派发 `fluxgate:insets`。
 * 桌面（含浏览器里的 ?platform=android）没有这个事件，变量也不存在，永远返回 0。
 */
export function useImeBottom(): number {
  const [bottom, setBottom] = useState(0);

  useEffect(() => {
    if (!IS_ANDROID) return;
    const read = () => {
      setBottom(readImeBottom());
    };
    read();
    window.addEventListener('fluxgate:insets', read);
    // 有的 WebView 不派发自定义事件也能从 visualViewport 看出键盘变化，两路都听
    window.visualViewport?.addEventListener('resize', read);
    return () => {
      window.removeEventListener('fluxgate:insets', read);
      window.visualViewport?.removeEventListener('resize', read);
    };
  }, []);

  return bottom;
}
