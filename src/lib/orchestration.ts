// 编排页、规则页用到的纯逻辑：默认定义、目标 / 成员 / 规则的显示文本、问题定位到页面。不引用 React，配有单测。

import type { PageId } from '../navigation';
import type {
  Group,
  IssueKind,
  ManualDef,
  Member,
  Node,
  Pool,
  Provider,
  RuleInput,
  RuleType,
  SmartDef,
  Target,
} from './ipc';

/** 与 src-tauri/src/compiler/score.rs 的 VARIABLES 一致，编辑框下方作为提示 */
export const SCORE_VARIABLES: readonly { name: string; label: string }[] = [
  { name: 'latency_last', label: '最近一次延迟（毫秒）' },
  { name: 'latency_p50', label: '延迟中位数' },
  { name: 'latency_avg', label: '平均延迟' },
  { name: 'jitter', label: '抖动' },
  { name: 'fail_rate_10m', label: '近 10 分钟失败率（0–1）' },
  { name: 'fail_rate_1h', label: '近 1 小时失败率（0–1）' },
  { name: 'samples_1h', label: '近 1 小时样本数' },
  { name: 'consecutive_fails', label: '连续失败次数' },
];

/** 条件全空的节点池 = 全部启用订阅的节点 */
export function emptyPool(): Pool {
  return { subscriptions: [], regions: [], nameInclude: '', nameExclude: '', types: [] };
}

export function defaultSmartDef(): SmartDef {
  return {
    kind: 'smart',
    pool: emptyPool(),
    probe: { url: null, intervalSec: 60, timeoutMs: 5000 },
    // 与 src-tauri/src/compiler/model.rs 的 DEFAULT_SCORE 一致（后端自动建组时用）
    score: 'fail_rate_1h * 1000 + latency_p50',
    select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
  };
}

export function defaultManualDef(): ManualDef {
  return { kind: 'manual', members: [], pool: null };
}

/** `group:3` → 3；其他返回 null */
export function groupIdOf(ref: string): number | null {
  const match = /^group:(\d+)$/.exec(ref);
  return match?.[1] === undefined ? null : Number(match[1]);
}

function nodeIdOf(ref: string): number | null {
  const match = /^node:(\d+)$/.exec(ref);
  return match?.[1] === undefined ? null : Number(match[1]);
}

export function targetLabel(target: Target, groups: readonly Group[]): string {
  if (target === 'DIRECT') return '直连';
  if (target === 'REJECT') return '拒绝';
  const id = groupIdOf(target);
  return groups.find((g) => g.id === id)?.name ?? '已删除的组';
}

export function memberLabel(member: Member, nodes: readonly Node[], groups: readonly Group[]): string {
  if (member === 'DIRECT' || member === 'REJECT') return targetLabel(member, groups);
  const nodeId = nodeIdOf(member);
  if (nodeId !== null) return nodes.find((n) => n.id === nodeId)?.name ?? '已不在订阅里的节点';
  const groupId = groupIdOf(member);
  return groups.find((g) => g.id === groupId)?.name ?? '已删除的组';
}

/** 成员在内核里的名字，用来和 `GET /proxies` 返回的当前选择对比、以及手动切换。节点已不存在时为 null */
export function memberKernelName(
  member: Member,
  nodes: readonly Node[],
  groups: readonly Group[],
): string | null {
  if (member === 'DIRECT' || member === 'REJECT') return member;
  const nodeId = nodeIdOf(member);
  if (nodeId !== null) return nodes.find((n) => n.id === nodeId)?.name ?? null;
  const groupId = groupIdOf(member);
  return groups.find((g) => g.id === groupId)?.name ?? null;
}

export interface RuleTypeInfo {
  value: RuleType;
  label: string;
  placeholder: string;
  /** 与 Rust RuleType::supports_no_resolve 一致 */
  noResolve: boolean;
}

export const RULE_TYPES: readonly RuleTypeInfo[] = [
  { value: 'DOMAIN-SUFFIX', label: '域名后缀', placeholder: 'google.com', noResolve: false },
  { value: 'DOMAIN', label: '完整域名', placeholder: 'www.example.com', noResolve: false },
  { value: 'DOMAIN-KEYWORD', label: '域名关键字', placeholder: 'google', noResolve: false },
  { value: 'DOMAIN-REGEX', label: '域名正则', placeholder: '^ad\\d+\\.', noResolve: false },
  { value: 'GEOSITE', label: '域名分类', placeholder: 'cn、geolocation-!cn', noResolve: false },
  { value: 'GEOIP', label: 'IP 归属地', placeholder: 'CN', noResolve: true },
  { value: 'IP-CIDR', label: 'IPv4 地址段', placeholder: '10.0.0.0/8', noResolve: true },
  { value: 'IP-CIDR6', label: 'IPv6 地址段', placeholder: '2001:db8::/32', noResolve: true },
  { value: 'SRC-IP-CIDR', label: '来源地址段', placeholder: '192.168.1.0/24', noResolve: false },
  { value: 'DST-PORT', label: '目标端口', placeholder: '443 或 1000-2000', noResolve: false },
  { value: 'SRC-PORT', label: '来源端口', placeholder: '443 或 1000-2000', noResolve: false },
  { value: 'PROCESS-NAME', label: '进程名', placeholder: 'chrome.exe', noResolve: false },
  { value: 'PROCESS-PATH', label: '进程路径', placeholder: 'C:\\Program Files\\App\\app.exe', noResolve: false },
  { value: 'NETWORK', label: '网络类型', placeholder: 'tcp 或 udp', noResolve: false },
  { value: 'RULE-SET', label: '规则集', placeholder: '', noResolve: true },
];

export function ruleTypeInfo(type: RuleType): RuleTypeInfo {
  return RULE_TYPES.find((t) => t.value === type) ?? (RULE_TYPES[0] as RuleTypeInfo);
}

/** 规则列表里显示的匹配内容：RULE-SET 显示规则集名 */
export function rulePayloadText(rule: RuleInput, providers: readonly Provider[]): string {
  if (rule.ruleType !== 'RULE-SET') return rule.payload;
  return providers.find((p) => String(p.id) === rule.payload)?.name ?? '已删除的规则集';
}

export function defaultRule(): RuleInput {
  return { ruleType: 'DOMAIN-SUFFIX', payload: '', target: 'DIRECT', noResolve: false, enabled: true };
}

/** 问题在哪个页面处理 */
export function pageOfIssue(kind: IssueKind): PageId {
  switch (kind) {
    case 'group':
      return 'orchestration';
    case 'rule':
    case 'provider':
    case 'settings':
      return 'rules';
    case 'override':
      return 'settings';
  }
}

/** 按「订阅 → 节点」分组，成员选择器和预览里用 */
export function nodesBySubscription(nodes: readonly Node[]): { name: string; nodes: Node[] }[] {
  const groups = new Map<number, { name: string; nodes: Node[] }>();
  for (const node of nodes) {
    const entry = groups.get(node.subscriptionId);
    if (entry) entry.nodes.push(node);
    else groups.set(node.subscriptionId, { name: node.subscriptionName, nodes: [node] });
  }
  return [...groups.values()];
}

/** 数组里交换相邻两项（成员排序）；越界时原样返回 */
export function moveItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const other = index + delta;
  const next = [...items];
  const a = next[index];
  const b = next[other];
  if (a === undefined || b === undefined) return next;
  next[index] = b;
  next[other] = a;
  return next;
}
