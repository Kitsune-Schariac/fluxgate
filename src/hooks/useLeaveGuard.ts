import { useState } from 'react';

/**
 * 二级页面的「离开前检查」：返回 / 切标签前由外壳调用。
 * 返回 true 表示可以直接走；返回 false 表示页面自己弹了确认，之后会调用 `proceed`。
 */
export type LeaveGuard = (proceed: () => void) => boolean;

export interface LeaveGuardRegistry {
  /** 页面注册自己的检查；传 null 注销（页面卸载时） */
  register: (guard: LeaveGuard | null) => void;
  /** 外壳调用：没有检查就直接放行，有检查就交给页面决定 */
  allow: (proceed: () => void) => boolean;
}

function createRegistry(): LeaveGuardRegistry {
  // 故意放在普通闭包里而不是 state：popstate 回调在压栈时就注册好了，
  // 读 state 会拿到压栈那一刻的旧值，这里要的永远是页面最新的 dirty 状态
  let guard: LeaveGuard | null = null;
  return {
    register: (next) => {
      guard = next;
    },
    allow: (proceed) => (guard === null ? true : guard(proceed)),
  };
}

/** 每个外壳一份登记处；用 state 初始化保证只创建一次 */
export function useLeaveGuard(): LeaveGuardRegistry {
  const [registry] = useState(createRegistry);
  return registry;
}
