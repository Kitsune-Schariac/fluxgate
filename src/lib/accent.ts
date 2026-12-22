import { IS_ANDROID } from './platform';
import type { ResolvedTheme } from './theme';

export interface AccentPreset {
  id: string;
  label: string;
  /** 浅色主题下的填充色；深色主题和文字色都从它派生 */
  color: string;
}

// 苹果系统色里在白底上对比度达标的那一档。第一个是手机端的默认值
const SYSTEM_PRESETS: readonly AccentPreset[] = [
  { id: 'blue', label: '蓝色', color: '#0071e3' },
  { id: 'indigo', label: '靛蓝', color: '#5856d6' },
  { id: 'purple', label: '紫色', color: '#8944ab' },
  { id: 'pink', label: '粉色', color: '#d30f45' },
  { id: 'orange', label: '橙色', color: '#c93400' },
  { id: 'teal', label: '青色', color: '#0071a4' },
  { id: 'green', label: '绿色', color: '#248a3d' },
  { id: 'graphite', label: '石墨', color: '#3a3a3c' },
];

// 桌面端调色盘：第一个是默认值，和路牌同色
const ROAD_PRESETS: readonly AccentPreset[] = [
  { id: 'route', label: '高速绿', color: '#006b47' },
  { id: 'sea', label: '海蓝', color: '#0b6bcb' },
  { id: 'iris', label: '靛紫', color: '#5b4bc4' },
  { id: 'rose', label: '玫红', color: '#c2255c' },
  { id: 'ochre', label: '赭橙', color: '#b45309' },
  { id: 'slate', label: '石墨', color: '#4b5563' },
];

/** 设置页调色盘列哪些 */
export const ACCENT_PRESETS = IS_ANDROID ? SYSTEM_PRESETS : ROAD_PRESETS;
// 两份都认：以前在桌面选过「靛蓝」的，换了调色盘也继续用他选的颜色
const KNOWN_PRESETS = [...SYSTEM_PRESETS, ...ROAD_PRESETS];

export type AccentPreference = { kind: 'preset'; id: string } | { kind: 'custom'; color: string };

export const DEFAULT_ACCENT: AccentPreference = {
  kind: 'preset',
  id: IS_ANDROID ? 'blue' : 'route',
};
const DEFAULT_COLOR = IS_ANDROID ? '#0071e3' : '#006b47';

export interface AccentTokens {
  /** 填充：主按钮、开关、进度条。和底色对比度 ≥ 3:1（WCAG 非文字元素） */
  accent: string;
  /** 填充上的文字：黑白里对比度更高的那个 */
  accentFg: string;
  /** 强调文字、图表主线、选中图标。和底色对比度 ≥ 4.5:1 */
  accentText: string;
  /** 选中项的浅色底 */
  accentSoft: string;
}

const STORAGE_KEY = 'fluxgate.accent';
const HEX = /^#[0-9a-f]{6}$/;

// 派生时对照的底色：浅色取画布（比卡片的白更暗，是更难达标的一侧），深色取卡片
const REFERENCE: Record<ResolvedTheme, Rgb> = {
  light: IS_ANDROID ? [0xf5, 0xf5, 0xf7] : [0xe7, 0xeb, 0xe9],
  dark: [0x2c, 0x2c, 0x2e],
};
const INK: Rgb = [0x1d, 0x1d, 0x1f];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

type Rgb = [number, number, number];

export function parseAccent(raw: string | null): AccentPreference {
  if (raw === null) return DEFAULT_ACCENT;
  if (raw.startsWith('custom:')) {
    const color = raw.slice('custom:'.length).toLowerCase();
    return HEX.test(color) ? { kind: 'custom', color } : DEFAULT_ACCENT;
  }
  return KNOWN_PRESETS.some((p) => p.id === raw) ? { kind: 'preset', id: raw } : DEFAULT_ACCENT;
}

export function serializeAccent(pref: AccentPreference): string {
  return pref.kind === 'custom' ? `custom:${pref.color}` : pref.id;
}

/** 偏好对应的基准色。预设 id 失效时（理论上 parseAccent 已拦住）退回默认色 */
export function accentColor(pref: AccentPreference): string {
  if (pref.kind === 'custom') return pref.color;
  return KNOWN_PRESETS.find((p) => p.id === pref.id)?.color ?? DEFAULT_COLOR;
}

// 和主题偏好一样只是界面偏好，存储不可用时退回默认值（见 lib/theme.ts）
export function readAccent(): AccentPreference {
  try {
    return parseAccent(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_ACCENT;
  }
}

export function writeAccent(pref: AccentPreference): void {
  try {
    localStorage.setItem(STORAGE_KEY, serializeAccent(pref));
  } catch {
    // 写不进去只影响下次启动，本次会话照常生效
  }
}

/**
 * 用户随便挑一个颜色，也要保证两种主题下都看得清：
 * 往黑（浅色主题）或白（深色主题）方向逐步混色，直到和底色的对比度达标。
 */
export function deriveAccent(hex: string, theme: ResolvedTheme): AccentTokens {
  const base = toRgb(hex);
  const bg = REFERENCE[theme];
  const toward = theme === 'light' ? BLACK : WHITE;
  let fill = reach(base, bg, toward, 3);
  // 中间调的颜色配黑字、白字都不到 4.5:1，按钮文字会糊：继续往同一方向推，直到其中一个达标
  const onContrast = (c: Rgb) => Math.max(contrastRatio(c, WHITE), contrastRatio(c, INK));
  for (let i = 0; i < 40 && onContrast(fill) < 4.5; i++) fill = step(fill, toward);
  const text = reach(base, bg, toward, 4.5);
  return {
    accent: toHex(fill),
    accentFg: contrastRatio(fill, WHITE) >= contrastRatio(fill, INK) ? '#ffffff' : '#1d1d1f',
    accentText: toHex(text),
    accentSoft: `rgb(${text.join(' ')} / ${theme === 'light' ? '0.12' : '0.22'})`,
  };
}

/** 直接铺在这个颜色上的图标 / 文字该用白还是近黑（调色盘色块上的勾） */
export function readableOn(hex: string): string {
  const c = toRgb(hex);
  return contrastRatio(c, WHITE) >= contrastRatio(c, INK) ? '#ffffff' : '#1d1d1f';
}

export function applyAccent(tokens: AccentTokens, hex: string): void {
  const style = document.documentElement.style;
  style.setProperty('--accent', tokens.accent);
  style.setProperty('--accent-fg', tokens.accentFg);
  style.setProperty('--accent-text', tokens.accentText);
  style.setProperty('--accent-soft', tokens.accentSoft);
  // canvas 图表监听这个属性重建：CSS 变量变了它自己不会重画
  document.documentElement.dataset.accent = hex;
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function toRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(c: Rgb): string {
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function luminance(c: Rgb): number {
  const linear = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2]);
}

function reach(c: Rgb, bg: Rgb, toward: Rgb, min: number): Rgb {
  let x = c;
  // 每步混 8%，最多 40 步：最坏情况（和底色完全一样）也能走到接近黑或白。
  // 每步都取整，判定用的就是最终输出的颜色，不会因为取整掉到阈值以下
  for (let i = 0; i < 40 && contrastRatio(x, bg) < min; i++) x = step(x, toward);
  return x;
}

function step(x: Rgb, toward: Rgb): Rgb {
  return [
    Math.round(x[0] + (toward[0] - x[0]) * 0.08),
    Math.round(x[1] + (toward[1] - x[1]) * 0.08),
    Math.round(x[2] + (toward[2] - x[2]) * 0.08),
  ];
}
