import { useEffect, useState } from 'react';

import { errorMessage, onMemory, onTraffic, startRealtime, stopRealtime } from '../lib/ipc';
import { REALTIME_POINTS } from '../lib/stats';

export interface RealtimeTraffic {
  /** 最近 REALTIME_POINTS 秒，x 为 Unix 秒 */
  xs: number[];
  up: number[];
  down: number[];
  /** 内核内存占用（字节），还没收到为 null */
  memory: number | null;
  error: string | null;
}

const EMPTY: RealtimeTraffic = { xs: [], up: [], down: [], memory: null, error: null };

/** 概览页实时面板：挂载时让后端订阅 /traffic、/memory，卸载时停止。数据只在内存里，关窗即丢。 */
export function useRealtimeTraffic(): RealtimeTraffic {
  const [state, setState] = useState<RealtimeTraffic>(EMPTY);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: (() => void)[] = [];
    const keep = (fn: () => void) => {
      if (cancelled) fn();
      else unlisteners.push(fn);
    };
    // 先订阅再让后端开始推送，开头几秒的数据才不会丢
    Promise.all([
      onTraffic((rate) => {
        if (cancelled) return;
        const at = Math.floor(Date.now() / 1000);
        setState((prev) => ({
          ...prev,
          xs: [...prev.xs, at].slice(-REALTIME_POINTS),
          up: [...prev.up, rate.up].slice(-REALTIME_POINTS),
          down: [...prev.down, rate.down].slice(-REALTIME_POINTS),
        }));
      }).then(keep),
      onMemory((inuse) => {
        if (!cancelled) setState((prev) => ({ ...prev, memory: inuse }));
      }).then(keep),
    ])
      .then(() => (cancelled ? undefined : startRealtime()))
      .catch((e: unknown) => {
        if (!cancelled) setState((prev) => ({ ...prev, error: errorMessage(e) }));
      });
    return () => {
      cancelled = true;
      for (const fn of unlisteners) fn();
      stopRealtime().catch(() => {
        // 窗口正在销毁时调用会失败；Rust 侧在窗口销毁时也会停止订阅
      });
    };
  }, []);

  return state;
}
