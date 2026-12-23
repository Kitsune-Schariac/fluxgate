import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  onVpnError,
  vpnConnect,
  vpnDisconnect,
  vpnPrepare,
  vpnStatus,
  type VpnState,
} from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';

/** 连接 / 断开命令返回后，最多再等服务这么久 */
const SETTLE_MS = 10_000;

export interface VpnController {
  /** 服务是否在跑、最近一次失败原因；还没读到为 null */
  state: VpnState | null;
  /** 连接 / 断开进行中：从点下去到服务真的跑起来（或停掉、报错） */
  busy: boolean;
  /** 进行中的操作要去哪一侧：true 连接，false 断开，没有操作为 null */
  goal: boolean | null;
  /** 本次操作或服务回调给出的错误，界面直接显示 */
  error: string | null;
  /** 未授权时先弹系统授权框；返回错误文本，null 表示拿到授权 */
  authorize: () => Promise<string | null>;
  /** vpnPrepare → vpnConnect；返回错误文本，null 表示已请求连接 */
  connect: () => Promise<string | null>;
  disconnect: () => Promise<void>;
  clearError: () => void;
}

/**
 * VPN 开关的状态与命令（design §5 首页 VPN 卡片）。
 *
 * 状态没有推送通道：服务只在自己失败时发事件，所以 2 秒轮询一次；`onVpnError` 用来立刻提示。
 * 桌面不渲染这张卡片，hook 里的轮询只在 IS_ANDROID 时启动。
 */
export function useVpn(): VpnController {
  const [state, setState] = useState<VpnState | null>(null);
  // 正在执行的命令要去哪一侧：true 连接，false 断开
  const [acting, setActing] = useState<boolean | null>(null);
  // 连接 / 断开命令只是把系统服务叫起来，很快就返回，服务要再过一两秒才真的变。
  // 这段时间记着要等到哪个状态，不然界面会闪回「未连接」
  const [target, setTarget] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!IS_ANDROID) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const read = () => {
      vpnStatus()
        .then((next) => {
          if (!cancelled) setState(next);
        })
        .catch(() => {
          // 插件还没就绪时读不到，下一轮再试：这里报错会盖掉用户刚看到的操作提示
        });
    };
    read();
    const timer = window.setInterval(read, 2000);
    onVpnError((message) => {
      if (cancelled) return;
      setTarget(null);
      setError(message);
      setState((prev) => (prev === null ? prev : { ...prev, error: message }));
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 不阻塞界面：事件通道不可用时仍然靠轮询拿状态
      });

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (target === null) return;
    let cancelled = false;
    const startedAt = Date.now();
    let timer = 0;
    const check = () => {
      vpnStatus()
        .then((next) => {
          if (cancelled) return;
          setState(next);
          if (next.running === target) setTarget(null);
        })
        .catch(() => {
          // 读不到就等下一轮，到时限为止
        })
        .finally(() => {
          if (cancelled) return;
          if (Date.now() - startedAt > SETTLE_MS) setTarget(null);
          else timer = window.setTimeout(check, 250);
        });
    };
    check();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [target]);

  const authorize = useCallback(async (): Promise<string | null> => {
    try {
      const result = await vpnPrepare();
      if (!result.granted) {
        const message = '没有拿到 VPN 授权，无法连接';
        setError(message);
        return message;
      }
      setError(null);
      return null;
    } catch (e: unknown) {
      const message = errorMessage(e);
      setError(message);
      return message;
    }
  }, []);

  const connect = useCallback(async (): Promise<string | null> => {
    setActing(true);
    setError(null);
    try {
      // 每次连接都先走 prepare：授权被撤销后系统会重新弹框，已授权时它直接返回 granted
      const denied = await authorize();
      if (denied !== null) return denied;
      await vpnConnect();
      setTarget(true);
      return null;
    } catch (e: unknown) {
      const message = errorMessage(e);
      setError(message);
      return message;
    } finally {
      setActing(null);
    }
  }, [authorize]);

  const disconnect = useCallback(async () => {
    setActing(false);
    setError(null);
    try {
      await vpnDisconnect();
      setTarget(false);
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setActing(null);
    }
  }, []);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const goal = target ?? acting;
  return { state, busy: goal !== null, goal, error, authorize, connect, disconnect, clearError };
}
