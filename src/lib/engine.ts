// 智能组运行状态的显示逻辑：状态 / 原因文案、节点排序、数值格式。不引用 React，配有单测。

import type { GroupState, NodeEval, NodeStatus, SwitchReason } from './ipc';

export const GROUP_STATE_TEXT: Record<GroupState, string> = {
  running: '运行中',
  coldStart: '冷启动中，正在完成首轮探测',
  allDown: '全部不可用，暂不切换',
  scoreError: '打分表达式出错，暂不切换',
  coreStopped: '内核未运行，探测已暂停',
  inactive: '尚未生效：编排还没有成功下发到内核',
};

export const NODE_STATUS_TEXT: Record<NodeStatus, string> = {
  ok: '可用',
  down: '故障',
  noData: '无数据',
  scoreError: '计算出错',
};

export const REASON_TEXT: Record<SwitchReason, string> = {
  initial: '首次选择',
  failover: '故障切换',
  unavailable: '当前节点不可用',
  better: '找到更优节点',
};

/** 需要用户注意的组状态，界面用强调色显示 */
export function isAlertState(state: GroupState): boolean {
  return state === 'allDown' || state === 'scoreError' || state === 'coreStopped';
}

/** 可用节点按分数升序在前；其余（故障、计算出错、无数据）按池内顺序排在后面。不改动入参。 */
export function sortNodes(nodes: readonly NodeEval[]): NodeEval[] {
  const ok = nodes
    .filter((n) => n.status === 'ok' && n.score !== null)
    .sort((a, b) => (a.score ?? 0) - (b.score ?? 0));
  const rest = nodes.filter((n) => !(n.status === 'ok' && n.score !== null));
  return [...ok, ...rest];
}

export function formatMs(value: number): string {
  return `${String(Math.round(value))} ms`;
}

export function formatRate(value: number): string {
  // 失败率 0–1，保留一位小数的百分比；0 和 1 不带小数，表格更好扫
  if (value <= 0) return '0%';
  if (value >= 1) return '100%';
  return `${(value * 100).toFixed(1)}%`;
}

/** 分数可能很大（失败率乘 1000 之类）也可能有小数，统一最多两位小数 */
export function formatScore(score: number | null): string {
  if (score === null) return '—';
  return Number.isInteger(score) ? String(score) : score.toFixed(2);
}

/** Unix 秒 → 本地时间。今天只显示时分秒，否则带上月日。 */
export function formatTime(unixSecs: number, now: Date = new Date()): string {
  const d = new Date(unixSecs * 1000);
  const time = d.toLocaleTimeString('zh-CN', { hour12: false });
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? time : `${String(d.getMonth() + 1)}月${String(d.getDate())}日 ${time}`;
}
