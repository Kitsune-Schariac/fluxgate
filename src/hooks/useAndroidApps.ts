import { useEffect, useReducer } from 'react';

import { appIcon, appListPermission, listApps } from '../lib/ipc';

// 都按包名缓存在模块级：页面重进不再请求同一个应用
const icons = new Map<string, string | null>();
const iconPending = new Set<string>();
const labels = new Map<string, string>();
/** 查过名字的包。列应用要扫一遍系统，查不到的不反复查 */
const labelTried = new Set<string>();

/** 图标的 PNG（base64）；取不到为 null，还没取为 undefined */
export function cachedIcon(pkg: string): string | null | undefined {
  return icons.get(pkg);
}

export function requestIcon(pkg: string, done: () => void) {
  if (icons.has(pkg) || iconPending.has(pkg)) return;
  iconPending.add(pkg);
  appIcon(pkg)
    .then((icon) => {
      icons.set(pkg, icon);
    })
    .catch(() => {
      // 取不到图标不该让整页报错：缓存成 null，这个应用只显示占位块
      icons.set(pkg, null);
    })
    .finally(() => {
      iconPending.delete(pkg);
      done();
    });
}

/**
 * 包名换成应用名和图标。没有「读取应用列表」权限时什么都不返回，界面照常显示包名：
 * 不为了好看弹授权框，要授权去分应用代理页。
 */
export function useAndroidApps(packages: readonly string[]): (pkg: string) => { label?: string; icon?: string } {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const key = packages.join('\n');

  useEffect(() => {
    const list = key === '' ? [] : key.split('\n');
    if (list.length === 0) return;
    let cancelled = false;
    const redraw = () => {
      if (!cancelled) refresh();
    };
    appListPermission()
      .then(async ({ state }) => {
        if (state === 'denied') return;
        for (const pkg of list) requestIcon(pkg, redraw);
        if (list.every((pkg) => labels.has(pkg) || labelTried.has(pkg))) return;
        for (const pkg of list) labelTried.add(pkg);
        for (const app of await listApps()) labels.set(app.package, app.label);
        redraw();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key]);

  return (pkg) => {
    const label = labels.get(pkg);
    const icon = icons.get(pkg);
    return { ...(label === undefined ? {} : { label }), ...(typeof icon === 'string' ? { icon } : {}) };
  };
}
