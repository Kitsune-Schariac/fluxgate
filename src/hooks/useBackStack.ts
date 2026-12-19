import { useCallback, useEffect, useMemo, useState } from 'react';

import { IS_ANDROID } from '../lib/platform';

// 系统返回键在 Android WebView 里表现为 history.back()（wry 先让 WebView 后退，退不动才交给 Activity）。
// 所以界面上的「打开一层」压一条 history，返回时靠 popstate 弹出栈顶（design §3）。
// 桌面不启用：IS_ANDROID 为假时 push / back 全都不做。

interface Layer {
  owner: symbol;
  onPop: () => void;
  /** 调用方自己关掉了这一层（没走 history.back()）：返回键跳过它，不重复触发 */
  alive: boolean;
}

// popstate 是 window 级事件，所有层共用一个后进先出的栈
const layers: Layer[] = [];
let listening = false;

function ensureListener() {
  if (listening) return;
  listening = true;
  window.addEventListener('popstate', () => {
    // 一次 popstate 只对应退掉一条历史，所以只弹一层，栈和历史才能始终一一对应
    const layer = layers.pop();
    if (layer === undefined) return;
    if (layer.alive) {
      layer.onPop();
      return;
    }
    // 自己关掉的层只剩一条没用的历史：接着再退一步，让这次返回落到下一个还开着的层上，
    // 用户不用空按一次。下面没有层了就停在这里，不能再退（那会把窗口带回上一个网页）
    if (layers.length > 0) window.history.back();
  });
}

export interface BackStack {
  /** 压入一层：onPop 在这一层被返回键关掉时调用 */
  push: (onPop: () => void) => void;
  /** 界面上的返回 / 关闭：走 history.back()，和系统返回键落到同一个 popstate 处理 */
  back: () => void;
  /** 丢掉本 hook 压入的层（切换底部标签、页面被替换时用），之后不再响应它们 */
  clear: () => void;
}

export function useBackStack(): BackStack {
  // 每份 hook 一个稳定标识：卸载时只清理自己压的层
  const [owner] = useState(() => Symbol('back-stack'));

  const push = useCallback(
    (onPop: () => void) => {
      if (!IS_ANDROID) return;
      ensureListener();
      // 开发模式下 StrictMode 会先假装卸载再挂载一次：那时栈顶是自己刚压的那层，
      // 直接复活它，不再多压一条历史（生产构建不会走到这里）
      const top = layers.at(-1);
      if (top !== undefined && top.owner === owner && !top.alive) {
        top.alive = true;
        top.onPop = onPop;
        return;
      }
      try {
        window.history.pushState({ fluxgateLayer: true }, '');
      } catch {
        // 某些 WebView 在自定义协议下不允许 pushState：宁可不接管返回键，也不要留下一步对不上的历史
        return;
      }
      layers.push({ owner, onPop, alive: true });
    },
    [owner],
  );

  const back = useCallback(() => {
    // 没有层时不能调 history.back()：那会把窗口带回上一个网页
    if (!IS_ANDROID || layers.length === 0) return;
    window.history.back();
  }, []);

  const clear = useCallback(() => {
    for (const layer of layers) {
      if (layer.owner === owner) layer.alive = false;
    }
  }, [owner]);

  // 直接卸载（保存成功后关弹层、切走页面）也算关掉一层，只是没走 back()：
  // 标记成不再触发，等下一次返回键把残留的历史记录吃掉
  useEffect(
    () => () => {
      for (const layer of layers) {
        if (layer.owner === owner) layer.alive = false;
      }
    },
    [owner],
  );

  return useMemo(() => ({ push, back, clear }), [push, back, clear]);
}
