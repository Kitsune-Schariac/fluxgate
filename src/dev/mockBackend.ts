// 开发用的假后端：在普通浏览器里打开 `pnpm dev` 就能看到全部页面，不用起 Tauri 和内核。
// 只由 main.tsx 在开发模式、且不在 Tauri 里时动态加载，生产构建不会带上。
// 用 URL 的 ?scene= 换场景：off（没接管流量）、empty（没有订阅）、fault（内核故障）、many（500 条连接）、nodes（200 多个节点）、noproc（没开识别进程）、noapps（手机没给读应用列表权限）、
// update（有新版本，能走完下载）、updatefail（检查和下载都失败）、mesh（组网已连接）、meshfail（组网连不上）
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';

import type {
  ChainView,
  CompileStatus,
  CompilerSettings,
  ConnectionView,
  CoreStatus,
  GroupView,
  LogEntry,
  MeshSettings,
  MeshStatus,
  Node,
  NodeEval,
  OverrideRule,
  QuickRuleInput,
  Routing,
  RuleInput,
  SmartGroupInput,
  SmartGroupView,
  Subscription,
  Target,
  TrafficPoint,
  Release,
  UpdateState,
  UpdateStatus,
} from '../lib/ipc';

const scene = new URLSearchParams(window.location.search).get('scene') ?? '';
const now = () => Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
let vpnRunning = scene !== 'off';

const NODE_ROWS: [string, string | null, string, number | null, number][] = [
  ['香港 01 IEPL', 'HK', 'trojan', 38, 1],
  ['香港 02 IEPL', 'HK', 'trojan', 41, 1],
  ['香港 03', 'HK', 'ss', 67, 1],
  ['香港 04', 'HK', 'ss', 72, 1],
  ['香港 05 家宽', 'HK', 'vless', 96, 1],
  ['香港 06', 'HK', 'ss', 188, 1],
  ['日本 东京 01 IEPL', 'JP', 'trojan', 58, 1],
  ['日本 东京 02 IEPL', 'JP', 'trojan', 61, 1],
  ['日本 东京 03', 'JP', 'hysteria2', 74, 1],
  ['日本 大阪 01', 'JP', 'ss', 88, 1],
  ['日本 东京 04 家宽', 'JP', 'vless', 131, 1],
  ['新加坡 01 IEPL', 'SG', 'trojan', 69, 1],
  ['新加坡 02', 'SG', 'hysteria2', 83, 1],
  ['新加坡 03', 'SG', 'ss', 104, 1],
  ['新加坡 04', 'SG', 'ss', null, 1],
  ['台湾 台北 01', 'TW', 'trojan', 52, 1],
  ['台湾 台北 02 家宽', 'TW', 'vless', 77, 1],
  ['美国 洛杉矶 01', 'US', 'trojan', 156, 1],
  ['美国 圣何塞 01', 'US', 'hysteria2', 149, 1],
  ['美国 西雅图 01', 'US', 'ss', 171, 1],
  ['美国 纽约 01', 'US', 'ss', 228, 2],
  ['韩国 首尔 01', 'KR', 'trojan', 81, 2],
  ['韩国 首尔 02', 'KR', 'ss', 119, 2],
  ['德国 法兰克福 01', 'DE', 'ss', 236, 2],
  ['英国 伦敦 01', 'GB', 'ss', 251, 2],
  ['搬瓦工 LA 自建', 'US', 'vless', 144, 3],
  ['住宅 IP 洛杉矶', 'US', 'socks5', 192, 3],
];
// 节点很多时看滚动和排版：含超时、没测过、认不出地区和特别长的名字
if (scene === 'nodes') {
  const cities: readonly [string, string | null][] = [['香港', 'HK'], ['日本 东京', 'JP'], ['新加坡', 'SG'], ['台湾 台北', 'TW'], ['美国 圣何塞', 'US'], ['韩国 首尔', 'KR'], ['Premium Relay', null]];
  const types = ['trojan', 'vless', 'hysteria2', 'ss', 'vmess', 'tuic'];
  for (let i = 0; i < 196; i++) {
    const [city, region] = cities[i % cities.length] ?? ['香港', 'HK'];
    const long = i % 23 === 5 ? ' 三网优化 BGP 流媒体解锁 高速专线' : '';
    NODE_ROWS.push([`${city} ${String(20 + i)}${long}`, region, types[i % types.length] ?? 'ss', i % 13 === 9 ? null : 40 + ((i * 37) % 290), 1]);
  }
}
const SUB_NAMES: Record<number, string> = { 1: '云桥', 2: '北极星', 3: '自建节点' };

