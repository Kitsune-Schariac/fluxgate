export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'fluxgate.theme';
export const DARK_QUERY = '(prefers-color-scheme: dark)';

export function parsePreference(raw: string | null): ThemePreference {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === 'system') return systemDark ? 'dark' : 'light';
  return preference;
}

// 主题只是界面偏好，放 localStorage 即可（WebView2 的存储随用户数据目录持久化，关窗重建不丢）。
// 存储被禁用或抛异常时退回「跟随系统」，不能让读偏好失败拖垮整个界面
export function readPreference(): ThemePreference {
  try {
    return parsePreference(localStorage.getItem(STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function writePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // 写不进去只影响下次启动的默认值，本次会话照常切换
  }
}

export function applyTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
}
