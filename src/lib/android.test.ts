import { describe, expect, it } from 'vitest';

import { appListHint, batteryHint, notificationHint, permissionCanRequest, permissionText } from './android';

describe('permissionText', () => {
  it('maps each backend state to a sentence', () => {
    expect(permissionText(null, 'notification')).toBe('读取中…');
    expect(permissionText('granted', 'notification')).toBe('已允许');
    expect(permissionText('denied', 'appList')).toBe('未允许');
    expect(permissionText('not_required', 'notification')).toBe('这个 Android 版本不需要');
    expect(permissionText('not_required', 'appList')).toBe('这个系统不单独管这个权限');
  });
});

describe('permissionCanRequest', () => {
  it('only offers a request while the permission is denied', () => {
    expect(permissionCanRequest('denied')).toBe(true);
    expect(permissionCanRequest('granted')).toBe(false);
    expect(permissionCanRequest('not_required')).toBe(false);
    expect(permissionCanRequest(null)).toBe(false);
  });
});

describe('hints', () => {
  it('tells the user where to enable the app list permission on ColorOS', () => {
    expect(appListHint('denied')).toContain('应用信息');
    expect(appListHint('granted')).toContain('挑选应用');
  });

  it('does not claim the connection breaks without battery whitelisting', () => {
    expect(batteryHint(false)).toContain('也能用');
    expect(batteryHint(true)).toContain('白名单');
  });

  it('explains that a denied notification permission only hides the notification', () => {
    expect(notificationHint('denied')).toContain('不影响连接');
    expect(notificationHint('not_required')).toContain('通知会直接显示');
  });
});