const nodes: Node[] = NODE_ROWS.map(([name, region, type, , sub], i) => ({
  id: i + 1,
  name,
  type,
  region,
  subscriptionId: sub,
  subscriptionName: SUB_NAMES[sub] ?? '',
}));
const delays: Record<string, number | null> = Object.fromEntries(
  NODE_ROWS.map(([name, , , ms]) => [name, ms]),
);
const inRegions = (...codes: string[]) =>
  nodes.filter((n) => codes.includes(n.region ?? '')).map((n) => n.name);

const subscriptions: Subscription[] = [
  {
    id: 1, name: '云桥', kind: 'remote', url: 'https://sub.cloudbridge.example/api?token=x', userAgent: '',
    viaProxy: false, intervalMin: 720, enabled: true, updatedAt: now() - 7200, attemptedAt: now() - 7200,
    lastError: null, upload: 21 * GB, download: 178.4 * GB, total: 512 * GB, expireAt: now() + 43 * 86400,
    skipped: 0, filtered: 2, nodeCount: 20, hasConfig: true, updating: false,
  },
  {
    id: 2, name: '北极星', kind: 'remote', url: 'https://polaris.example/s/abc', userAgent: '',
    viaProxy: true, intervalMin: 1440, enabled: true, updatedAt: now() - 18000, attemptedAt: now() - 18000,
    lastError: null, upload: 8 * GB, download: 105.8 * GB, total: 200 * GB, expireAt: now() + 9 * 86400,
    skipped: 1, filtered: 2, nodeCount: 5, hasConfig: true, updating: false,
  },
  {
    id: 3, name: '自建节点', kind: 'local', url: null, userAgent: '', viaProxy: false, intervalMin: 0,
    enabled: true, updatedAt: now() - 6 * 86400, attemptedAt: null, lastError: null, upload: null,
    download: null, total: null, expireAt: null, skipped: 0, filtered: 0, nodeCount: 2, hasConfig: false,
    updating: false,
  },
  {
    id: 4, name: '备用机场', kind: 'remote', url: 'https://backup.example/link', userAgent: '', viaProxy: false,
    intervalMin: 1440, enabled: false, updatedAt: now() - 3 * 86400, attemptedAt: now() - 3600,
    lastError: '连接超时', upload: 3 * GB, download: 85 * GB, total: 100 * GB, expireAt: now() + 5 * 86400,
    skipped: 0, filtered: 0, nodeCount: 24, hasConfig: true, updating: false,
  },
];

const group = (name: string, type: string, members: string[], extra: Partial<GroupView> = {}): GroupView => ({
  name,
  type,
  members: members.map((m) => ({
    name: m,
    kind: nodes.some((n) => n.name === m) ? 'node' : m === 'DIRECT' ? 'builtin' : 'group',
  })),
  dynamic: false,
  takenOver: false,
  smartId: null,
  ...extra,
});
const allNames = nodes.map((n) => n.name);
let groups: GroupView[] = [
  group('节点选择', 'select', ['自动选择', '低延迟池', ...allNames, 'DIRECT']),
  group('自动选择', 'url-test', inRegions('HK', 'JP', 'TW'), { takenOver: true }),
  group('国外 AI', 'select', inRegions('US', 'JP', 'SG')),
  group('流媒体', 'select', inRegions('SG', 'HK', 'TW', 'US')),
  group('Telegram', 'select', inRegions('SG', 'DE', 'HK')),
  group('GitHub', 'select', ['节点选择', ...inRegions('JP', 'US', 'HK')]),
  group('游戏平台', 'select', ['DIRECT', ...inRegions('HK', 'JP')]),
  group('低延迟池', 'select', inRegions('HK', 'JP'), { takenOver: true, smartId: 1 }),
];
const selections: Record<string, string> = {
  节点选择: '日本 东京 01 IEPL',
  自动选择: '香港 01 IEPL',
  '国外 AI': '美国 圣何塞 01',
  流媒体: '新加坡 02',
  Telegram: '新加坡 01 IEPL',
  GitHub: '节点选择',
  游戏平台: '香港 02 IEPL',
  低延迟池: '香港 01 IEPL',
};
let smartGroups: SmartGroupView[] = [
  {
    id: 1, name: '低延迟池', pool: { kind: 'region', code: 'HK' }, probeUrl: null, failoverOnly: false,
    poolSize: 6, inConfig: true, issue: null,
  },
  {
    id: 2, name: '流媒体', pool: { kind: 'region', code: 'SG' }, probeUrl: 'https://www.netflix.com/title/80018499',
    failoverOnly: true, poolSize: 0, inConfig: false, issue: '与机场的代理组「流媒体」重名，改个名字才会生效',
  },
];

