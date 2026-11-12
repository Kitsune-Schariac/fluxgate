// 多个页面共用的按钮、输入框类名。只用语义色令牌（frontend/component-guidelines.md「颜色令牌」）。

export const BUTTON = [
  'flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 text-sm',
  'outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
].join(' ');

export const PRIMARY_BUTTON = [
  'flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-fg',
  'outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2',
  'focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-opacity',
].join(' ');

// Panel 标题栏里的主操作：与 BUTTON 同高。PRIMARY_BUTTON 是 h-8，放进标题栏会把它撑高，也不能在后面追加 h-7 去覆盖
export const PANEL_PRIMARY_BUTTON = [
  'flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-sm font-medium text-accent-fg',
  'outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2',
  'focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-opacity',
].join(' ');

// 不含宽度：文本框各自加 w-full，筛选下拉保持内容宽度（w-full 与 w-auto 同时出现时谁生效取决于 CSS 顺序，不可靠）
export const CONTROL = [
  'h-8 rounded-md border border-line bg-surface px-2.5 text-sm select-text',
  'outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50',
].join(' ');
export const INPUT = [CONTROL, 'w-full'].join(' ');

// 只有图标的方形按钮（上移 / 下移、删除、断开），必须配 aria-label
export const ICON_BUTTON = [
  'flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted outline-none',
  'hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-40 motion-safe:transition-colors',
].join(' ');
