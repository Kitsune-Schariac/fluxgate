// 前端调用 Rust 命令的唯一入口：命令名和返回类型集中在这里，页面里不直接写 invoke('...')。
// 类型与 src-tauri/src/commands.rs、src-tauri/src/core/mod.rs 的结构体一一对应（Rust 侧 serde camelCase）
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';

export interface AppInfo {
  version: string;
  dataDir: string;
  dbPath: string;
  schemaVersion: number;
  /** 桌面只有 windows；android 时界面显示 Android 调试页 */
  platform: 'windows' | 'android';
}

export function getAppInfo(): Promise<AppInfo> {
  return invoke<AppInfo>('get_app_info');
}

export interface NetworkInterface {
  /** Windows 网卡友好名，对应 mihomo 的 interface-name */
  name: string;
  description: string;
  up: boolean;
  hasDefaultRoute: boolean;
}

export interface NetworkInterfacesView {
  interfaces: NetworkInterface[];
  /** 自动模式下当前探测出的最优在线出站网卡 */
  detected: string | null;
}

export function listNetworkInterfaces(): Promise<NetworkInterfacesView> {
  return invoke<NetworkInterfacesView>('list_network_interfaces');
}

export type CoreMode = 'rule' | 'global' | 'direct';

export interface CoreSettings {
  mode: CoreMode;
  tun: boolean;
  allowLan: boolean;
  mixedPort: number;
  systemProxy: boolean;
}

/** service：SYSTEM 服务（TUN 可用）；user：降级模式；unavailable：连不上任何一种 */
export type CoreBackend = 'service' | 'user' | 'unavailable';

export type CoreView =
  | { state: 'stopped' }
  | { state: 'running'; pid: number }
  | { state: 'restarting'; attempt: number; delayMs: number }
  | { state: 'faulted'; reason: string };

export interface CoreStatus {
  backend: CoreBackend;
  core: CoreView;
  settings: CoreSettings;
  tunAvailable: boolean;
  error: string | null;
}

/** 对应 Rust 的 SettingsPatch：只传要改的项 */
export type SettingsPatch = Partial<
  Pick<CoreSettings, 'mode' | 'tun' | 'allowLan' | 'mixedPort' | 'systemProxy'>
>;

export function getCoreStatus(): Promise<CoreStatus> {
  return invoke<CoreStatus>('get_core_status');
}

/** 对应 Rust 的 mesh::MeshSettings */
export interface MeshSettings {
  enabled: boolean;
  /** `tcp://主机:端口` */
  server: string;
  networkName: string;
  networkSecret: string;
  /** 带前缀长度，如 `100.100.77.3/24` */
  virtualIp: string;
  allowAccess: boolean;
}

/** offline：组网开着，但内核没在运行（Android 上是 VPN 没连） */
export type MeshStatus =
  | { state: 'disabled' | 'offline' | 'connecting' | 'connected' }
  | { state: 'failed'; reason: string };

export interface MeshView {
  settings: MeshSettings;
  status: MeshStatus;
}

export function getMesh(): Promise<MeshView> {
  return invoke<MeshView>('get_mesh');
}

export function saveMesh(settings: MeshSettings): Promise<MeshView> {
  return invoke<MeshView>('save_mesh', { settings });
}

export function onMeshStatus(handler: (status: MeshStatus) => void): Promise<UnlistenFn> {
  return listen<MeshStatus>('mesh-status', (event) => {
    handler(event.payload);
  });
}

export function updateCoreSettings(patch: SettingsPatch): Promise<CoreStatus> {
  return invoke<CoreStatus>('update_core_settings', { patch });
}

export function restartCore(): Promise<void> {
  return invoke('restart_core');
}

/** 状态变化时由 Rust 推送（轮询间隔 2 秒） */
export function onCoreStatus(handler: (status: CoreStatus) => void): Promise<UnlistenFn> {
  return listen<CoreStatus>('core-status', (event) => {
    handler(event.payload);
  });
}

export type LogLevel = 'debug' | 'info' | 'warning' | 'error';

export interface LogEntry {
  /** 内核给出的级别：debug / info / warning / error */
  level: string;
  message: string;
  /** Unix 毫秒 */
  time: number;
}

export function startCoreLogs(level: LogLevel): Promise<void> {
  return invoke('start_core_logs', { level });
}

export function stopCoreLogs(): Promise<void> {
  return invoke('stop_core_logs');
}

export function onCoreLog(handler: (entry: LogEntry) => void): Promise<UnlistenFn> {
  return listen<LogEntry>('core-log', (event) => {
    handler(event.payload);
  });
}

