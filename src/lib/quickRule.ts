// 快速规则对话框用到的纯逻辑：常用服务清单、域名输入的解析、可选的地区。不引用 React，配有单测。

import type { Node, RuleType, Subscription } from './ipc';
import { regionName } from './subscription';

export interface ServiceGroup {
  label: string;
  services: readonly { label: string; geosite: string }[];
}

/** 常用服务 → geosite 分类名。分类名必须存在于随包的 `resources/geosite.dat`（不存在会让整份配置被内核拒绝），
 *  由 quickRule.test.ts 对照数据文件保证；更新 geo 数据后跑一次测试 */
export const SERVICES: readonly ServiceGroup[] = [
  {
    label: 'AI',
    services: [
      { label: 'OpenAI / ChatGPT', geosite: 'openai' },
      { label: 'Claude', geosite: 'anthropic' },
      { label: 'Gemini', geosite: 'google-gemini' },
      { label: '全部 AI 服务', geosite: 'category-ai-!cn' },
    ],
  },
  {
    label: '流媒体',
    services: [
      { label: 'Netflix', geosite: 'netflix' },
      { label: 'YouTube', geosite: 'youtube' },
      { label: 'Disney+', geosite: 'disney' },
      { label: 'HBO', geosite: 'hbo' },
      { label: 'Prime Video', geosite: 'primevideo' },
      { label: 'Spotify', geosite: 'spotify' },
      { label: 'TikTok', geosite: 'tiktok' },
      { label: 'Twitch', geosite: 'twitch' },
      { label: '哔哩哔哩', geosite: 'bilibili' },
      { label: '巴哈姆特', geosite: 'bahamut' },
    ],
  },
  {
    label: '社交',
    services: [
      { label: 'Telegram', geosite: 'telegram' },
      { label: 'X / Twitter', geosite: 'twitter' },
      { label: 'Facebook', geosite: 'facebook' },
      { label: 'Instagram', geosite: 'instagram' },
      { label: 'WhatsApp', geosite: 'whatsapp' },
      { label: 'Discord', geosite: 'discord' },
      { label: 'Reddit', geosite: 'reddit' },
      { label: 'Pixiv', geosite: 'pixiv' },
    ],
  },
  {
    label: '开发与工具',
    services: [
      { label: 'Google', geosite: 'google' },
      { label: 'GitHub', geosite: 'github' },
      { label: 'Microsoft', geosite: 'microsoft' },
      { label: 'OneDrive', geosite: 'onedrive' },
      { label: 'Apple', geosite: 'apple' },
      { label: 'Amazon', geosite: 'amazon' },
      { label: 'Cloudflare', geosite: 'cloudflare' },
      { label: 'Docker', geosite: 'docker' },
      { label: 'Hugging Face', geosite: 'huggingface' },
      { label: 'NVIDIA', geosite: 'nvidia' },
    ],
  },
  {
    label: '游戏',
    services: [
      { label: 'Steam', geosite: 'steam' },
      { label: 'Epic Games', geosite: 'epicgames' },
      { label: '全部游戏平台', geosite: 'category-games' },
    ],
  },
  {
    label: '其他',
    services: [
      { label: 'PayPal', geosite: 'paypal' },
      { label: '学术网站', geosite: 'category-scholar-!cn' },
      { label: '广告', geosite: 'category-ads-all' },
    ],
  },
];

export type MatchResult =
  | { ok: true; ruleType: Extract<RuleType, 'DOMAIN-SUFFIX' | 'IP-CIDR'>; payload: string; noResolve: boolean }
  | { ok: false; message: string };

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// 至少两段：只填一个词（google）多半是想按关键字匹配，那是高级规则的事，这里不猜
const DOMAIN = /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/;

/** 把用户输入（域名、完整网址、IPv4 地址）变成一条规则的类型和内容。
 *  域名一律生成后缀规则：填 example.com 的人要的是「这个网站」，包括它的子域名 */
export function parseMatch(input: string): MatchResult {
  const text = input.trim();
  if (text === '') return { ok: false, message: '请输入域名或网址' };

  // 自己切主机名而不用 URL 解析：URL 会把 1.2.3、123 这类输入「规范化」成别的 IPv4 地址
  const rest = text.includes('://') ? text.slice(text.indexOf('://') + 3) : text;
  const host = (rest.split(/[/?#]/)[0] ?? '')
    .replace(/^.*@/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .toLowerCase()
    .replace(/^www\./, '');

  const octets = IPV4.exec(host);
  if (octets !== null) {
    if (octets.slice(1).some((part) => Number(part) > 255)) {
      return { ok: false, message: `「${host}」不是有效的 IPv4 地址` };
    }
    // 目标本来就是 IP，不需要为了匹配这条规则去解析域名
    return { ok: true, ruleType: 'IP-CIDR', payload: `${host}/32`, noResolve: true };
  }
  if (host.length <= 253 && DOMAIN.test(host)) {
    return { ok: true, ruleType: 'DOMAIN-SUFFIX', payload: host, noResolve: false };
  }
  return { ok: false, message: '认不出域名，请输入像 example.com 这样的域名、完整网址或 IPv4 地址' };
}

export interface RegionOption {
  code: string;
  name: string;
  count: number;
}

/** 可以作为快速规则目标的地区：启用订阅的节点里出现过的，节点多的在前（与默认模板建组的顺序一致） */
export function regionOptions(
  nodes: readonly Node[],
  subscriptions: readonly Subscription[],
): RegionOption[] {
  const enabled = new Set(subscriptions.filter((s) => s.enabled).map((s) => s.id));
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (node.region === null || !enabled.has(node.subscriptionId)) continue;
    counts.set(node.region, (counts.get(node.region) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, count]) => ({ code, name: regionName(code), count }));
}
