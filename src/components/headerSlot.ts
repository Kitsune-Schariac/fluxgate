import { createContext } from 'react';

/** 手机顶栏右侧留给页面的位置，由 MobileShell 提供 */
export const HeaderSlotContext = createContext<HTMLElement | null>(null);