let ruleId = 20;
const rule = (id: number, ruleType: RuleInput['ruleType'], payload: string, target: Target, more: Partial<OverrideRule> = {}): OverrideRule => ({
  id, ruleType, payload, target, noResolve: false, enabled: true, invalid: null, ...more,
});
let rules: OverrideRule[] = [
  rule(1, 'DOMAIN-SUFFIX', 'anthropic.com', { kind: 'group', name: '国外 AI' }),
  rule(2, 'DOMAIN-SUFFIX', 'chatgpt.com', { kind: 'group', name: '国外 AI' }),
  rule(3, 'DOMAIN-KEYWORD', 'github', { kind: 'group', name: 'GitHub' }),
  rule(4, 'PROCESS-NAME', 'Spotify.exe', { kind: 'smart', id: 1, name: '低延迟池' }),
  rule(5, 'DOMAIN-SUFFIX', 'internal.corp.example', { kind: 'direct' }),
  rule(6, 'IP-CIDR', '10.20.0.0/16', { kind: 'direct' }, { noResolve: true, enabled: false }),
  rule(7, 'RULE-SET', 'streaming', { kind: 'node', id: 99, name: '新加坡 09' }, { invalid: '节点「新加坡 09」已不在订阅里，这条规则暂不生效' }),
  rule(8, 'DST-PORT', '25', { kind: 'reject' }),
];
const BASE = [
  'DOMAIN-SUFFIX,googlevideo.com,节点选择', 'GEOSITE,google,节点选择', 'RULE-SET,ads,REJECT', 'RULE-SET,steam-cn,DIRECT',
  'IP-CIDR,149.154.160.0/20,Telegram,no-resolve', 'GEOSITE,category-games,游戏平台',
  'AND,((NETWORK,UDP),(DST-PORT,443)),REJECT', 'GEOSITE,cn,DIRECT', 'GEOIP,CN,DIRECT',
];
const baseRules = [...BASE, ...Array.from({ length: 4000 }, (_, i) => `DOMAIN-SUFFIX,site-${String(i)}.example,${['节点选择', 'DIRECT', '流媒体'][i % 3] ?? ''}`), 'MATCH,节点选择'];

let chains: ChainView[] = [
  chainOf(27, '住宅 IP 洛杉矶', '香港 01 IEPL'),
  { ...chainOf(26, '搬瓦工 LA 自建', '香港 01 IEPL'), subscriptionFront: '香港 03', excludedFrom: ['自动选择', '低延迟池'] },
  { ...chainOf(21, '美国 纽约 01', '低延迟池'), target: { kind: 'smart', id: 1, name: '低延迟池' }, directInFront: true },
  { ...chainOf(14, '新加坡 03', '流媒体'), target: { kind: 'group', name: '流媒体' }, front: null, blocked: '前置组里包含它自己，会形成环路，已拦截' },
  { ...chainOf(98, '旧的住宅 IP', '香港 02 IEPL'), nodeMissing: true, front: null },
];
function chainOf(nodeId: number, nodeName: string, front: string): ChainView {
  const target = nodes.find((n) => n.name === front);
  return {
    nodeId, nodeName, nodeMissing: false, target: { kind: 'node', id: target?.id ?? 0, name: front },
    subscriptionFront: null, front, blocked: null, excludedFrom: [], directInFront: false,
  };
}

let settings: CompilerSettings = {
  mainSubscriptionId: 1, ipv6: false, dnsMode: 'fake-ip', overrideYaml: 'tcp-concurrent: true\nsniffer:\n  enable: true',
  probeUrl: 'https://www.gstatic.com/generate_204', findProcess: scene !== 'noproc', outboundInterface: null,
  engine: {
    takeover: true, score: 'fail_rate_1h * 1000 + latency_p50', intervalSec: 60, timeoutMs: 5000,
    select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
  },
};
let core: CoreStatus = {
  backend: 'service',
  core: scene === 'fault' ? { state: 'faulted', reason: '连续 5 次启动失败：端口 7890 被占用' } : { state: 'running', pid: 18324 },
  settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 7890, systemProxy: scene !== 'off' },
  tunAvailable: true,
  error: null,
};
const meshOn = scene === 'mesh' || scene === 'meshfail';
let mesh: MeshSettings = {
  enabled: meshOn, server: meshOn ? 'tcp://mesh.example.com:11010' : '', networkName: meshOn ? 'home' : '',
  networkSecret: meshOn ? 'demo-secret' : '', virtualIp: meshOn ? '100.100.77.3/24' : '', allowAccess: false,
};
let meshStatus: MeshStatus =
  scene === 'mesh' ? { state: 'connected' }
  : scene === 'meshfail' ? { state: 'failed', reason: '服务器断开了连接，请检查网络名和网络密钥' }
  : { state: 'disabled' };
