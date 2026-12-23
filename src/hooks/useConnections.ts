import { useEffect, useState } from 'react';

import {
  errorMessage,
  onConnections,
  startConnectionsFeed,
  stopConnectionsFeed,
  type ConnectionView,
} from '../lib/ipc';

export interface ConnectionsState {
  /** 还没收到第一份推送为 null */
  connections: ConnectionView[] | null;
  /** 收到这份列表时的本地时间（毫秒），用来算持续时长：渲染期间不能调 Date.now() */
  receivedAt: number;
  error: string | null;
}

/** 连接页和首页：挂载时让后端每秒推送连接列表，卸载时停止。 */
export function useConnections(): ConnectionsState {
  const [state, setState] = useState<ConnectionsState>({
    connections: null,
    receivedAt: 0,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // 看不见时不让后端每秒白推一遍（手机放后台、桌面窗口最小化），回来再开
    const onVisibility = () => {
      (document.hidden ? stopConnectionsFeed() : startConnectionsFeed()).catch(() => {
        // 窗口正在销毁时会失败，不用管
      });
    };
    onConnections((connections) => {
      if (!cancelled) setState({ connections, receivedAt: Date.now(), error: null });
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
        if (cancelled) return undefined;
        document.addEventListener('visibilitychange', onVisibility);
        return document.hidden ? undefined : startConnectionsFeed();
      })
      .catch((e: unknown) => {
        if (!cancelled) setState((prev) => ({ ...prev, error: errorMessage(e) }));
      });
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      unlisten?.();
      stopConnectionsFeed().catch(() => {
        // 窗口正在销毁时调用会失败；Rust 侧在窗口销毁时也会停止推送
      });
    };
  }, []);

  return state;
}
