import { isPageId, type PageId } from '../navigation';

// 纯界面偏好，和主题一样放 localStorage（frontend/state-management.md）；读写失败都退回默认值

const LAST_PAGE_KEY = 'fluxgate.lastPage';

/** 上次停留的页面。WebView 随窗口销毁，靠它让下次打开回到原来的页面 */
export function readLastPage(): PageId {
  try {
    const raw = localStorage.getItem(LAST_PAGE_KEY);
    return raw !== null && isPageId(raw) ? raw : 'home';
  } catch {
    return 'home';
  }
}

export function writeLastPage(page: PageId): void {
  try {
    localStorage.setItem(LAST_PAGE_KEY, page);
  } catch {
    // 只影响下次打开停在哪一页
  }
}

const MAIN_GROUP_KEY = 'fluxgate.mainGroup';

/** 用户钉住的主出口组名；没钉为 null（用 MATCH 指向的组，见 lib/mainExit.ts） */
export function readMainGroup(): string | null {
  try {
    const raw = localStorage.getItem(MAIN_GROUP_KEY);
    return raw === null || raw === '' ? null : raw;
  } catch {
    return null;
  }
}

export function writeMainGroup(name: string | null): void {
  try {
    if (name === null) localStorage.removeItem(MAIN_GROUP_KEY);
    else localStorage.setItem(MAIN_GROUP_KEY, name);
  } catch {
    // 只影响下次打开时的钉选
  }
}
