// 前端调用 Rust 命令的唯一入口：命令名和返回类型集中在这里，页面里不直接写 invoke('...')。
// 类型与 src-tauri/src/commands.rs 的结构体一一对应（Rust 侧 serde camelCase）
import { invoke } from '@tauri-apps/api/core';

export interface AppInfo {
  version: string;
  dataDir: string;
  dbPath: string;
  schemaVersion: number;
}

export function getAppInfo(): Promise<AppInfo> {
  return invoke<AppInfo>('get_app_info');
}

/** Rust 侧 AppError 序列化为字符串；其他来源（插件、浏览器环境）可能是 Error 或任意值。 */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return String(error);
}
