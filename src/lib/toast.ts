import { createContext } from 'react';

export interface ToastOptions {
  /** 给了就显示「撤销」按钮，点了调用它 */
  undo?: () => void;
  /** error 用 role="alert" 播报 */
  tone?: 'info' | 'error';
}

export interface ToastApi {
  show: (text: string, options?: ToastOptions) => void;
}

// 默认值什么也不做：页面单独渲染（测试）时不需要包 Provider
export const ToastContext = createContext<ToastApi>({ show: () => undefined });
