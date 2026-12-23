import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { HeaderSlotContext } from './headerSlot';

/** 页面的主操作放进手机顶栏，列表滚下去了也点得到。页面单独渲染（单测）时没有外壳，就地显示 */
export function HeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(HeaderSlotContext);
  return slot === null ? children : createPortal(children, slot);
}
