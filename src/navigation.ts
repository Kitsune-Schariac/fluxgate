import {
  Activity,
  AppWindow,
  Bug,
  ChartColumn,
  House,
  Link2,
  ListFilter,
  Network,
  Route,
  Rss,
  ScrollText,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';

export type PageId =
  | 'home'
  | 'proxy'
  | 'chain'
  | 'conn'
  | 'rules'
  | 'subs'
  | 'stats'
  | 'logs'
  | 'settings'
  | 'mesh'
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

// 顺序即侧边栏里各分组内的顺序，也是 Ctrl+1…9 的顺序。组网放最后，不挪动已有的快捷键
export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'home', label: '首页', icon: House, section: 'use' },
  { id: 'proxy', label: '代理', icon: Route, section: 'use', hint: '选组，挑节点，看延迟' },
  {
    id: 'chain',
    label: '链式代理',
    icon: Link2,
    section: 'use',
    hint: '中转在前，落地在后',
  },
  { id: 'conn', label: '连接', icon: Activity, section: 'use' },
  { id: 'rules', label: '规则', icon: ListFilter, section: 'config', hint: '覆盖规则排在机场规则之前' },
  { id: 'subs', label: '订阅', icon: Rss, section: 'config' },
  { id: 'stats', label: '统计', icon: ChartColumn, section: 'observe', hint: '按小时聚合，保留 90 天' },
  { id: 'logs', label: '日志', icon: ScrollText, section: 'observe' },
  { id: 'settings', label: '设置', icon: SlidersHorizontal, section: 'bottom' },
  { id: 'mesh', label: '组网', icon: Network, section: 'config' },
];

/** Android 上多一个调试页和分应用代理，但没有单独的链式代理页：
 * 手机的链式入口在代理页里（面板），按 platform 换整个数组即可。 */
export const NAV_ITEMS_ANDROID: readonly NavItem[] = [
  ...NAV_ITEMS.filter((item) => item.id !== 'chain'),
  { id: 'android-debug', label: 'Android 调试', icon: Bug, section: 'bottom' },
  { id: 'per-app', label: '分应用代理', icon: AppWindow, section: 'bottom' },
];

export function isPageId(value: string): value is PageId {
  // 两份数组都认：桌面上次停在链式页，重开要能恢复
  return NAV_ITEMS.some((item) => item.id === value) || NAV_ITEMS_ANDROID.some((item) => item.id === value);
}
