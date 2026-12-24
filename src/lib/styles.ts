// 多个页面共用的按钮、输入框类名，样子在 controls.css。手机上的点击区由 --hit 补到 44px，这里不分平台
export const BUTTON = 'btn';
export const PRIMARY_BUTTON = 'btn btn-main';
// 不含宽度：文本框各自加 w-full，筛选下拉保持内容宽度
export const CONTROL = 'input';
export const INPUT = 'input w-full';
// 只有图标的方形按钮（上移 / 下移、删除、断开），必须配 aria-label
export const ICON_BUTTON = 'icon-btn';
