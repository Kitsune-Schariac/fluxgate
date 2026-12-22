import { createContext, useContext } from 'react';

import type { PaneDirection } from '../lib/paneTransition';

/** 手机外壳给页面的导航能力。页面自己有第二级（代理页的组 → 成员）时用它，过渡和顶栏由外壳统一管 */
export interface MobileNav {
  /** 换一层界面：update 里改状态，外壳负责过渡和滚动位置 */
  go: (direction: PaneDirection, update: () => void) => void;
  /** 页面内第二级的标题，显示在顶栏；null 表示回到第一级 */
  setDetail: (title: string | null) => void;
}

// 页面单独渲染（单测）时没有外壳：直接改状态，不做过渡
const FALLBACK: MobileNav = {
  go: (_direction, update) => {
    update();
  },
  setDetail: () => undefined,
};

export const MobileNavContext = createContext<MobileNav>(FALLBACK);

export function useMobileNav(): MobileNav {
  return useContext(MobileNavContext);
}
