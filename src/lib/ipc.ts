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
