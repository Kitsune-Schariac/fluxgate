import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  getCoreStatus,
  onCoreStatus,
  restartCore,
  updateCoreSettings,
  type CoreStatus,
  type SettingsPatch,
} from '../lib/ipc';

export interface CoreStatusController {
  /** null 表示还没读到 */
  status: CoreStatus | null;
  busy: boolean;
  /** 最近一次操作（改设置、重启）的错误，下一次操作开始时清空 */
  actionError: string | null;
  update: (patch: SettingsPatch) => void;
  restart: () => void;
}

export function useCoreStatus(): CoreStatusController {
  const [status, setStatus] = useState<CoreStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // 先订阅再读取：反过来的话，读取和订阅之间发生的状态变化会丢
    onCoreStatus((next) => {
      if (!cancelled) setStatus(next);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((e: unknown) => {
        if (!cancelled) setActionError(errorMessage(e));
      });
    getCoreStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setActionError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const run = useCallback((action: () => Promise<CoreStatus | null>) => {
    setBusy(true);
    setActionError(null);
    action()
      // 以后端返回的真实状态为准，不做乐观更新（frontend/state-management.md）
      .then((next) => {
        if (next) setStatus(next);
      })
      .catch((e: unknown) => {
        setActionError(errorMessage(e));
      })
      .finally(() => {
        setBusy(false);
      });
  }, []);

  const update = useCallback(
    (patch: SettingsPatch) => {
      run(() => updateCoreSettings(patch));
    },
    [run],
  );

  const restart = useCallback(() => {
    run(() => restartCore().then(getCoreStatus));
  }, [run]);

  return { status, busy, actionError, update, restart };
}