const setMeshStatus = (next: MeshStatus) => {
  meshStatus = next;
  void emit('mesh-status', next);
};
let compile: CompileStatus = {
  state: 'ok', issues: [], pending: false, appliedAt: now() - 600,
  warnings: [
    { location: { kind: 'rule', id: 7 }, message: '第 7 条覆盖规则指向的节点「新加坡 09」不存在' },
    { location: { kind: 'chain', id: 14 }, message: '「新加坡 03」的链式代理会形成环路，已拦截' },
  ],
};

const APPS: readonly [string, string, string, string, number, number, number][] = [
  ['chrome.exe', 'rr4---sn-oguelnzl.googlevideo.com', 'DomainSuffix,googlevideo.com', '节点选择', 1840, 412, 728],
  ['chrome.exe', 'www.google.com', 'GeoSite,google', '节点选择', 36, 4, 202],
  ['Code.exe', 'api.githubcopilot.com', 'DomainKeyword,github', 'GitHub', 48, 12, 2470],
  ['git.exe', 'github.com', 'DomainKeyword,github', 'GitHub', 612, 96, 34],
  ['Claude.exe', 'api.anthropic.com', 'DomainSuffix,anthropic.com', '国外 AI', 128, 38, 1135],
  ['chrome.exe', 'chatgpt.com', 'DomainSuffix,chatgpt.com', '国外 AI', 22, 9, 461],
  ['Telegram.exe', '149.154.167.91', 'IPCIDR,149.154.160.0/20', 'Telegram', 84, 61, 8047],
  ['Spotify.exe', 'audio-fa.scdn.co', 'RuleSet,streaming', '流媒体', 164, 88, 1590],
  ['WeChat.exe', 'szextshort.weixin.qq.com', 'GeoSite,cn', 'DIRECT', 18, 33, 10931],
  ['steam.exe', 'cache-sha1.steamcontent.com', 'RuleSet,steam-cn', 'DIRECT', 920, 640, 587],
  ['chrome.exe', 'i0.hdslb.com', 'GeoSite,cn', 'DIRECT', 210, 74, 312],
];
// 手机上看到的是包名；没装在列表里的（系统组件）只有包名可显示
const PACKAGES: Readonly<Record<string, [string, string]>> = {
  'chrome.exe': ['com.android.chrome', 'Chrome'], 'Code.exe': ['com.github.android', 'GitHub'], 'git.exe': ['com.termux', 'Termux'],
  'Claude.exe': ['com.anthropic.claude', 'Claude'], 'Telegram.exe': ['org.telegram.messenger', 'Telegram'], 'Spotify.exe': ['com.spotify.music', 'Spotify'],
  'WeChat.exe': ['com.tencent.mm', '微信'], 'steam.exe': ['com.valvesoftware.android.steam.community', ''],
};
const phone = new URLSearchParams(window.location.search).get('platform') === 'android';
const started = Date.now();
let closed = new Set<string>();
function chainNames(outer: string): string[] {
  if (outer === 'DIRECT' || core.settings.mode === 'direct') return ['DIRECT'];
  const path = [core.settings.mode === 'global' ? 'GLOBAL' : outer];
  for (;;) {
    const next = path[0] === 'GLOBAL' ? selections['节点选择'] : selections[path[0] ?? ''];
    if (next === undefined || path.length > 6) return path;
    path.unshift(next);
  }
}
function connections(): ConnectionView[] {
  if (phone ? !vpnRunning : !core.settings.systemProxy && !core.settings.tun) return [];
  const rows = scene === 'many' ? Array.from({ length: 500 }, (_, i) => APPS[i % APPS.length] ?? APPS[0]) : APPS;
  return rows.flatMap((row, i) => {
    if (row === undefined) return [];
    const [process, host, ruleText, outer, speed, mb, secs] = row;
    const id = `c${String(i)}`;
    if (closed.has(id)) return [];
    const t = (Date.now() - started) / 1000;
    const wave = 1 + 0.18 * Math.sin(t / 3 + i);
    const app = phone ? (PACKAGES[process]?.[0] ?? process) : scene === 'many' ? process.replace('.exe', `${String(i % 40)}.exe`) : process;
    return [{
      id, host, process: settings.findProcess ? app : '', rule: ruleText, chains: chainNames(outer), network: i % 5 === 4 ? 'udp' : 'tcp',
      upload: mb * 1024 * 61, download: mb * 1024 * 1024 + speed * 1024 * t, uploadSpeed: speed * 40, downloadSpeed: speed * 1024 * wave,
      start: new Date(started - secs * 1000).toISOString(),
    }];
  });
}

