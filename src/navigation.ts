import {
  Activity,
  AppWindow,
  Bug,
  ChartColumn,
  House,
  ListFilter,
  Route,
  Rss,
  ScrollText,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';

export type PageId =
  | 'home'
  | 'proxy'
  | 'conn'
  | 'rules'
  | 'subs'
  | 'stats'
  | 'logs'
  | 'settings'
  // 只在 Android 上出现（调试页归 fg-android-runtime，正式界面归 fg-mobile-ui）
  | 'android-debug'
  // 设置 → 分应用代理（Android 二级页）
  | 'per-app';

/** 侧边栏分组：日常使用、配置、观察；设置单独压在最底下 */
export type NavSection = 'use' | 'config' | 'observe' | 'bottom';

export interface NavItem {
  id: PageId;
  label: string;
  icon: LucideIcon;
  section: NavSection;
  /** 标题旁的一句短提示；没有就不显示 */
  hint?: string;
}

export const NAV_SECTION_LABEL: Record<NavSection, string | null> = {
  use: null,
  config: '配置',
  observe: '观察',
  bottom: null,
};

// 顺序即侧边栏顺序，也是 Ctrl+1…8 的顺序
export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'home', label: '首页', icon: House, section: 'use' },
  { id: 'proxy', label: '代理', icon: Route, section: 'use', hint: '选组，挑节点，看延迟' },
  { id: 'conn', label: '连接', icon: Activity, section: 'use' },
  { id: 'rules', label: '规则', icon: ListFilter, section: 'config', hint: '覆盖规则排在机场规则之前' },
  { id: 'subs', label: '订阅', icon: Rss, section: 'config' },
  { id: 'stats', label: '统计', icon: ChartColumn, section: 'observe', hint: '按小时聚合，保留 90 天' },
  { id: 'logs', label: '日志', icon: ScrollText, section: 'observe' },
  { id: 'settings', label: '设置', icon: SlidersHorizontal, section: 'bottom' },
];

/** Android 上多一个调试页和分应用代理：
 * 桌面导航一行不改，只按 platform 换整个数组。 */
export const NAV_ITEMS_ANDROID: readonly NavItem[] = [
  ...NAV_ITEMS,
  { id: 'android-debug', label: 'Android 调试', icon: Bug, section: 'bottom' },
  { id: 'per-app', label: '分应用代理', icon: AppWindow, section: 'bottom' },
];

export function isPageId(value: string): value is PageId {
  return NAV_ITEMS_ANDROID.some((item) => item.id === value);
}
