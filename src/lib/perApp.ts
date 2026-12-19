// 分应用代理的纯逻辑：名单编辑、搜索过滤、排序、虚拟滚动的可见区间（design §6）。
// 单独放在 lib 里是为了能单测；页面只留状态和样式。

import type { AndroidApp, PerAppConfig, PerAppMode } from './ipc';

/** 固定行高（px）：虚拟滚动按它算区间，行样式必须和它一致 */
export const PER_APP_ROW_HEIGHT = 56;
/** 上下各留几行缓冲：快速滚动时不会先看到空白再补内容 */
export const PER_APP_OVERSCAN = 8;

export type PerAppListKey = 'allow' | 'deny';

/** 当前模式编辑哪份名单；off 时两份都不编辑 */
export function listKeyOf(mode: PerAppMode): PerAppListKey | null {
  return mode === 'off' ? null : mode;
}

/** 勾选 / 取消一个包，返回新数组，不改入参 */
export function togglePackage(list: readonly string[], pkg: string): string[] {
  return list.includes(pkg) ? list.filter((item) => item !== pkg) : [...list, pkg];
}

/** 当前模式下已勾选的包 */
export function selectedOf(config: PerAppConfig): ReadonlySet<string> {
  const key = listKeyOf(config.mode);
  if (key === null) return new Set();
  return new Set(config[key]);
}

/** 搜索（应用名或包名）+ 显示系统应用。两份名单存的是包名，与当前模式无关 */
export function filterApps(apps: readonly AndroidApp[], query: string, showSystem: boolean): AndroidApp[] {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (!showSystem && app.system) return false;
    if (needle === '') return true;
    return app.label.toLowerCase().includes(needle) || app.package.toLowerCase().includes(needle);
  });
}

/** 已选的置顶，其余按应用名排序；按中文排序让「微信」这类应用不会排到字母后面 */
export function sortApps(apps: readonly AndroidApp[], selected: ReadonlySet<string>): AndroidApp[] {
  return [...apps].sort((a, b) => {
    const aSelected = selected.has(a.package);
    const bSelected = selected.has(b.package);
    if (aSelected !== bSelected) return aSelected ? -1 : 1;
    return a.label.localeCompare(b.label, 'zh-Hans-CN');
  });
}

export interface VisibleRange {
  start: number;
  /** 不含 */
  end: number;
}

/**
 * 虚拟滚动的可见区间：容器内可见的起止下标，上下各加 overscan 行，夹在 [0, total] 内。
 *
 * 多算一行是因为视口高度往往不是行高的整数倍：底部露出半行时它也得渲染。
 */
export function visibleRange(
  scrollTop: number,
  viewportHeight: number,
  total: number,
  rowHeight: number = PER_APP_ROW_HEIGHT,
  overscan: number = PER_APP_OVERSCAN,
): VisibleRange {
  if (total <= 0 || viewportHeight <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visible = Math.ceil(viewportHeight / rowHeight) + 1;
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(total, first + visible + overscan),
  };
}

/** 白名单模式至少要选一个应用：后端也会拒，这里先让保存按钮禁用并说明原因 */
export function canSave(config: PerAppConfig): boolean {
  return config.mode !== 'allow' || config.allow.length > 0;
}

/** 保存按钮禁用时的原因；可以保存时为 null */
export function saveDisabledReason(config: PerAppConfig): string | null {
  return canSave(config) ? null : '至少选一个应用';
}

/** 与已保存的设置相比有没有改动：切换模式但名单没变也算改动 */
export function isDirty(saved: PerAppConfig | null, draft: PerAppConfig | null): boolean {
  if (saved === null || draft === null) return false;
  return (
    saved.mode !== draft.mode ||
    !samePackages(saved.allow, draft.allow) ||
    !samePackages(saved.deny, draft.deny)
  );
}

/** 名单比较不看顺序：勾选顺序不同不该被当成未保存修改 */
function samePackages(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}
