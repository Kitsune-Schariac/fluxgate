// 前端调用 Rust 命令的唯一入口：命令名和返回类型集中在这里，页面里不直接写 invoke('...')。
// 类型与 src-tauri/src/commands.rs、src-tauri/src/core/mod.rs 的结构体一一对应（Rust 侧 serde camelCase）
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface AppInfo {
  version: string;
  dataDir: string;
  dbPath: string;
  schemaVersion: number;
}

export function getAppInfo(): Promise<AppInfo> {
  return invoke<AppInfo>('get_app_info');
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

// ---- 编排（src-tauri/src/compiler.rs、compiler/model.rs、compiler/compile.rs） ----

/** 规则目标 / 规则集下载出站 / 兜底目标：`DIRECT`、`REJECT` 或 `group:<组 id>` */
export type Target = 'DIRECT' | 'REJECT' | `group:${number}`;

/** 手动组成员：`node:<节点 id>`、`group:<组 id>`、`DIRECT`、`REJECT` */
export type Member = 'DIRECT' | 'REJECT' | `node:${number}` | `group:${number}`;

export interface Pool {
  /** 订阅 id；空数组 = 全部启用的订阅 */
  subscriptions: number[];
  /** ISO 地区代码；空数组 = 不限 */
  regions: string[];
  /** Rust regex 语法，不区分大小写；空串 = 不限 */
  nameInclude: string;
  nameExclude: string;
  /** 节点 type；空数组 = 不限 */
  types: string[];
}

export interface Probe {
  /** null = 用全局测速地址 */
  url: string | null;
  intervalSec: number;
  timeoutMs: number;
}

export interface Select {
  cooldownSec: number;
  minImprovePct: number;
  failSwitchAfter: number;
  /** 因故障切换时断开经旧节点的连接 */
  disconnectOnFailover: boolean;
}

export interface SmartDef {
  kind: 'smart';
  pool: Pool;
  probe: Probe;
  score: string;
  select: Select;
}

export interface ManualDef {
  kind: 'manual';
  members: Member[];
  /** 自动包含的节点池，排在固定成员之后。null = 不自动包含；条件全空 = 全部节点 */
  pool: Pool | null;
}

export type GroupDef = SmartDef | ManualDef;

export interface Group {
  id: number;
  name: string;
  definition: GroupDef;
}

export interface GroupInput {
  name: string;
  definition: GroupDef;
}

export type ProviderBehavior = 'domain' | 'ipcidr' | 'classical';
export type ProviderFormat = 'yaml' | 'text' | 'mrs';

export interface ProviderInput {
  name: string;
  url: string;
  behavior: ProviderBehavior;
  format: ProviderFormat;
  /** 0 = 不自动更新 */
  intervalSec: number;
  /** null = DIRECT */
  via: Target | null;
}

export interface Provider extends ProviderInput {
  id: number;
}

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
  /** RULE-SET 存规则集 id 的文本 */
  payload: string;
  target: Target;
  noResolve: boolean;
  enabled: boolean;
}

export interface Rule extends RuleInput {
  id: number;
}

export type DnsMode = 'fake-ip' | 'redir-host';

export type RoutingMode = 'managed' | 'custom';

export interface CompilerSettings {
  routingMode: RoutingMode;
  managedSubscriptionId: number | null;
  finalTarget: Target;
  ipv6: boolean;
  dnsMode: DnsMode;
  overrideYaml: string;
  /** 全局测速地址，智能组的 probe.url 为 null 时使用 */
  probeUrl: string;
  /** 识别连接所属进程：开 = find-process-mode always，关 = strict */
  findProcess: boolean;
}

export interface Orchestration {
  groups: Group[];
  providers: Provider[];
  rules: Rule[];
  settings: CompilerSettings;
}

export type IssueKind = 'group' | 'rule' | 'provider' | 'settings' | 'override';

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

