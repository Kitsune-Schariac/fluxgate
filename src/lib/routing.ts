// 代理组页、规则页、设置页共用的纯逻辑：规则类型、目标显示、底规则拆列、问题定位。不引用 React，配有单测。

import type { PageId } from '../navigation';
import type { IssueKind, Node, OverrideRule, RuleInput, RuleType, Target } from './ipc';

/** 与 src-tauri/src/compiler/score.rs 的 VARIABLES 一致，设置页作为提示 */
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

export function defaultRule(): RuleInput {
  return {
    ruleType: 'DOMAIN-SUFFIX',
    payload: '',
    target: { kind: 'direct' },
    noResolve: false,
    enabled: true,
  };
}

/** 已有规则 → 提交用的输入：改开关、撤销删除时原样带回其余字段 */
export function inputOf(rule: OverrideRule): RuleInput {
  return {
    ruleType: rule.ruleType,
    payload: rule.payload,
    target: rule.target,
    noResolve: rule.noResolve,
    enabled: rule.enabled,
  };
}

/** 目标在界面上的名字。组和节点直接用保存时的名称：失效时也要能看出原本指向什么 */
export function targetLabel(target: Target): string {
  switch (target.kind) {
    case 'direct':
      return '直连';
    case 'reject':
      return '拒绝';
    case 'group':
      return target.name;
    case 'node':
      return target.name;
    case 'smart':
      return target.name;
  }
}

/** 目标选择器里比较两个目标用；节点的 id 和名称都参与，避免同名节点互相顶掉 */
export function targetKey(target: Target): string {
  switch (target.kind) {
    case 'direct':
      return 'direct';
    case 'reject':
      return 'reject';
    case 'group':
      return `group:${target.name}`;
    case 'node':
      return `node:${String(target.id)}`;
    case 'smart':
      return `smart:${String(target.id)}`;
  }
}

/** 底规则按逗号拆成「类型 / 内容 / 目标」三列。复合规则和拆不动的行返回整行原文 */
export type BaseRule =
  | { kind: 'raw'; text: string }
  | { kind: 'split'; text: string; type: string; payload: string; target: string };

const COMPOSITE_PREFIXES = ['AND', 'OR', 'NOT', 'SUB-RULE'];

export function parseBaseRule(line: string): BaseRule {
  const text = line.trim();
  if (text === '') return { kind: 'raw', text };
  const upper = text.toUpperCase();
  // 复合规则的每个分支里也有逗号，按列拆会把括号和子规则切碎
  if (COMPOSITE_PREFIXES.some((prefix) => upper.startsWith(`${prefix},`))) {
    return { kind: 'raw', text };
  }
  const partList = text.split(',').map((part) => part.trim());
  const last = (partList[partList.length - 1] ?? '').toLowerCase();
  // no-resolve / src 是可选修饰，写在目标后面；认出来才不会把它当成目标
  const modifier = partList.length >= 3 && (last === 'no-resolve' || last === 'src') ? partList.pop() : undefined;
  const type = partList[0] ?? '';
  // MATCH 这类只有「类型,目标」两段，没有匹配内容
  if (partList.length === 2) {
    return { kind: 'split', text, type, payload: '', target: partList[1] ?? '' };
  }
  if (partList.length < 2) return { kind: 'raw', text };
  const payload = partList.slice(1, -1);
  if (modifier !== undefined) payload.push(modifier);
  return {
    kind: 'split',
    text,
    type,
    // 修饰和内容放在同一列：它们属于匹配条件，不是目标
    payload: payload.join(','),
    target: partList[partList.length - 1] ?? '',
  };
}

/** 问题在哪个页面处理 */
export function pageOfIssue(kind: IssueKind): PageId {
  switch (kind) {
    case 'group':
      return 'proxy';
    case 'chain':
      return 'chain';
    case 'rule':
    case 'settings':
      return 'rules';
    case 'override':
      return 'settings';
  }
}

/** 按「订阅 → 节点」分组，目标选择器里用；顺序按节点列表里第一次出现的顺序 */
export function nodesBySubscription(nodes: readonly Node[]): { name: string; nodes: Node[] }[] {
  const groups = new Map<number, { name: string; nodes: Node[] }>();
  for (const node of nodes) {
    const entry = groups.get(node.subscriptionId);
    if (entry) entry.nodes.push(node);
    else groups.set(node.subscriptionId, { name: node.subscriptionName, nodes: [node] });
  }
  return [...groups.values()];
}

/** 从连接页「为它加规则」带到规则页的预填：域名和这条连接走的最外层组（直连时为 null） */
export interface RulePrefill {
  host: string;
  group: string | null;
}
