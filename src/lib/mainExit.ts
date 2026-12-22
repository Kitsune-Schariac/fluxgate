import type { CoreMode } from './ipc';

/**
 * 主出口：首页「当前出口」展示、命令面板选节点时切换的那个组。
 * - group：一个代理组。pinned 表示是用户钉住的；pinBroken 表示钉住的组已不在配置里、退回了 MATCH 的组
 * - direct：未命中规则的流量直连（MATCH 指向 DIRECT，或者还没有底）
 * - global：出站模式为全局，所有流量走内核内置的 GLOBAL 组
 */
export type MainExit =
  | { kind: 'group'; name: string; pinned: boolean; pinBroken: boolean }
  | { kind: 'direct'; pinBroken: boolean }
  | { kind: 'global' };

export interface MainExitInput {
  groups: readonly { name: string }[];
  /** 底规则原文，例如 `MATCH,节点选择` */
  baseRules: readonly string[];
  /** 用户钉住的组名，没钉为 null */
  pinned: string | null;
  mode: CoreMode;
}

export function resolveMainExit({ groups, baseRules, pinned, mode }: MainExitInput): MainExit {
  if (mode === 'global') return { kind: 'global' };
  const exists = (name: string) => groups.some((g) => g.name === name);
  if (pinned !== null && exists(pinned)) {
    return { kind: 'group', name: pinned, pinned: true, pinBroken: false };
  }
  // 钉选失效时不自动清掉：机场可能只是临时删了这个组，组回来后钉选应当恢复
  const pinBroken = pinned !== null;
  const target = matchTarget(baseRules);
  if (target !== null && exists(target)) {
    return { kind: 'group', name: target, pinned: false, pinBroken };
  }
  return { kind: 'direct', pinBroken };
}

/** 底规则里兜底的 `MATCH` 指向谁。覆盖规则都排在底规则之前、没有 MATCH 类型，不参与判定 */
export function matchTarget(baseRules: readonly string[]): string | null {
  for (let i = baseRules.length - 1; i >= 0; i--) {
    const parts = (baseRules[i] ?? '').split(',').map((p) => p.trim());
    if (parts[0]?.toUpperCase() === 'MATCH' && parts[1] !== undefined && parts[1] !== '') {
      return parts[1];
    }
  }
  return null;
}

/** 顺着各组当前的选择一路走到最终出去的节点。组互相选成环时停在重复的那个，不会死循环 */
export function followSelection(selections: Readonly<Record<string, string>>, start: string): string {
  const seen = new Set<string>();
  let name = start;
  while (!seen.has(name)) {
    seen.add(name);
    const next = selections[name];
    if (next === undefined) return name;
    name = next;
  }
  return name;
}