/** Rust 侧 AppError 序列化为字符串；其他来源（插件、浏览器环境）可能是 Error 或任意值。 */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

// ---- 订阅（src-tauri/src/subscription.rs、subscription/store.rs） ----

export type SubscriptionKind = 'remote' | 'local';

export interface Subscription {
  id: number;
  name: string;
  kind: SubscriptionKind;
  /** 本地订阅为 null */
  url: string | null;
  userAgent: string;
  viaProxy: boolean;
  /** 0 表示不自动更新 */
  intervalMin: number;
  enabled: boolean;
  /** Unix 秒：最近一次成功更新 */
  updatedAt: number | null;
  /** Unix 秒：最近一次尝试（成功或失败） */
  attemptedAt: number | null;
  /** 最近一次失败原因，成功后清空 */
  lastError: string | null;
  /** 以下四项来自 subscription-userinfo，单位字节 / Unix 秒；订阅没提供就是 null */
  upload: number | null;
  download: number | null;
  total: number | null;
  expireAt: number | null;
  skipped: number;
  filtered: number;
  nodeCount: number;
  /** 是否保存了完整 Clash/mihomo 配置 */
  hasConfig: boolean;
  updating: boolean;
}

export interface Node {
  id: number;
  name: string;
  type: string;
  /** ISO 3166-1 alpha-2，识别不出为 null */
  region: string | null;
  subscriptionId: number;
  subscriptionName: string;
}

export interface RemoteSubscriptionInput {
  name?: string;
  url: string;
  userAgent?: string;
  viaProxy: boolean;
  intervalMin?: number;
}

export interface LocalSubscriptionInput {
  name?: string;
  content: string;
}

/** 对应 Rust 的 SubscriptionPatch：只传要改的项 */
export type SubscriptionPatch = Partial<
  Pick<Subscription, 'name' | 'userAgent' | 'viaProxy' | 'intervalMin' | 'enabled'> & {
    url: string;
  }
>;

export function listSubscriptions(): Promise<Subscription[]> {
  return invoke<Subscription[]>('list_subscriptions');
}

export function listNodes(): Promise<Node[]> {
  return invoke<Node[]>('list_nodes');
}

/** 先拉取解析，成功才建档；失败时 reject 原因文本 */
export function addRemoteSubscription(input: RemoteSubscriptionInput): Promise<Subscription> {
  return invoke<Subscription>('add_remote_subscription', { input });
}

export function addLocalSubscription(input: LocalSubscriptionInput): Promise<Subscription> {
  return invoke<Subscription>('add_local_subscription', { input });
}

export function editSubscription(id: number, patch: SubscriptionPatch): Promise<Subscription> {
  return invoke<Subscription>('edit_subscription', { id, patch });
}

export function replaceLocalContent(id: number, content: string): Promise<Subscription> {
  return invoke<Subscription>('replace_local_content', { id, content });
}

export function refreshSubscription(id: number): Promise<Subscription> {
  return invoke<Subscription>('refresh_subscription', { id });
}

export function deleteSubscription(id: number): Promise<void> {
  return invoke('delete_subscription', { id });
}

/** 订阅或节点有任何变化时由 Rust 推送（无载荷），收到后重新读取列表 */
export function onSubscriptionsChanged(handler: () => void): Promise<UnlistenFn> {
  return listen('subscriptions-changed', () => {
    handler();
  });
}

// ---- 分流（src-tauri/src/compiler.rs、compiler/model.rs、compiler/compile.rs） ----

/** 覆盖规则的目标。节点同时带 id 和保存时的名称快照：id 扛得住重名后缀变化，节点重建后按名称再找一次 */
export type Target =
  | { kind: 'direct' }
  | { kind: 'reject' }
  | { kind: 'group'; name: string }
  | { kind: 'node'; id: number; name: string }
  /** 智能组按 id 引用，改名后规则自动跟随；name 是快照，智能组被删后还能显示原来指向谁 */
  | { kind: 'smart'; id: number; name: string };

export type RuleType =
  | 'DOMAIN'
  | 'DOMAIN-SUFFIX'
  | 'DOMAIN-KEYWORD'
  | 'DOMAIN-REGEX'
  | 'GEOSITE'
  | 'GEOIP'
  | 'IP-CIDR'
  | 'IP-CIDR6'
  | 'SRC-IP-CIDR'
  | 'DST-PORT'
  | 'SRC-PORT'
  | 'PROCESS-NAME'
  | 'PROCESS-PATH'
  | 'NETWORK'
  | 'RULE-SET';

