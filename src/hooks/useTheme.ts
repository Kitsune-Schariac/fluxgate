import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { applyAccent, readAccent, writeAccent, type AccentId } from '../lib/accent';
import { setSystemBars } from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';
import {
  applyTheme,
  DARK_QUERY,
  readPreference,
  resolveTheme,
  writePreference,
  type ResolvedTheme,
  type ThemePreference,
} from '../lib/theme';

function subscribeSystemTheme(onChange: () => void): () => void {
  const query = window.matchMedia(DARK_QUERY);
  query.addEventListener('change', onChange);
  return () => {
    query.removeEventListener('change', onChange);
  };
}

function systemPrefersDark(): boolean {
  return window.matchMedia(DARK_QUERY).matches;
}

export interface ThemeController {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (preference: ThemePreference) => void;
  accent: AccentId;
  setAccent: (accent: AccentId) => void;
}

/** 只在 App 根部调用一次；子页面通过 props 拿到返回值。 */
export function useTheme(): ThemeController {
  const [preference, setPreferenceState] = useState(readPreference);
  const [accent, setAccentState] = useState(readAccent);
  const systemDark = useSyncExternalStore(subscribeSystemTheme, systemPrefersDark);
  const resolved = resolveTheme(preference, systemDark);

  useEffect(() => {
    applyTheme(resolved);
    applyAccent(accent);
  }, [resolved, accent]);

  // 原生标题栏默认跟随系统；用户强制浅色/深色时同步过去，否则会出现深色界面配浅色标题栏
  useEffect(() => {
    if (!isTauri()) return;
    getCurrentWindow()
      .setTheme(preference === 'system' ? null : preference)
      .catch((error: unknown) => {
        console.warn('同步窗口主题失败', error);
      });
  }, [preference]);

  // Android 没有标题栏，但状态栏图标的深浅只认系统设置，要按应用实际的主题告诉它
  useEffect(() => {
    if (!IS_ANDROID || !isTauri()) return;
    setSystemBars(resolved === 'dark').catch((error: unknown) => {
      console.warn('同步状态栏颜色失败', error);
    });
  }, [resolved]);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    writePreference(next);
  }, []);

  const setAccent = useCallback((next: AccentId) => {
    setAccentState(next);
    writeAccent(next);
  }, []);

  return { preference, resolved, setPreference, accent, setAccent };
}
