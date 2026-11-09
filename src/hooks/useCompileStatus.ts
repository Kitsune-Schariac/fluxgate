import { useEffect, useState } from 'react';

import { getCompileStatus, onCompileStatus, type CompileStatus } from '../lib/ipc';

/** 编译 / 下发状态。null 表示尚未读取。读取失败时保持 null，状态条不显示（不影响编辑）。 */
export function useCompileStatus(): CompileStatus | null {
  const [status, setStatus] = useState<CompileStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // 先订阅再读取：反过来的话，读取和订阅之间发生的状态变化会丢
    onCompileStatus((next) => {
      if (!cancelled) setStatus(next);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    getCompileStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  return status;
}