export interface RuleInput {
  ruleType: RuleType;
  /** RULE-SET 存底里 rule-providers 的名称 */
  payload: string;
  target: Target;
  noResolve: boolean;
  enabled: boolean;
}

export interface Rule extends RuleInput {
  id: number;
}

/** 编译期解析失败的覆盖规则：目标暂时不存在，规则留着等它恢复 */
export interface OverrideRule extends Rule {
  invalid: string | null;
}

export type DnsMode = 'fake-ip' | 'redir-host';

/** 智能切换引擎的全局参数，打分和防抖全局一份，不做每组可调 */
export interface Select {
  cooldownSec: number;
  minImprovePct: number;
  failSwitchAfter: number;
  /** 因故障切换时断开经旧节点的连接 */
  disconnectOnFailover: boolean;
}

export interface EngineSettings {
  /** 关闭后底里的 url-test / fallback 组保持原样，由 mihomo 自己选节点 */
  takeover: boolean;
  score: string;
  intervalSec: number;
  timeoutMs: number;
  select: Select;
}

export interface CompilerSettings {
  /** 作为底的主订阅；为空、不存在或已停用时回退到 id 最小的启用订阅 */
  mainSubscriptionId: number | null;
  ipv6: boolean;
  dnsMode: DnsMode;
  overrideYaml: string;
  /** 接管组自己没有测速地址时使用 */
  probeUrl: string;
  /** 识别连接所属进程：开 = find-process-mode always，关 = strict */
  findProcess: boolean;
  /** TUN 模式下显式指定的出站网卡名；null 表示自动选择在线且带默认路由的网卡 */
  outboundInterface: string | null;
  engine: EngineSettings;
}

/** airport：主订阅带完整配置；template：用默认模板生成；none：没有任何启用订阅 */
export type RoutingSourceKind = 'airport' | 'template' | 'none';

export interface RoutingSource {
  kind: RoutingSourceKind;
  subscriptionId: number | null;
  subscriptionName: string | null;
  /** 底自带 DNS：编译时整段沿用，DNS 模式设置不生效 */
  providesDns: boolean;
}

export type MemberKind = 'node' | 'group' | 'builtin';

export interface GroupMember {
  name: string;
  kind: MemberKind;
}

export interface GroupView {
  name: string;
  /** 底的原始类型（接管改写成 select 之前） */
  type: string;
  members: GroupMember[];
  /** 用了 use / include-all*，成员由内核展开 */
  dynamic: boolean;
  takenOver: boolean;
  /** 用户自建的智能组的 id；底里的组为 null */
  smartId: number | null;
}

/** 智能组的节点池：某个地区的全部节点（每次编译重算），或手选的节点 */
export type Pool =
  | { kind: 'region'; code: string }
  | { kind: 'nodes'; nodes: { id: number; name: string }[] };

/** 对应 Rust 的 SmartGroupInput（compiler/model.rs） */
export interface SmartGroupInput {
  name: string;
  pool: Pool;
  /** null = 用全局测速地址 */
  probeUrl: string | null;
  /** 只在当前节点故障或不可用时切换 */
  failoverOnly: boolean;
}

export interface SmartGroup extends SmartGroupInput {
  id: number;
}

/** 智能组的定义加上本次编译的解析结果（compiler/compile.rs 的 SmartGroupView） */
export interface SmartGroupView extends SmartGroup {
  poolSize: number;
  /** 与底里的组或节点重名时不进配置 */
  inConfig: boolean;
  /** 没生效或池为空的原因 */
  issue: string | null;
}

/** 一条链式代理（compiler/chain.rs 的 ChainView）。落地已不在订阅里时只有名称快照 */
export interface ChainView {
  nodeId: number;
  nodeName: string;
  /** 落地节点已不在订阅里：这行不下发任何东西，只列出来 */
  nodeMissing: boolean;
  /** 用户设置的前置；只有订阅自带前置时为 null */
  target: Target | null;
  /** 订阅自带的原始值（被用户覆盖时也给出来） */
  subscriptionFront: string | null;
  /** 实际下发的 dialer-proxy 目标；被拦截时为 null */
  front: string | null;
  /** 被拦截的原因 */
  blocked: string | null;
  /** 因为这条链被剔除成员的组 */
  excludedFrom: string[];
  /** 前置组里有 DIRECT：在组里选中它时落地会直连 */
  directInFront: boolean;
}