const metric = (ms: number, i: number) => ({
  latencyLast: ms + (i % 5), latencyP50: ms, latencyAvg: ms + 2, jitter: 3 + (i % 7), failRate10m: i > 4 ? 0.02 : 0,
  failRate1h: i > 4 ? 0.021 : 0, samples1h: 58, consecutiveFails: 0,
});
const evals = (name: string): NodeEval[] =>
  (groups.find((g) => g.name === name)?.members ?? []).map((m, i) => ({
    nodeId: nodes.find((n) => n.name === m.name)?.id ?? i, name: m.name, status: i === 6 ? 'down' : 'ok',
    score: i === 6 ? null : (delays[m.name] ?? 300) + (i > 4 ? 21 : 0), metrics: metric(delays[m.name] ?? 300, i),
  }));

function trend(from: number, to: number, step: number): TrafficPoint[] {
  const points: TrafficPoint[] = [];
  for (let at = from; at < Math.min(to, now()); at += step) {
    const h = new Date(at * 1000).getHours();
    const busy = h < 7 ? 0.05 : 0.6 + 0.5 * Math.sin(at / 9000) + 0.3 * Math.sin(at / 41000);
    points.push({ at, download: Math.max(0, busy) * step * 260_000, upload: Math.max(0, busy) * step * 21_000 });
  }
  return points;
}
const TOPS: Record<string, readonly [string, number, number][]> = {
  node: [['日本 东京 01 IEPL', 38.2, 3.1], ['DIRECT', 24.6, 3.4], ['新加坡 02', 14.1, 0.6], ['美国 圣何塞 01', 8.8, 0.9], ['新加坡 01 IEPL', 4.9, 0.4]],
  host: [['rr4---sn-oguelnzl.googlevideo.com', 31.4, 0.4], ['cache-sha1.steamcontent.com', 17.9, 0.1], ['github.com', 9.6, 2.8], ['audio-fa.scdn.co', 7.2, 0.1], ['api.anthropic.com', 5.1, 0.8]],
  process: [['chrome.exe', 44.7, 2.6], ['steam.exe', 17.9, 0.1], ['git.exe', 9.6, 2.8], ['', 7.2, 0.1], ['Claude.exe', 5.1, 0.8]],
  rule: [['Match', 40.3, 2.7], ['GeoSite,cn', 24.6, 3.4], ['RuleSet,streaming', 14.1, 0.6], ['DomainSuffix,anthropic.com', 8.8, 0.9]],
};

const LOGS: readonly [string, string][] = [
  ['info', '[TCP] chrome.exe --> rr4---sn-oguelnzl.googlevideo.com:443 match DomainSuffix(googlevideo.com) using 节点选择[日本 东京 01 IEPL]'],
  ['debug', '[DNS] hijack udp:192.168.1.1:53 from 198.18.0.1:52344'],
  ['warning', '[TCP] dial 流媒体 (match RuleSet/streaming) --> audio-fa.scdn.co:443 error: connect timeout, retrying'],
  ['info', '[UDP] WeChat.exe --> szextshort.weixin.qq.com:443 match GeoSite(cn) using DIRECT'],
  ['error', '[Provider] 备用机场 pull error: Get "https://sub.example/api": context deadline exceeded'],
  ['info', '[TCP] Claude.exe --> api.anthropic.com:443 match DomainSuffix(anthropic.com) using 国外 AI[美国 圣何塞 01]'],
];

