import type { MainExitController } from '../hooks/useMainExit';
import type { CoreMode, Node, Routing } from '../lib/ipc';
import { followSelection } from '../lib/mainExit';

/** 首页出口卡片（两端）和桌面顶栏的出口按钮写什么 */
export type ExitView =
  | { kind: 'loading' }
  | { kind: 'stopped' }
  | { kind: 'direct'; reason: 'mode' | 'match' | 'empty' }
  | {
      kind: 'proxy';
      /** 出口组，全局模式下是 GLOBAL */
      group: string;
      /** 组里选的又是一个组时，经由的那个组 */
      via: string | null;
      /** 最终出去的节点；内核还没给出选择时为 null */
      name: string | null;
      node: Node | undefined;
      /** 能不能在这里直接换节点；引擎接管的组和非 select 组不行 */
      switchable: boolean;
      members: readonly string[];
    };

export function describeExit({
  main,
  routing,
  nodes,
  mode,
  running,
}: {
  main: MainExitController;
  routing: Routing | null;
  nodes: readonly Node[];
  mode: CoreMode;
  running: boolean;
}): ExitView {
  const { exit } = main;
  if (exit === null) return { kind: 'loading' };
  if (mode === 'direct') return { kind: 'direct', reason: 'mode' };
  if (exit.kind === 'direct') {
    return { kind: 'direct', reason: routing?.source.kind === 'none' ? 'empty' : 'match' };
  }
  if (!running) return { kind: 'stopped' };
  const name = main.current === null ? null : followSelection(main.selections, main.current);
  const group = exit.kind === 'group' ? routing?.groups.find((g) => g.name === exit.name) : undefined;
  return {
    kind: 'proxy',
    group: exit.kind === 'group' ? exit.name : 'GLOBAL',
    via: main.current !== null && main.current !== name ? main.current : null,
    name,
    node: nodes.find((n) => n.name === name),
    switchable:
      exit.kind === 'global' ||
      (group?.type === 'select' && !group.takenOver && group.smartId === null && !group.dynamic),
    members: exit.kind === 'global' ? main.globalMembers : (group?.members.map((m) => m.name) ?? []),
  };
}