export function getOrchestration(): Promise<Orchestration> {
  return invoke<Orchestration>('get_orchestration');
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

export function createGroup(input: GroupInput): Promise<Group> {
  return invoke<Group>('create_group', { input });
}

export function updateGroup(id: number, input: GroupInput): Promise<Group> {
  return invoke<Group>('update_group', { id, input });
}

export function deleteGroup(id: number): Promise<void> {
  return invoke('delete_group', { id });
}

/** delta：-1 上移，1 下移 */
export function moveGroup(id: number, delta: -1 | 1): Promise<void> {
  return invoke('move_group', { id, delta });
}

export function createRuleProvider(input: ProviderInput): Promise<Provider> {
  return invoke<Provider>('create_rule_provider', { input });
}

export function updateRuleProvider(id: number, input: ProviderInput): Promise<Provider> {
  return invoke<Provider>('update_rule_provider', { id, input });
}

export function deleteRuleProvider(id: number): Promise<void> {
  return invoke('delete_rule_provider', { id });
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

export function moveRule(id: number, delta: -1 | 1): Promise<void> {
  return invoke('move_rule', { id, delta });
}

/** 对应 Rust 的 QuickRuleInput（compiler/preset.rs） */
export interface QuickRuleInput {
  ruleType: RuleType;
  payload: string;
  noResolve: boolean;
  /** 除了普通目标，还可以是 `region:<地区代码>`：后端复用或新建这个地区的智能组 */
  target: Target | `region:${string}`;
}

/** 快速规则：插到规则列表最前面 */
export function createQuickRule(input: QuickRuleInput): Promise<Rule> {
  return invoke<Rule>('create_quick_rule', { input });
}

export interface TemplateSummary {
  groups: number;
  rules: number;
}

/** 生成默认的组和规则。只在编排为空（没有组也没有规则）时可用，否则 reject 原因文本 */
export function applyDefaultTemplate(): Promise<TemplateSummary> {
  return invoke<TemplateSummary>('apply_default_template');
}

/** 第一次添加订阅、后端自动生成了默认模板时推送 */
export function onDefaultTemplateApplied(
  handler: (summary: TemplateSummary) => void,
): Promise<UnlistenFn> {
  return listen<TemplateSummary>('default-template-applied', (event) => {
    handler(event.payload);
  });
}

export function setRoutingMode(
  mode: RoutingMode,
  managedSubscriptionId: number | null,
): Promise<CompilerSettings> {
  return invoke<CompilerSettings>('set_routing_mode', {
    input: { mode, managedSubscriptionId },
  });
}

export function updateCompilerSettings(settings: CompilerSettings): Promise<CompilerSettings> {
  return invoke<CompilerSettings>('update_compiler_settings', { settings });
}

/** 节点池实时预览：返回命中的节点 id */
export function previewPool(pool: Pool): Promise<number[]> {
  return invoke<number[]>('preview_pool', { pool });
}

/** 打分表达式校验，不合法时 reject 原因文本 */
export function validateScore(expr: string): Promise<void> {
  return invoke('validate_score', { expr });
}

/** 组名 → 当前选中的成员名。内核未运行时为空对象 */
export function getGroupSelections(): Promise<Record<string, string>> {
  return invoke<Record<string, string>>('get_group_selections');
}

export function selectGroupMember(groupId: number, member: string): Promise<void> {
  return invoke('select_group_member', { groupId, member });
}

// ---- 切换引擎（src-tauri/src/engine.rs、engine/decide.rs、engine/metrics.rs、engine/store.rs） ----

/** running：正常；coldStart：等首轮探测；allDown：没有可用节点（不切换）；scoreError：表达式出错；
 *  coreStopped：内核未运行；inactive：编排还没成功下发，引擎里没有这个组 */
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

export function getSmartGroupStatus(groupId: number): Promise<SmartGroupStatus> {
  return invoke<SmartGroupStatus>('get_smart_group_status', { groupId });
}

export function listSwitchEvents(groupId: number, limit: number): Promise<SwitchEvent[]> {
  return invoke<SwitchEvent[]>('list_switch_events', { groupId, limit });
}

/** 某个智能组决策完一次（或内核起停导致状态变化）时推送 */
export function onEngineGroupUpdated(handler: (groupId: number) => void): Promise<UnlistenFn> {
  return listen<{ groupId: number }>('engine-group-updated', (event) => {
    handler(event.payload.groupId);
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
