// 平台判断只做一次、同步算完：外壳在第一帧就要选对布局，不能先闪一下桌面界面（design §1）。
// 页面里的「手机上不同」都读 IS_ANDROID，不各自去嗅探 UA。

/**
 * 纯函数便于单测：UA 带 Android 就是手机；开发模式下额外认 URL 的 `?platform=android`，
 * 用来在桌面浏览器里预览和验收移动端布局。生产构建不带这个后门。
 */
export function detectAndroid(userAgent: string, search: string, dev: boolean): boolean {
  if (userAgent.includes('Android')) return true;
  return dev && new URLSearchParams(search).get('platform') === 'android';
}

export const IS_ANDROID: boolean = detectAndroid(
  navigator.userAgent,
  window.location.search,
  import.meta.env.DEV,
);