function routing(): Routing {
  if (scene === 'empty') {
    return {
      source: { kind: 'none', subscriptionId: null, subscriptionName: null, providesDns: false },
      groups: [], smartGroups: [], providers: [], baseRules: [], overrideRules: [], chains: [], settings,
    };
  }
  const main = subscriptions.find((s) => s.id === settings.mainSubscriptionId) ?? subscriptions[0];
  return {
    source: { kind: 'airport', subscriptionId: main?.id ?? null, subscriptionName: main?.name ?? null, providesDns: true },
    groups, smartGroups, baseRules, overrideRules: rules, chains, settings,
    providers: [
      { name: 'streaming', type: 'http', behavior: 'domain', format: 'mrs', url: 'https://rules.example/streaming.mrs', intervalSec: 86400 },
      { name: 'ads', type: 'http', behavior: 'domain', format: 'yaml', url: 'https://rules.example/ads.yaml', intervalSec: 86400 },
      { name: 'company', type: 'file', behavior: 'classical', format: 'yaml', url: null, intervalSec: null },
    ],
  };
}
/** 改完配置就当作重新下发了一次，和真实后端的推送顺序一致 */
function applied<T>(value: T): T {
  compile = { ...compile, appliedAt: now() };
  void emit('compile-status', compile);
  return value;
}

let feeding = false;
let realtime = false;
let logLevel: string | null = null;
type Args = Record<string, unknown>;

const RELEASE: Release = {
  version: '0.3.0',
  publishedAt: '2026-12-30T03:00:00Z',
  notes: '可以在应用里检查和安装更新了。\n修复 Android 升级后偶尔白屏。\n连接页在几千条连接时更省内存。',
  asset: { url: '', size: 23_828_645, sha256: '' },
};
let update: UpdateStatus = {
  currentVersion: '0.2.0',
  autoCheck: true,
  lastCheckedAt: now() - 7200,
  state: scene === 'update' ? { phase: 'available', release: RELEASE } : { phase: 'idle' },
};
let cancelUpdate = false;
const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
function setUpdate(state: UpdateState): UpdateStatus {
  update = { ...update, state };
  void emit('update-status', update);
  return update;
}
async function mockCheck() {
  setUpdate({ phase: 'checking' });
  await pause(800);
  if (scene === 'updatefail') {
    return setUpdate({ phase: 'failed', message: '请求超时（经代理时：连接失败）', release: null });
  }
  update = { ...update, lastCheckedAt: now() };
  return setUpdate(scene === 'update' ? { phase: 'available', release: RELEASE } : { phase: 'upToDate' });
}
async function mockDownload() {
  cancelUpdate = false;
  for (let i = 0; i <= 20; i += 1) {
    setUpdate({ phase: 'downloading', release: RELEASE, received: (RELEASE.asset.size * i) / 20 });
    await pause(200);
    // 类型收窄看不到 await 期间的改写
    if (cancelUpdate as boolean) return setUpdate({ phase: 'available', release: RELEASE });
  }
  return setUpdate({ phase: 'ready', release: RELEASE });
}

