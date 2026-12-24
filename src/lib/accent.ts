// 强调色四选一。色值在 index.css 的 [data-accent] 下，这里只管读写和换算

export type AccentId = 'blue' | 'azure' | 'violet' | 'graphite';

// 不给绿、橙、红：那三种颜色表示延迟和状态，拿来当强调色会让按钮看着像「延迟高」
export const ACCENT_PRESETS: readonly { id: AccentId; label: string }[] = [
  { id: 'blue', label: '蓝' },
  { id: 'azure', label: '天青' },
  { id: 'violet', label: '靛紫' },
  { id: 'graphite', label: '石墨' },
];

export const DEFAULT_ACCENT: AccentId = 'blue';

// 0.2.0 及以前两端各有一套预设，还能自定义颜色。能对上的换成最接近的，其余（绿、橙、红、自定义）都换成蓝
const LEGACY: Readonly<Record<string, AccentId>> = {
  indigo: 'violet',
  iris: 'violet',
  purple: 'violet',
  teal: 'azure',
  slate: 'graphite',
};

const STORAGE_KEY = 'fluxgate.accent';

export function parseAccent(raw: string | null): AccentId {
  if (raw === null) return DEFAULT_ACCENT;
  return ACCENT_PRESETS.find((p) => p.id === raw)?.id ?? LEGACY[raw] ?? DEFAULT_ACCENT;
}

// 和主题偏好一样只是界面偏好，存储不可用时退回默认值（见 lib/theme.ts）。
// 旧值不改写，只在用户重新选的时候覆盖：装回旧版还能认出原来的颜色
export function readAccent(): AccentId {
  try {
    return parseAccent(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_ACCENT;
  }
}

export function writeAccent(accent: AccentId): void {
  try {
    localStorage.setItem(STORAGE_KEY, accent);
  } catch {
    // 写不进去只影响下次启动，本次会话照常生效
  }
}

export function applyAccent(accent: AccentId): void {
  document.documentElement.dataset.accent = accent;
}