export interface ProviderView {
  name: string;
  type: string;
  behavior: string;
  format: string | null;
  url: string | null;
  intervalSec: number | null;
}

/** 代理组页、规则页一次读全的视图；底规则是原文，只读 */
export interface Routing {
  source: RoutingSource;
  /** 底的组在前，智能组追加在后 */
  groups: GroupView[];
  smartGroups: SmartGroupView[];
  providers: ProviderView[];
  baseRules: string[];
  overrideRules: OverrideRule[];
  /** 链式代理：用户设置的、订阅自带的、落地已不在订阅里的，都在这里 */
  chains: ChainView[];
  settings: CompilerSettings;
}

/** provider 不再有本地表，问题只可能落在组、规则、设置、覆写或链式代理上 */
export type IssueKind = 'group' | 'rule' | 'settings' | 'override' | 'chain';

export interface Issue {
  location: { kind: IssueKind; id: number | null };
  message: string;
}

/** ok：已下发（或内核未连接时编译通过）；invalid：模型有问题未下发；rejected：服务或内核拒绝 */
export type CompileState = 'ok' | 'invalid' | 'rejected';

export interface CompileStatus {
  state: CompileState;
  issues: Issue[];
  warnings: Issue[];
  /** Unix 秒：最近一次成功下发 */
  appliedAt: number | null;
  pending: boolean;
}

export function getRouting(): Promise<Routing> {
  return invoke<Routing>('get_routing');
}

export function getCompileStatus(): Promise<CompileStatus> {
  return invoke<CompileStatus>('get_compile_status');
}

/** 每次编译 / 下发状态变化时由 Rust 推送 */
export function onCompileStatus(handler: (status: CompileStatus) => void): Promise<UnlistenFn> {
  return listen<CompileStatus>('compile-status', (event) => {
    handler(event.payload);
  });
}

export function createRule(input: RuleInput): Promise<Rule> {
  return invoke<Rule>('create_rule', { input });
}

export function updateRule(id: number, input: RuleInput): Promise<Rule> {
  return invoke<Rule>('update_rule', { id, input });
}

export function deleteRule(id: number): Promise<void> {
  return invoke('delete_rule', { id });
}

/** delta：-1 上移，1 下移 */
export function moveRule(id: number, delta: -1 | 1): Promise<void> {
  return invoke('move_rule', { id, delta });
}

/** 一次移到 index（0 起，超出范围夹到两端），拖拽排序用：一次编译 */
export function moveRuleTo(id: number, index: number): Promise<void> {
  return invoke('move_rule_to', { id, index });
}

/** 对应 Rust 的 QuickRuleInput（compiler.rs）：目标直接指定组或节点，规则插到最前面 */
export interface QuickRuleInput {
  ruleType: RuleType;
  payload: string;
  noResolve: boolean;
  target: Target;
}

export function createQuickRule(input: QuickRuleInput): Promise<Rule> {
  return invoke<Rule>('create_quick_rule', { input });
}

export function createSmartGroup(input: SmartGroupInput): Promise<SmartGroup> {
  return invoke<SmartGroup>('create_smart_group', { input });
}

export function updateSmartGroup(id: number, input: SmartGroupInput): Promise<SmartGroup> {
  return invoke<SmartGroup>('update_smart_group', { id, input });
}

/** 指向它的覆盖规则不会被删，之后显示「目标不存在」 */
export function deleteSmartGroup(id: number): Promise<void> {
  return invoke('delete_smart_group', { id });
}

/** 给落地节点设前置。nodeName 是保存时的名称快照，节点换了 id 也能找回（compiler.rs 的 resolve_front） */
export function setNodeFront(nodeId: number, nodeName: string, target: Target): Promise<void> {
  return invoke('set_node_front', { nodeId, nodeName, target });
}

/** 清掉用户设置；节点有订阅自带的前置时会恢复成它 */
export function clearNodeFront(nodeId: number): Promise<void> {
  return invoke('clear_node_front', { nodeId });
}

export function updateCompilerSettings(settings: CompilerSettings): Promise<CompilerSettings> {
  return invoke<CompilerSettings>('update_compiler_settings', { settings });
}

/** 打分表达式校验，不合法时 reject 原因文本 */
export function validateScore(expr: string): Promise<void> {
  return invoke('validate_score', { expr });
}

/** 组名 → 当前选中的成员名。内核未运行时为空对象 */
export function getGroupSelections(): Promise<Record<string, string>> {
  return invoke<Record<string, string>>('get_group_selections');
}

