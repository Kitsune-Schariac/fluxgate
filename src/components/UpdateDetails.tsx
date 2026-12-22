import type { UpdateController } from '../hooks/useUpdate';
import { IS_ANDROID } from '../lib/platform';
import { BUTTON, PRIMARY_BUTTON } from '../lib/styles';
import { formatBytes } from '../lib/subscription';
import { pendingRelease } from '../lib/update';

const INSTALL_NOTE = IS_ANDROID
  ? '安装时 VPN 会断开，装好后需要重新打开 FluxGate 并连接。首次更新要先允许安装未知应用。'
  : '安装时 FluxGate 会退出，网络短暂中断，装好后自动重新打开。';

/** 新版本的说明、下载进度和操作；检查失败时给出原因和下载页。没什么可说时整块不显示 */
export function UpdateDetails({ update }: { update: UpdateController }) {
  const { status, error } = update;
  const release = pendingRelease(status);
  const state = status?.state;
  const failure = error ?? (state?.phase === 'failed' ? state.message : null);
  if (state === undefined || (release === null && failure === null)) return null;

  const downloading = state.phase === 'downloading';
  const percent =
    downloading && release !== null
      ? Math.min(100, Math.floor((state.received / release.asset.size) * 100))
      : 0;

  return (
    <div className="flex flex-col gap-3 pb-4 text-sm">
      {release !== null && (
        <>
          <p className="max-w-[60ch] leading-6 break-words whitespace-pre-line select-text">
            {release.notes}
          </p>
          <p className="max-w-[60ch] text-xs leading-5 text-fg-muted">{INSTALL_NOTE}</p>
        </>
      )}
      {downloading && release !== null && (
        <div className="flex flex-col gap-1">
          <div
            role="progressbar"
            aria-label="下载进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-1 overflow-hidden rounded-full bg-line"
          >
            <div
              className="h-full origin-left bg-accent motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-linear"
              style={{ transform: `scaleX(${percent / 100})` }}
            />
          </div>
          <p className="text-xs text-fg-muted tabular-nums">
            {formatBytes(state.received)} / {formatBytes(release.asset.size)}
          </p>
        </div>
      )}
      {failure !== null && (
        <p role="alert" className="text-xs break-words text-danger">
          {release === null ? '检查更新失败：' : ''}
          {failure}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {release !== null && (
          // 下载、安装期间按钮留在原位只是停用，免得双击点到换上来的「取消」
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={downloading || state.phase === 'installing'}
            onClick={state.phase === 'ready' ? update.install : update.start}
          >
            {primaryLabel(state.phase, release.asset.size)}
          </button>
        )}
        {downloading && (
          <button type="button" className={BUTTON} onClick={update.cancel}>
            取消
          </button>
        )}
        {failure !== null && (
          <button type="button" className={BUTTON} onClick={update.openPage}>
            打开下载页
          </button>
        )}
      </div>
    </div>
  );
}

function primaryLabel(phase: string, size: number): string {
  switch (phase) {
    case 'downloading':
      return '正在下载…';
    case 'ready':
      return '安装';
    case 'installing':
      return '等待系统确认…';
    case 'failed':
      return '重新下载';
    default:
      return `立即更新（${formatBytes(size)}）`;
  }
}
