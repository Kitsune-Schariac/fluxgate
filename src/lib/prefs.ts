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