/** 只有底里、没被引擎接管的 select 组（以及内核内置的 GLOBAL）可以手动切换；内核未运行时 reject 原因文本 */
export function selectGroupMember(groupName: string, member: string): Promise<void> {
  return invoke('select_group_member', { groupName, member });
}

// ---- 测速与 GLOBAL（src-tauri/src/compiler.rs 的 delays / test_delays / global_group） ----

/** 节点名 → 最近一次测速：毫秒，null 表示失败；没测过的不在表里。内核未运行时为空表 */
export function getDelays(): Promise<Record<string, number | null>> {
  return invoke<Record<string, number | null>>('get_delays');
}

/** 测一批节点，结果逐个通过 onDelayResult 推送，全部测完才 resolve；内核未运行时 reject 原因文本 */
export function testDelays(names: string[]): Promise<void> {
  return invoke('test_delays', { names });
}

export interface DelayResult {
  name: string;
  delay: number | null;
}

export function onDelayResult(handler: (result: DelayResult) => void): Promise<UnlistenFn> {
  return listen<DelayResult>('delay-result', (event) => {
    handler(event.payload);
  });
}

/** 内核内置的 GLOBAL 组：全局模式下所有流量走它 */
export interface GlobalGroup {
  now: string | null;
  all: string[];
}

/** 内核未运行时为 null */
export function getGlobalGroup(): Promise<GlobalGroup | null> {
  return invoke<GlobalGroup | null>('get_global_group');
}

// ---- 切换引擎（src-tauri/src/engine.rs、engine/decide.rs、engine/metrics.rs、engine/store.rs） ----

/** running：正常；coldStart：等首轮探测；allDown：没有可用节点（不切换）；scoreError：表达式出错；
 *  coreStopped：内核未运行；inactive：配置还没成功下发，引擎里没有这个组 */
export type GroupState =
  | 'running'
  | 'coldStart'
  | 'allDown'
  | 'scoreError'
  | 'coreStopped'
  | 'inactive';

export type NodeStatus = 'ok' | 'down' | 'noData' | 'scoreError';

export interface NodeMetrics {
  latencyLast: number;
  latencyP50: number;
  latencyAvg: number;
  jitter: number;
  failRate10m: number;
  failRate1h: number;
  samples1h: number;
  consecutiveFails: number;
}

export interface NodeEval {
  nodeId: number;
  name: string;
  status: NodeStatus;
  /** 越小越好；无数据或计算出错时为 null */
  score: number | null;
  metrics: NodeMetrics;
}

export interface SmartGroupStatus {
  state: GroupState;
  current: string | null;
  /** Unix 秒 */
  lastDecisionAt: number | null;
  /** 表达式编译失败的原因 */
  error: string | null;
  /** 池内顺序 */
  nodes: NodeEval[];
}

export type SwitchReason = 'initial' | 'failover' | 'unavailable' | 'better';

export interface SwitchSnapshot {
  score: string;
  select: Select;
  nodes: NodeEval[];
}

export interface SwitchEvent {
  id: number;
  /** Unix 秒 */
  switchedAt: number;
  fromNode: string | null;
  toNode: string;
  reason: SwitchReason;
  /** 库里的快照损坏时为 null */
  snapshot: SwitchSnapshot | null;
}

export function getSmartGroupStatus(groupName: string): Promise<SmartGroupStatus> {
  return invoke<SmartGroupStatus>('get_smart_group_status', { groupName });
}

export function listSwitchEvents(groupName: string, limit: number): Promise<SwitchEvent[]> {
  return invoke<SwitchEvent[]>('list_switch_events', { groupName, limit });
}

/** 某个接管组决策完一次（或内核起停导致状态变化）时推送 */
export function onEngineGroupUpdated(handler: (groupName: string) => void): Promise<UnlistenFn> {
  return listen<{ groupName: string }>('engine-group-updated', (event) => {
    handler(event.payload.groupName);
  });
}

// ---- 流量统计与连接（src-tauri/src/stats.rs、stats/store.rs） ----

export interface ConnectionView {
  id: string;
  /** 拿不到时为空串 */
  host: string;
  /** 关闭进程识别或查不到时为空串 */
  process: string;
  /** `Match` 或 `RuleSet,geosite-cn` 这样的「规则名,内容」 */
  rule: string;
  /** 出站链，从最终节点到最外层的组 */
  chains: string[];
  network: string;
  /** 累计字节 */
  upload: number;
  download: number;
  /** 字节每秒（与约 1 秒前的快照相差） */
  uploadSpeed: number;
  downloadSpeed: number;
  /** RFC 3339 */
  start: string;
}

