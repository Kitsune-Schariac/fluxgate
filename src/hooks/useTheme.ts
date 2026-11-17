import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import {
  accentColor,
  applyAccent,
  deriveAccent,
  readAccent,
  writeAccent,
  type AccentPreference,
} from '../lib/accent';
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
  accent: AccentPreference;
  setAccent: (accent: AccentPreference) => void;
}

/** 只在 App 根部调用一次；子页面通过 props 拿到返回值。 */
export function useTheme(): ThemeController {
  const [preference, setPreferenceState] = useState(readPreference);
  const [accent, setAccentState] = useState(readAccent);
  const systemDark = useSyncExternalStore(subscribeSystemTheme, systemPrefersDark);
  const resolved = resolveTheme(preference, systemDark);
  const hex = accentColor(accent);

  // 主题和强调色在同一个 effect 里写：强调色的派生值取决于当前是浅色还是深色，
  // 分开写的话图表可能在两次写入之间按一半新一半旧的颜色重建
  useEffect(() => {
    applyTheme(resolved);
    applyAccent(deriveAccent(hex, resolved), hex);
  }, [resolved, hex]);

  // 原生标题栏默认跟随系统；用户强制浅色/深色时同步过去，否则会出现深色界面配浅色标题栏
  useEffect(() => {
    if (!isTauri()) return;
    getCurrentWindow()
      .setTheme(preference === 'system' ? null : preference)
      .catch((error: unknown) => {
        console.warn('同步窗口主题失败', error);
      });
  }, [preference]);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    writePreference(next);
  }, []);

  const setAccent = useCallback((next: AccentPreference) => {
    setAccentState(next);
    writeAccent(next);
  }, []);

  return { preference, resolved, setPreference, accent, setAccent };
}