const handlers: Record<string, (args: Args) => unknown> = {
  get_update_status: () => update,
  check_update: mockCheck,
  set_update_auto_check: (args) => {
    update = { ...update, autoCheck: args.enabled as boolean };
    return setUpdate(update.state);
  },
  download_update: mockDownload,
  cancel_update_download: () => {
    cancelUpdate = true;
  },
  install_update: async () => {
    setUpdate({ phase: 'installing', release: RELEASE });
    await pause(1500);
    setUpdate({ phase: 'ready', release: RELEASE });
  },
  open_release_page: () => undefined,
  get_app_info: () => ({ version: '0.1.0', dataDir: 'C:\\ProgramData\\FluxGate', dbPath: 'C:\\ProgramData\\FluxGate\\fluxgate.db', schemaVersion: 14, platform: 'windows' }),
  list_network_interfaces: () => ({
    detected: '以太网',
    interfaces: [
      { name: '以太网', description: 'Realtek PCIe 2.5GbE', up: true, hasDefaultRoute: true },
      { name: 'WLAN', description: 'Intel Wi-Fi 6E', up: false, hasDefaultRoute: false },
    ],
  }),
  get_core_status: () => core,
  update_core_settings: ({ patch }) => (core = { ...core, settings: { ...core.settings, ...(patch as object) } }),
  restart_core: () => undefined,
  get_mesh: () => ({ settings: mesh, status: meshStatus }),
  save_mesh: ({ settings: next }) => {
    const wanted = next as MeshSettings;
    if (wanted.enabled && wanted.server === '') throw new Error('请填写服务器地址');
    mesh = wanted;
    setMeshStatus({ state: wanted.enabled ? 'connecting' : 'disabled' });
    if (wanted.enabled) setTimeout(() => { if (mesh.enabled) setMeshStatus({ state: 'connected' }); }, 2000);
    return { settings: mesh, status: meshStatus };
  },
  start_core_logs: ({ level }) => void (logLevel = level as string),
  stop_core_logs: () => void (logLevel = null),
  list_subscriptions: () => (scene === 'empty' ? [] : subscriptions),
  list_nodes: () => (scene === 'empty' ? [] : nodes),
  add_remote_subscription: () => { throw new Error('假后端：拉取失败，HTTP 403'); },
  add_local_subscription: () => { throw new Error('假后端：没有解析出节点'); },
  edit_subscription: ({ id, patch }) => {
    const i = subscriptions.findIndex((s) => s.id === id);
    const old = subscriptions[i];
    if (old) subscriptions[i] = { ...old, ...(patch as object) };
    return subscriptions[i];
  },
  replace_local_content: () => subscriptions[2],
  refresh_subscription: ({ id }) => subscriptions.find((s) => s.id === id),
  delete_subscription: ({ id }) => void subscriptions.splice(subscriptions.findIndex((s) => s.id === id), 1),
  get_routing: routing,
  get_compile_status: () => compile,
  create_rule: ({ input }) => {
    const next = { ...(input as RuleInput), id: ++ruleId, invalid: null };
    rules = [...rules, next];
    return applied(next);
  },
  update_rule: ({ id, input }) => {
    rules = rules.map((r) => (r.id === id ? { ...r, ...(input as RuleInput) } : r));
    return applied(rules.find((r) => r.id === id));
  },
  delete_rule: ({ id }) => { applied(void (rules = rules.filter((r) => r.id !== id))); },
  move_rule: ({ id, delta }) => { move(id as number, rules.findIndex((r) => r.id === id) + (delta as number)); },
  move_rule_to: ({ id, index }) => { move(id as number, index as number); },
  create_quick_rule: ({ input }) => {
    const next = { ...(input as QuickRuleInput), id: ++ruleId, enabled: true, invalid: null };
    rules = [next, ...rules];
    return applied(next);
  },
  create_smart_group: ({ input }) => {
    const next = { ...(input as SmartGroupInput), id: 10 + smartGroups.length, poolSize: 6, inConfig: true, issue: null };
    smartGroups = [...smartGroups, next];
    groups = [...groups, group(next.name, 'select', inRegions('HK'), { takenOver: true, smartId: next.id })];
    return applied(next);
  },
  update_smart_group: ({ id, input }) => {
    smartGroups = smartGroups.map((s) => (s.id === id ? { ...s, ...(input as SmartGroupInput) } : s));
    return applied(smartGroups.find((s) => s.id === id));
  },
  delete_smart_group: ({ id }) => {
    smartGroups = smartGroups.filter((s) => s.id !== id);
    groups = groups.filter((g) => g.smartId !== id);
    applied(undefined);
  },
  set_node_front: ({ nodeId, nodeName, target }) => {
    const t = target as Target;
    chains = [...chains.filter((c) => c.nodeId !== nodeId), { ...chainOf(nodeId as number, nodeName as string, 'name' in t ? t.name : ''), target: t }];
    applied(undefined);
  },
  clear_node_front: ({ nodeId }) => { applied(void (chains = chains.filter((c) => c.nodeId !== nodeId))); },
  update_compiler_settings: ({ settings: next }) => applied((settings = next as CompilerSettings)),
  validate_score: ({ expr }) => { if (!String(expr).includes('latency')) throw new Error('未知变量'); },
  get_group_selections: () => (scene === 'empty' ? {} : { ...selections }),
  select_group_member: ({ groupName, member }) => void (selections[groupName === 'GLOBAL' ? '节点选择' : (groupName as string)] = member as string),
  get_delays: () => delays,
  test_delays: async ({ names }) => {
    for (const name of names as string[]) {
      await new Promise((done) => setTimeout(done, 60));
      void emit('delay-result', { name, delay: delays[name] ?? null });
    }
  },
  get_global_group: () => ({ now: selections['节点选择'] ?? null, all: ['DIRECT', ...groups.map((g) => g.name), ...allNames] }),
  get_smart_group_status: ({ groupName }) => ({ state: 'running', current: selections[groupName as string] ?? null, lastDecisionAt: now() - 40, error: null, nodes: evals(groupName as string) }),
  list_switch_events: ({ groupName, limit }) => [
    { id: 3, switchedAt: now() - 1900, fromNode: '香港 03', toNode: '香港 01 IEPL', reason: 'better', snapshot: { score: settings.engine.score, select: settings.engine.select, nodes: evals(groupName as string) } },
    { id: 2, switchedAt: now() - 15000, fromNode: '香港 06', toNode: '香港 03', reason: 'failover', snapshot: null },
    { id: 1, switchedAt: now() - 90000, fromNode: null, toNode: '香港 06', reason: 'initial', snapshot: null },
  ].slice(0, limit as number),
  start_connections_feed: () => { feeding = true; push(); },
  stop_connections_feed: () => void (feeding = false),
  close_connection: ({ id }) => void closed.add(id as string),
  close_all_connections: () => void (closed = new Set(connections().map((c) => c.id))),
  start_realtime: () => { realtime = true; push(); },
  stop_realtime: () => void (realtime = false),
  get_traffic_trend: ({ from, to, granularity }) => trend(from as number, to as number, granularity === 'minute' ? 60 : 3600),
  get_traffic_top: ({ dimension }) => {
    const items = (TOPS[dimension as string] ?? []).map(([key, down, up]) => ({ key, download: down * GB, upload: up * GB }));
    const total = { download: items.reduce((a, i) => a + i.download, 2.3 * GB), upload: items.reduce((a, i) => a + i.upload, 0.7 * GB) };
    return { items, total, unattributed: { download: 2.3 * GB, upload: 0.7 * GB } };
  },
  config_backup_dir: () => 'C:\\ProgramData\\FluxGate\\backups',
  export_config: () => undefined,
  import_config: () => ({ subscriptions: 3, overrideRules: 8, smartGroups: 1, nodeFronts: 4, refreshFailed: [{ name: '备用机场', reason: '连接超时' }], unresolved: [{ source: 'rule', owner: '规则 #7 RULE-SET streaming', node: '新加坡 09' }], warnings: [], backupPath: 'C:\\ProgramData\\FluxGate\\backups\\2026-12-22.json' }),
  take_pending_import: () => ({ text: null, error: null }),
  vpn_status: () => ({ running: vpnRunning, error: null }),
  vpn_prepare: () => ({ granted: true }),
  // 和真机一样：命令马上返回，服务过一会儿才真的变
  vpn_connect: () => {
    setTimeout(() => (vpnRunning = true), 1200);
    return null;
  },
  vpn_disconnect: () => {
    setTimeout(() => (vpnRunning = false), 500);
    return null;
  },
  notification_permission: () => ({ state: 'granted' }),
  app_list_permission: () => ({ state: scene === 'noapps' ? 'denied' : 'granted' }),
  battery_optimization: () => ({ ignoring: true }),
  screen_state: () => ({ screenOn: true }),
  per_app_get: () => ({ mode: 'off', allow: [], deny: [] }),
  list_apps: () => [
    ...Object.values(PACKAGES).filter(([, label]) => label !== '').map(([pkg, label]) => ({ package: pkg, label, system: false })),
    { package: 'com.example.app', label: '示例应用', system: false },
  ],
  // 画一个纯色块当图标，看尺寸和圆角
  app_icon: ({ package: pkg }) => {
    if (pkg !== 'com.anthropic.claude' && pkg !== 'com.spotify.music') return null;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 48;
    const cx = canvas.getContext('2d');
    if (cx === null) return null;
    cx.fillStyle = 'gray';
    cx.fillRect(0, 0, 48, 48);
    return canvas.toDataURL('image/png').split(',')[1] ?? null;
  },
  'plugin:autostart|is_enabled': () => true,
  'plugin:autostart|enable': () => undefined,
  'plugin:autostart|disable': () => undefined,
  'plugin:dialog|save': () => 'D:\\fluxgate-config.json',
  'plugin:dialog|open': () => 'D:\\fluxgate-config.json',
};

function move(id: number, index: number) {
  const moved = rules.find((r) => r.id === id);
  if (moved === undefined) return;
  rules = rules.filter((r) => r.id !== id);
  rules.splice(index, 0, moved);
  applied(undefined);
}

function push() {
  const list = connections();
  if (feeding) void emit('stats-connections', { connections: list });
  if (realtime) {
    const down = list.reduce((a, c) => a + c.downloadSpeed, 0);
    void emit('core-traffic', { down, up: down * 0.04 });
    void emit('core-memory', { inuse: 61.8 * 1024 * 1024 });
  }
}

export function installMockBackend() {
  mockWindows('main');
  mockIPC(
    (cmd, args) => {
      const handler = handlers[cmd];
      if (handler === undefined) throw new Error(`假后端没有实现 ${cmd}`);
      return handler(args as Args);
    },
    { shouldMockEvents: true },
  );
  window.setInterval(push, 1000);
  let i = 0;
  window.setInterval(() => {
    const row = LOGS[i++ % LOGS.length];
    if (logLevel !== null && row) {
      const entry: LogEntry = { level: row[0], message: row[1], time: Date.now() };
      void emit('core-log', entry);
    }
  }, 180);
}
