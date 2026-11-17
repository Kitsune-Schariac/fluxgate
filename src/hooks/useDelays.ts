import { useCallback, useEffect, useState } from 'react';

import { errorMessage, getDelays, onDelayResult, testDelays } from '../lib/ipc';
import type { Delays } from '../lib/latency';

export interface DelaysController {
  delays: Delays;
  /** 正在测速的节点名 */
  testing: ReadonlySet<string>;
  /** 测一批节点；内核未运行等失败时 reject 原因文本 */
  test: (names: readonly string[]) => Promise<void>;
}

/**
 * 节点延迟。App 顶层只调一次，首页、代理页、命令面板共用。
 * 初值取内核记的测速历史（含引擎探测），所以关窗重开延迟还在；之后每测完一个节点就地更新。
 */
export function useDelays(coreRunning: boolean): DelaysController {
  const [delays, setDelays] = useState<Delays>({});
  const [testing, setTesting] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onDelayResult(({ name, delay }) => {
      if (cancelled) return;
      setDelays((prev) => ({ ...prev, [name]: delay }));
      setTesting((prev) => without(prev, [name]));
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 内核（重新）跑起来后再读一次历史：重启后内核的历史清空，引擎探测会陆续写回来
  useEffect(() => {
    if (!coreRunning) return;
    let cancelled = false;
    getDelays()
      .then((next) => {
        // 合并而不是替换：读取期间推送到的结果比历史新
        if (!cancelled) setDelays((prev) => ({ ...next, ...prev }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [coreRunning]);

  const test = useCallback(async (names: readonly string[]) => {
    const batch = [...new Set(names)];
    if (batch.length === 0) return;
    setTesting((prev) => new Set([...prev, ...batch]));
    try {
      await testDelays(batch);
    } catch (e) {
      throw new Error(errorMessage(e), { cause: e });
    } finally {
      // 控制接口中途不可达时，没推送结果的节点也要退出「测速中」
      setTesting((prev) => without(prev, batch));
    }
  }, []);

  return { delays, testing, test };
}

function without(set: ReadonlySet<string>, names: readonly string[]): ReadonlySet<string> {
  if (!names.some((n) => set.has(n))) return set;
  const next = new Set(set);
  for (const n of names) next.delete(n);
  return next;
}
