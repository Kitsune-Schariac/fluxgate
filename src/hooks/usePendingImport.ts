import { useCallback, useEffect, useState } from 'react';

import { takePendingImport, type PendingImport } from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';

export interface PendingImportController {
  /** 有文字时进导入确认；有 error 时直接提示；都没有为 null */
  pending: PendingImport | null;
  clear: () => void;
}

/**
 * 「用 FluxGate 打开」收到的配置（design §7）：Kotlin 收到分享 / 打开意图后把文本存进 Rust，
 * 前端在启动和每次回到前台时取一次。一次只取一份，取完即清。
 */
export function usePendingImport(): PendingImportController {
  const [pending, setPending] = useState<PendingImport | null>(null);

  useEffect(() => {
    if (!IS_ANDROID) return;
    let cancelled = false;

    const pull = () => {
      takePendingImport()
        .then((next) => {
          if (cancelled) return;
          if (next.text !== null || next.error !== null) setPending(next);
        })
        .catch(() => {
          // 没有待导入时命令也会正常返回；真正失败说明后端不可用，界面别为此弹错误
        });
    };

    pull();
    // 分享进来时 Activity 走 onNewIntent，页面可能还在后台：回到前台再取一次
    const onVisible = () => {
      if (document.visibilityState === 'visible') pull();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', pull);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', pull);
    };
  }, []);

  const clear = useCallback(() => {
    setPending(null);
  }, []);

  return { pending, clear };
}

/** 把待导入的错误转成可展示文本；没有错误时返回 null */
export function pendingErrorText(pending: PendingImport | null): string | null {
  return pending?.error ?? null;
}
