import {
  Cable,
  ChartColumn,
  LayoutDashboard,
  ListFilter,
  Rss,
  ScrollText,
  Settings,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

export type PageId =
  | 'overview'
  | 'subscriptions'
  | 'orchestration'
  | 'rules'
  | 'connections'
  | 'stats'
  | 'logs'
  | 'settings';

export interface NavItem {
  id: PageId;
  label: string;
  icon: LucideIcon;
  /** 页面一句话说明，占位页直接展示它 */
  summary: string;
}

// 顺序即侧边栏顺序。占位页的实现归属：订阅 fg-subscription；编排、规则 fg-compiler / fg-switch-engine；
// 连接、统计 fg-stats；日志 fg-core-runtime
export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'overview', label: '概览', icon: LayoutDashboard, summary: '运行状态与应用信息。' },
  {
    id: 'subscriptions',
    label: '订阅',
    icon: Rss,
    summary: '导入 Clash/mihomo YAML 与分享链接订阅，定时更新并识别节点地区。',
  },
  {
    id: 'orchestration',
    label: '编排',
    icon: Workflow,
    summary: '智能组与手动组：按地区、名称筛选节点池，用打分表达式自动选出最优节点。',
  },
  {
    id: 'rules',
    label: '规则',
    icon: ListFilter,
    summary: '规则集与自定义规则，按顺序匹配，未命中的流量落到默认组。',
  },
  {
    id: 'connections',
    label: '连接',
    icon: Cable,
    summary: '实时连接列表，可断开单条或全部连接。',
  },
  {
    id: 'stats',
    label: '统计',
    icon: ChartColumn,
    summary: '按小时聚合的流量统计，可按域名、进程、节点、规则查看最近 90 天。',
  },
  { id: 'logs', label: '日志', icon: ScrollText, summary: '内核日志实时查看与级别筛选。' },
  { id: 'settings', label: '设置', icon: Settings, summary: '外观与启动选项。' },
];
