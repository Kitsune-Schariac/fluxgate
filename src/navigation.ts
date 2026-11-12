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

// 顺序即侧边栏顺序。代理组、规则由 fg-compiler 实现（接管组的指标与切换记录归 fg-switch-engine）；
// 连接、统计与概览的实时面板归 fg-stats
export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'overview', label: '概览', icon: LayoutDashboard, summary: '运行状态、实时速率与应用信息。' },
  {
    id: 'subscriptions',
    label: '订阅',
    icon: Rss,
    summary: '导入 Clash/mihomo YAML 与分享链接订阅，定时更新并识别节点地区。',
  },
  {
    id: 'orchestration',
    label: '代理组',
    icon: Workflow,
    summary: '机场配置或默认模板提供的代理组，只能查看；自动选择组由 FluxGate 引擎接管。',
  },
  {
    id: 'rules',
    label: '规则',
    icon: ListFilter,
    summary: '在底规则之前插入自定义覆盖规则，目标可以是代理组或具体节点。',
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
