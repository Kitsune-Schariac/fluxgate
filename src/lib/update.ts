// 应用更新的纯展示逻辑。不引用 React，配有单测。
import { formatTime } from './engine';
import type { Release, UpdateState, UpdateStatus } from './ipc';

/** 这些阶段里不能再点「检查更新」 */
export const BUSY_PHASES: readonly UpdateState['phase'][] = ['checking', 'downloading', 'installing'];

/** 已经知道的新版本：有它就在设置入口显示标记 */
export function pendingRelease(status: UpdateStatus | null): Release | null {
  if (status === null || !('release' in status.state)) return null;
  return status.state.release;
}

/** 「检查更新」那一行的状态文字 */
export function updateSummary(status: UpdateStatus | null, now?: Date): string {
  if (status === null) return '正在读取…';
  const release = pendingRelease(status);
  if (release !== null) return `有新版本 ${release.version}`;
  const checked =
    status.lastCheckedAt === null ? '' : `上次检查：${formatTime(status.lastCheckedAt, now)}`;
  switch (status.state.phase) {
    case 'checking':
      return '正在检查…';
    case 'upToDate':
      return `已是最新版本，${checked}`;
    default:
      return checked === '' ? '还没有检查过' : checked;
  }
}
