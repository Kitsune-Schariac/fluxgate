// 多个页面共用的按钮、输入框类名。只用语义色令牌（frontend/component-guidelines.md「颜色令牌」）。

// 高度单独拼：手机上同样的按钮要按 44px 的触控目标做，桌面保持 28 / 32
const BUTTON_BASE = [
  'flex shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 text-sm',
  'outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
].join(' ');

export const BUTTON = [BUTTON_BASE, 'h-7'].join(' ');
/** 手机上的普通按钮：高度按触控目标做够 44px */
export const BUTTON_TALL = [BUTTON_BASE, 'h-11'].join(' ');

const PRIMARY_BUTTON_BASE = [
  'flex items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-fg',
  'outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2',
  'focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-opacity',
].join(' ');

export const PRIMARY_BUTTON = [PRIMARY_BUTTON_BASE, 'h-8'].join(' ');
/** 手机上的主按钮：高度按触控目标做够 44px */
export const PRIMARY_BUTTON_TALL = [PRIMARY_BUTTON_BASE, 'h-11'].join(' ');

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

/** 手机上的图标按钮：图标不变，热区按触控目标做够 44px */
export const ICON_BUTTON_TALL = [
  'flex size-11 shrink-0 items-center justify-center rounded-lg text-fg-muted outline-none',
  'hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent',
  'disabled:cursor-not-allowed disabled:opacity-40 motion-safe:transition-colors',
].join(' ');