export function startConnectionsFeed(): Promise<void> {
  return invoke('start_connections_feed');
}

export function stopConnectionsFeed(): Promise<void> {
  return invoke('stop_connections_feed');
}

/** 连接页打开期间每秒推送一次全量连接列表 */
export function onConnections(handler: (connections: ConnectionView[]) => void): Promise<UnlistenFn> {
  return listen<{ connections: ConnectionView[] }>('stats-connections', (event) => {
    handler(event.payload.connections);
  });
}

export function closeConnection(id: string): Promise<void> {
  return invoke('close_connection', { id });
}

export function closeAllConnections(): Promise<void> {
  return invoke('close_all_connections');
}

export interface TrafficRate {
  /** 字节每秒 */
  up: number;
  down: number;
}

export function startRealtime(): Promise<void> {
  return invoke('start_realtime');
}

export function stopRealtime(): Promise<void> {
  return invoke('stop_realtime');
}

export function onTraffic(handler: (rate: TrafficRate) => void): Promise<UnlistenFn> {
  return listen<TrafficRate>('core-traffic', (event) => {
    handler(event.payload);
  });
}

/** 内核内存占用，字节 */
export function onMemory(handler: (inuse: number) => void): Promise<UnlistenFn> {
  return listen<{ inuse: number }>('core-memory', (event) => {
    handler(event.payload.inuse);
  });
}

export type Granularity = 'minute' | 'hour';
export type Dimension = 'host' | 'process' | 'node' | 'rule';

export interface TrafficPoint {
  /** 分钟或小时起点的 Unix 秒 */
  at: number;
  upload: number;
  download: number;
}

export interface Volume {
  upload: number;
  download: number;
}

export interface TopItem extends Volume {
  /** 维度取值；空串表示拿不到 */
  key: string;
}

export interface TrafficTop {
  items: TopItem[];
  /** 范围内总量（来自内核全局计数） */
  total: Volume;
  /** 总量减去各维度明细之和：快照没看到的短连接 */
  unattributed: Volume;
}

/** `[from, to)` 内的总量序列（Unix 秒），没有流量的时间点不返回 */
export function getTrafficTrend(
  from: number,
  to: number,
  granularity: Granularity,
): Promise<TrafficPoint[]> {
  return invoke<TrafficPoint[]>('get_traffic_trend', { from, to, granularity });
}

export function getTrafficTop(
  from: number,
  to: number,
  dimension: Dimension,
  limit: number,
): Promise<TrafficTop> {
  return invoke<TrafficTop>('get_traffic_top', { from, to, dimension, limit });
}

// ---- 配置迁移（src-tauri/src/commands.rs、fluxgate-core/src/transfer.rs） ----

/** rule：覆盖规则的目标节点；smartGroup：智能组手选池；front：链式代理的落地或前置目标 */
export type UnresolvedSource = 'rule' | 'smartGroup' | 'front';

export interface UnresolvedRef {
  source: UnresolvedSource;
  /** 界面上的出处，例如「规则 #3 DOMAIN-SUFFIX example.com」 */
  owner: string;
  /** 接不回的节点名 */
  node: string;
}

export interface RefreshFailure {
  name: string;
  reason: string;
}

/** 导入结果（transfer.rs 的 ImportReport） */
export interface ImportReport {
  subscriptions: number;
  overrideRules: number;
  smartGroups: number;
  nodeFronts: number;
  /** 刷新失败的订阅：名称 + 原因 */
  refreshFailed: RefreshFailure[];
  /** 仍接不回的节点引用，订阅刷新成功后会自动接回 */
  unresolved: UnresolvedRef[];
  warnings: string[];
  /** 导入前自动备份写到了哪 */
  backupPath: string;
}

