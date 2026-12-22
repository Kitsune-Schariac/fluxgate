// 手机上每次进页面都会重新挂载：先拿上次读到的内容顶上，再在后台重读，
// 否则切页动画会推着「正在读取…」滑进来。桌面不读这份缓存，行为不变。

import { IS_ANDROID } from './platform';

const cache = new Map<string, unknown>();

export function readPageCache(key: string): unknown {
  return IS_ANDROID ? cache.get(key) : undefined;
}

export function writePageCache(key: string, value: unknown): void {
  if (IS_ANDROID) cache.set(key, value);
}

/** 只给测试用：模块级缓存会跨用例残留 */
export function clearPageCache(): void {
  cache.clear();
}
