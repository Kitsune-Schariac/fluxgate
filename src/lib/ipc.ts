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
export type SettingsPatch = Partial<Pick<CoreSettings, 'mode' | 'tun' | 'allowLan' | 'systemProxy'>>;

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