function compactDate(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${String(now.getFullYear())}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

/** 导出前先弹保存对话框；用户取消返回 null */
export function pickExportPath(): Promise<string | null> {
  return save({
    title: '导出 FluxGate 配置',
    defaultPath: `fluxgate-config-${compactDate()}.json`,
    filters: [{ name: 'FluxGate 配置文件', extensions: ['json'] }],
  });
}

/** 导入前先弹打开对话框；用户取消返回 null */
export function pickImportPath(): Promise<string | null> {
  return open({
    title: '导入 FluxGate 配置',
    multiple: false,
    directory: false,
    filters: [{ name: 'FluxGate 配置文件', extensions: ['json'] }],
  });
}

/** 导出到用户选定的路径；文件里有订阅 token，界面负责先提醒再调 */
export function exportConfig(path: string): Promise<void> {
  return invoke('export_config', { path });
}

/** 整体替换当前配置，返回导入了什么、哪些引用暂时接不回。失败时当前配置保持不变 */
export function importConfig(path: string): Promise<ImportReport> {
  return invoke<ImportReport>('import_config', { path });
}

/** 导入确认框里告诉用户自动备份放在哪 */
export function configBackupDir(): Promise<string> {
  return invoke<string>('config_backup_dir');
}

// ---- Android VPN（src-tauri/src/android/commands.rs） ----

/** 需要授权时弹系统 VPN 授权框，返回用户是否同意 */
export interface VpnPrepareResult {
  granted: boolean;
}

/** VPN 服务是否在运行；error 是最近一次失败原因（授权失效、接口建立失败等） */
export interface VpnState {
  running: boolean;
  error: string | null;
}

export function vpnPrepare(): Promise<VpnPrepareResult> {
  return invoke<VpnPrepareResult>('vpn_prepare');
}

export function vpnConnect(): Promise<void> {
  return invoke('vpn_connect');
}

export function vpnDisconnect(): Promise<void> {
  return invoke('vpn_disconnect');
}

export function vpnStatus(): Promise<VpnState> {
  return invoke<VpnState>('vpn_status');
}

/** 服务侧的失败（授权被撤销、establish 返回 null、被其他 VPN 抢占） */
export function onVpnError(handler: (message: string) => void): Promise<UnlistenFn> {
  return listen<string>('vpn-error', (event) => {
    handler(event.payload);
  });
}

/** Android 调试页的粘贴导入：直接交给 fg-config-transfer，不经过文件选择器 */
export function importConfigText(text: string): Promise<ImportReport> {
  return invoke<ImportReport>('import_config_text', { text });
}

// ---- Android 分应用代理 / 应用列表 / 通知 / 电池 / 熄屏（R3） ----

/** off：全部应用走 VPN（只排除自己）；allow：只有白名单走；deny：黑名单不走 */
export type PerAppMode = 'off' | 'allow' | 'deny';

/** 对应 fluxgate_core::per_app::PerAppConfig（settings 表的 android.per_app） */
export interface PerAppConfig {
  mode: PerAppMode;
  /** 白名单模式的包名 */
  allow: string[];
  /** 黑名单模式的包名 */
  deny: string[];
}

export function perAppGet(): Promise<PerAppConfig> {
  return invoke<PerAppConfig>('per_app_get');
}

/** 保存会规整名单（去空、去重、剔除自身）；白名单为空时拒绝保存。VPN 在跑会短暂断网 */
export function perAppSet(config: PerAppConfig): Promise<PerAppConfig> {
  return invoke<PerAppConfig>('per_app_set', { config });
}

/** 装了并且申请了 INTERNET 权限的应用；system 是系统应用。需要「读取应用列表」权限，未授权时直接报错 */
export interface AndroidApp {
  package: string;
  label: string;
  system: boolean;
}

export function listApps(): Promise<AndroidApp[]> {
  return invoke<AndroidApp[]>('list_apps');
}

/** 48dp 图标的 PNG（base64）；取不到时是 null。要按可见区域懒加载并缓存 */
export function appIcon(pkg: string): Promise<string | null> {
  return invoke<string | null>('app_icon', { package: pkg });
}

/** Android 运行时权限的三种状态：系统没定义这个权限时是 not_required */
export type PermissionGrant = 'granted' | 'denied' | 'not_required';

/** Android 13 以下没有通知权限，返回 not_required */
export type NotificationPermission = PermissionGrant;

/** ColorOS / MIUI 把「读取应用列表」单独管着；系统没定义这个权限时是 not_required */
export type AppListPermission = PermissionGrant;

export interface PermissionState {
  state: PermissionGrant;
}

export function notificationPermission(): Promise<PermissionState> {
  return invoke<PermissionState>('notification_permission');
}

/** 弹系统权限框，返回用户选完之后的真实状态 */
export function requestNotificationPermission(): Promise<PermissionState> {
  return invoke<PermissionState>('request_notification_permission');
}

/**
 * ColorOS / MIUI 的「读取应用列表」权限：不授予时 listApps 只会返回 FluxGate 自己，
 * 原生 Android 没定义它，返回 not_required。
 */
export function appListPermission(): Promise<PermissionState> {
  return invoke<PermissionState>('app_list_permission');
}

/** 弹系统的读取应用列表授权框，返回用户选完之后的真实状态 */
export function requestAppListPermission(): Promise<PermissionState> {
  return invoke<PermissionState>('request_app_list_permission');
}

export interface BatteryState {
  /** 已经在电池优化白名单里 */
  ignoring: boolean;
}

export function batteryOptimization(): Promise<BatteryState> {
  return invoke<BatteryState>('battery_optimization');
}

/** 打开系统的「忽略电池优化」授权页 */
export function requestIgnoreBatteryOptimization(): Promise<void> {
  return invoke('request_ignore_battery_optimization');
}

/** 状态栏图标的深浅跟随应用主题（Android 默认只跟随系统） */
export function setSystemBars(dark: boolean): Promise<void> {
  return invoke('set_system_bars', { dark });
}

export interface ScreenState {
  /** false = 熄屏调度：只探各智能组的当前节点，间隔放大 */
  screenOn: boolean;
}

export function screenState(): Promise<ScreenState> {
  return invoke<ScreenState>('screen_state');
}

// ---- Android 导出导入（fg-mobile-ui U2，design §7） ----
// 桌面走 plugin-dialog 的文件路径；Android 的系统文档选择器只给 Uri，没有路径，
// 所以文本由 Rust 生成 / 校验，Kotlin 只负责选文件、读写 Uri。

/** 导出文件名：和桌面的默认名一致，日期用本地时间 */
export function exportFileName(): string {
  return `fluxgate-config-${compactDate()}.json`;
}

/**
 * Android 导出：Rust 先生成配置文本，再交给系统「创建文档」选择器写入。
 * 返回实际保存的文件名；用户取消返回 null。
 */
export function saveExportText(fileName: string): Promise<string | null> {
  return invoke<string | null>('save_export_text', { fileName });
}

/**
 * Android 导入：系统「打开文档」选择器 + 读取文本（Kotlin 侧上限 16 MiB）。
 * 用户取消返回 null；随后交给 `importConfigText` 走与桌面相同的确认和导入流程。
 */
export function pickImportText(): Promise<string | null> {
  return invoke<string | null>('pick_import_text');
}

/** 「用 FluxGate 打开」收到的待导入：text 有值时进导入确认，error 有值时直接提示 */
export interface PendingImport {
  text: string | null;
  error: string | null;
}

/**
 * 取走 Kotlin 存下的待导入文本（启动 / 回到前台时调用，design §7）。
 * 一次只取一份：取完即清，避免每次回到前台都重复弹确认。
 */
export function takePendingImport(): Promise<PendingImport> {
  return invoke<PendingImport>('take_pending_import');
}

// ---- 应用更新（crates/fluxgate-core/src/update.rs） ----

export interface Release {
  version: string;
  publishedAt: string;
  /** 纯文本，按行显示 */
  notes: string;
  asset: { url: string; size: number; sha256: string };
}

export type UpdateState =
  /** 本次启动后还没查过 */
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'upToDate' }
  | { phase: 'available'; release: Release }
  | { phase: 'downloading'; release: Release; received: number }
  /** 安装包已校验，等用户安装 */
  | { phase: 'ready'; release: Release }
  | { phase: 'installing'; release: Release }
  /** release 为 null 是检查失败，否则是下载失败 */
  | { phase: 'failed'; message: string; release: Release | null };

