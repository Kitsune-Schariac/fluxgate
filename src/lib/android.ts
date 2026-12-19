// Android 权限状态到界面文案的映射（设置页 Android 分组）。
// 后端返回的是 granted / denied / not_required 三种状态，界面不自己判断 Android 版本。

import type { PermissionGrant } from './ipc';

export type PermissionKind = 'notification' | 'appList';

/** 权限状态的一句话说明。null 表示还在读取 */
export function permissionText(state: PermissionGrant | null, kind: PermissionKind): string {
  switch (state) {
    case null:
      return '读取中…';
    case 'granted':
      return '已允许';
    case 'not_required':
      return kind === 'notification' ? '这个 Android 版本不需要' : '这个系统不单独管这个权限';
    case 'denied':
      return '未允许';
  }
}

/** 未授权时该不该给「去授权」按钮：not_required 点不出结果 */
export function permissionCanRequest(state: PermissionGrant | null): boolean {
  return state === 'denied';
}

/** 通知权限被拒时的一句补充说明。拒绝不影响前台服务，只是看不到通知 */
export function notificationHint(state: PermissionGrant | null): string {
  if (state === 'denied') return '不影响连接，只是通知栏里看不到当前状态和「断开」按钮';
  if (state === 'not_required') return 'Android 13 以下没有通知权限，通知会直接显示';
  return '连接时在通知栏显示当前状态，并提供「断开」和「切换模式」';
}

/** 读取应用列表被拒时告诉用户去哪开：ColorOS / MIUI 的权限入口和原生 Android 不一样 */
export function appListHint(state: PermissionGrant | null): string {
  if (state === 'denied') {
    return '不授权时只能看到 FluxGate 自己。点「允许」弹不出系统框的话，到「应用信息 → 权限」里打开「读取应用列表」';
  }
  if (state === 'not_required') return '这个系统不需要单独授权，直接读取应用列表';
  return '用于在分应用代理里逐个挑选应用';
}

/** 电池优化：建议项，文案不能说成「不加就断」（design §5） */
export function batteryHint(ignoring: boolean | null): string {
  if (ignoring === null) return '读取中…';
  if (ignoring) return '已加入白名单，系统不会在后台限制 FluxGate';
  return '建议在系统设置里允许 FluxGate 后台运行；不设置也能用，部分省电策略可能限制长时间连接';
}
