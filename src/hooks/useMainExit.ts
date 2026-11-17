import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  getGlobalGroup,
  getGroupSelections,
  selectGroupMember,
  type CoreMode,
  type GlobalGroup,
  type Routing,
} from '../lib/ipc';
import { resolveMainExit, type MainExit } from '../lib/mainExit';
import { readMainGroup, writeMainGroup } from '../lib/prefs';

export interface MainExitController {
  /** routing 还没读到时为 null */
  exit: MainExit | null;
  /** 主出口当前选中的成员；直连、内核未运行或还没读到时为 null */
  current: string | null;
  /** 全局模式下 GLOBAL 组的全部成员，其他模式为空 */
  globalMembers: readonly string[];
  /** 各组当前选中的成员（组名 → 成员名），内核未运行时为空 */
  selections: Readonly<Record<string, string>>;
  /** 用户钉住的组名 */
  pinned: string | null;
  pin: (name: string | null) => void;
  /** 在主出口组（或全局模式下的 GLOBAL）里切到某个成员；失败时 reject 原因文本 */
  select: (member: string) => Promise<void>;
  /** 在任意组里切换成员（代理页用），成功后重读当前选择 */
  selectIn: (group: string, member: string) => Promise<void>;
}

interface MainExitInput {
  routing: Routing | null;
  mode: CoreMode;
  coreRunning: boolean;
  /** 配置每下发一次就重读当前选择：新组、改名后的组要等内核重新加载才认识 */
  appliedAt: number | null;
}

const EMPTY: Readonly<Record<string, string>> = {};

/** 主出口判定与各组的当前选择。App 顶层只调一次。判定规则见 lib/mainExit.ts */
export function useMainExit({
  routing,
  mode,
  coreRunning,
  appliedAt,
}: MainExitInput): MainExitController {
  const [pinned, setPinned] = useState(readMainGroup);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [global, setGlobal] = useState<GlobalGroup | null>(null);
  const [version, setVersion] = useState(0);
  const isGlobal = mode === 'global';

  useEffect(() => {
    if (!coreRunning) return;
    let cancelled = false;
    getGroupSelections()
      .then((next) => {
        if (!cancelled) setSelections(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [coreRunning, appliedAt, version]);

  useEffect(() => {
    if (!coreRunning || !isGlobal) return;
    let cancelled = false;
    getGlobalGroup()
      .then((next) => {
        if (!cancelled) setGlobal(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [coreRunning, isGlobal, appliedAt, version]);

  // 内核停了或离开全局模式时，上次读到的值不再可信：渲染时直接丢弃，不在 effect 里清状态
  const liveSelections = coreRunning ? selections : EMPTY;
  const liveGlobal = coreRunning && isGlobal ? global : null;
  const exit =
    routing === null
      ? null
      : resolveMainExit({ groups: routing.groups, baseRules: routing.baseRules, pinned, mode });
  const current =
    exit?.kind === 'group'
      ? (liveSelections[exit.name] ?? null)
      : exit?.kind === 'global'
        ? (liveGlobal?.now ?? null)
        : null;

  const pin = useCallback((name: string | null) => {
    setPinned(name);
    writeMainGroup(name);
  }, []);

  const selectIn = useCallback(async (group: string, member: string) => {
    try {
      await selectGroupMember(group, member);
    } catch (e) {
      throw new Error(errorMessage(e), { cause: e });
    } finally {
      setVersion((v) => v + 1);
    }
  }, []);

  const exitGroup = exit?.kind === 'group' ? exit.name : exit?.kind === 'global' ? 'GLOBAL' : null;
  const select = useCallback(
    (member: string) =>
      exitGroup === null
        ? Promise.reject(new Error('未命中规则的流量直连，没有可切换的出口组'))
        : selectIn(exitGroup, member),
    [exitGroup, selectIn],
  );

  return {
    exit,
    current,
    globalMembers: liveGlobal?.all ?? [],
    selections: liveSelections,
    pinned,
    pin,
    select,
    selectIn,
  };
}