export interface UpdateStatus {
  currentVersion: string;
  autoCheck: boolean;
  lastCheckedAt: number | null;
  state: UpdateState;
}

export function getUpdateStatus(): Promise<UpdateStatus> {
  return invoke<UpdateStatus>('get_update_status');
}

export function onUpdateStatus(handler: (status: UpdateStatus) => void): Promise<UnlistenFn> {
  return listen<UpdateStatus>('update-status', (event) => {
    handler(event.payload);
  });
}

export function checkUpdate(): Promise<UpdateStatus> {
  return invoke<UpdateStatus>('check_update');
}

export function setUpdateAutoCheck(enabled: boolean): Promise<UpdateStatus> {
  return invoke<UpdateStatus>('set_update_auto_check', { enabled });
}

/** 下载完成、失败或取消后才返回，结果看返回的状态 */
export function downloadUpdate(): Promise<UpdateStatus> {
  return invoke<UpdateStatus>('download_update');
}

export function cancelUpdateDownload(): Promise<void> {
  return invoke('cancel_update_download');
}

/** 桌面启动安装程序后应用会退出；手机打开系统安装器。用户取消时正常返回 */
export function installUpdate(): Promise<void> {
  return invoke('install_update');
}

export function openReleasePage(): Promise<void> {
  return invoke('open_release_page');
}
