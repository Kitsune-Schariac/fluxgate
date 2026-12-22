import { useCallback, useEffect, useState } from 'react';

import {
  cancelUpdateDownload,
  checkUpdate,
  downloadUpdate,
  errorMessage,
  getUpdateStatus,
  installUpdate,
  onUpdateStatus,
  openReleasePage,
  setUpdateAutoCheck,
  type UpdateStatus,
} from '../lib/ipc';

export interface UpdateController {
  /** null 表示还没读到 */
  status: UpdateStatus | null;
  /** 最近一次操作失败的原因。检查和下载的失败在 status 里，这里只有安装、打开网页这类 */
  error: string | null;
  check: () => void;
  /** 下载并接着安装 */
  start: () => void;
  install: () => void;
  cancel: () => void;
  openPage: () => void;
  setAutoCheck: (enabled: boolean) => void;
}

/** 应用更新。真实状态在后端（关窗后下载照样继续），这里只订阅和转发操作。全应用只调用一次。 */
export function useUpdate(): UpdateController {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // 先订阅再读取：反过来的话，读取和订阅之间发生的状态变化会丢
    onUpdateStatus((next) => {
      if (!cancelled) setStatus(next);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    getUpdateStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const run = useCallback((action: () => Promise<unknown>) => {
    setError(null);
    action().catch((e: unknown) => {
      setError(errorMessage(e));
    });
  }, []);

  const check = useCallback(() => {
    run(checkUpdate);
  }, [run]);
  const start = useCallback(() => {
    run(async () => {
      const next = await downloadUpdate();
      // 下载期间窗口关了或应用退到后台，就停在「可以安装」：系统的确认框不该凭空冒出来
      if (next.state.phase === 'ready' && !document.hidden) await installUpdate();
    });
  }, [run]);
  const install = useCallback(() => {
    run(installUpdate);
  }, [run]);
  const cancel = useCallback(() => {
    run(cancelUpdateDownload);
  }, [run]);
  const openPage = useCallback(() => {
    run(openReleasePage);
  }, [run]);
  const setAutoCheck = useCallback(
    (enabled: boolean) => {
      run(() => setUpdateAutoCheck(enabled));
    },
    [run],
  );

  return { status, error, check, start, install, cancel, openPage, setAutoCheck };
}
